// Sends videos to the person's TikTok inbox, where they finish the post.
// TikTok keeps automatic posts private unless it has audited the app, and it does not audit tools for your own accounts.
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NotConnectedError, ServiceError } from './errors.js';
import { requestJson, wait } from './http.js';
import { PrivateFile } from './private-file.js';

const MB = 1024 * 1024;
const ONE_CHUNK = 64 * MB;
const CHUNK = 32 * MB;
const TRANSFER_TIMEOUT = 30 * 60_000;
const TYPES = { mov: 'video/quicktime', webm: 'video/webm' };

/** TikTok's chunk rules: up to 64 MB goes in one piece, and otherwise the last piece takes the remainder. */
export function chunkPlan(size) {
  const chunkSize = size <= ONE_CHUNK ? size : CHUNK;
  const count = Math.floor(size / chunkSize);
  const ranges = Array.from({ length: count }, (_, i) => [i * chunkSize, i === count - 1 ? size : (i + 1) * chunkSize]);
  return { chunkSize, ranges };
}

export class TikTok {
  #refreshing;

  constructor({
    clientKey, clientSecret, authFile, redirectUrl,
    apiUrl = 'https://open.tiktokapis.com', signInUrl = 'https://www.tiktok.com/v2/auth/authorize/', pollMs = 10_000, polls = 30,
  }) {
    Object.assign(this, { clientKey, clientSecret, redirectUrl, apiUrl, signInUrl, pollMs, polls });
    this.file = new PrivateFile(authFile);
  }

  get configured() { return Boolean(this.clientKey && this.clientSecret); }
  async connected() { return Boolean((await this.file.read()).tokens); }
  signOut() { return this.file.save({ tokens: undefined }); }

  async startSignIn() {
    const verifier = randomBytes(32).toString('hex');
    await this.file.save({ verifier });
    const url = new URL(this.signInUrl);
    url.search = new URLSearchParams({
      client_key: this.clientKey, response_type: 'code', scope: 'user.info.basic,video.upload',
      redirect_uri: this.redirectUrl, state: await this.file.newState(),
      // TikTok wants the hash in hex, unlike the usual OAuth encoding.
      code_challenge: createHash('sha256').update(verifier).digest('hex'), code_challenge_method: 'S256',
    });
    return url.href;
  }

  async finishSignIn({ code, state }) {
    if (!(await this.file.takeState(state))) throw new ServiceError('This sign-in link has expired. Connect again.');
    const { verifier } = await this.file.read();
    await this.#requestTokens({
      grant_type: 'authorization_code', code, redirect_uri: this.redirectUrl, code_verifier: verifier,
    });
  }

  async #requestTokens(params) {
    const { ok, body } = await requestJson('TikTok', `${this.apiUrl}/v2/oauth/token/`, {
      method: 'POST',
      body: new URLSearchParams({ client_key: this.clientKey, client_secret: this.clientSecret, ...params }),
    });
    if (!ok || !body.access_token) {
      if (body.error === 'invalid_grant') throw new NotConnectedError('Your TikTok sign-in has expired. Connect again.');
      throw new ServiceError(body.error_description || 'TikTok refused the sign-in.');
    }
    const tokens = {
      access: body.access_token, refresh: body.refresh_token, expiresAt: Date.now() + body.expires_in * 1000,
    };
    await this.file.save({ tokens, verifier: undefined });
    return tokens;
  }

  async #accessToken() {
    const { tokens } = await this.file.read();
    if (!tokens) throw new NotConnectedError('TikTok is not connected.');
    if (tokens.expiresAt - Date.now() > 5 * 60_000) return tokens.access;
    // A refresh can replace the refresh token, so two at once would lose one.
    this.#refreshing ??= this.#requestTokens({ grant_type: 'refresh_token', refresh_token: tokens.refresh })
      .finally(() => { this.#refreshing = undefined; });
    return (await this.#refreshing).access;
  }

  async #call(path, payload) {
    const { ok, body } = await requestJson('TikTok', `${this.apiUrl}/v2/post/publish/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.#accessToken()}`, 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(payload),
    });
    if (ok && body.error?.code === 'ok') return body.data;
    if (body.error?.code === 'access_token_invalid') throw new NotConnectedError('Your TikTok sign-in has expired. Connect again.');
    throw new ServiceError(body.error?.message || body.error?.code || 'TikTok refused the request.');
  }

  async sendToInbox({ media: [url] }) {
    const folder = await mkdtemp(join(tmpdir(), 'socialposter-'));
    try {
      const path = join(folder, 'video');
      const type = TYPES[new URL(url).pathname.split('.').pop().toLowerCase()] ?? 'video/mp4';
      try {
        const download = await fetch(url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT) });
        if (!download.ok) throw new Error(`status ${download.status}`);
        await pipeline(Readable.fromWeb(download.body), createWriteStream(path));
      } catch {
        throw new ServiceError('Could not download the video from its link.');
      }
      const video = await openAsBlob(path);
      if (!video.size) throw new ServiceError('The video link leads to an empty file.');

      const { chunkSize, ranges } = chunkPlan(video.size);
      const { publish_id: id, upload_url: uploadUrl } = await this.#call('inbox/video/init/', {
        source_info: { source: 'FILE_UPLOAD', video_size: video.size, chunk_size: chunkSize, total_chunk_count: ranges.length },
      });
      for (const [start, end] of ranges) {
        const sent = await fetch(uploadUrl, {
          method: 'PUT', body: video.slice(start, end), signal: AbortSignal.timeout(TRANSFER_TIMEOUT),
          headers: { 'content-type': type, 'content-range': `bytes ${start}-${end - 1}/${video.size}` },
        }).catch(() => null);
        if (!sent?.ok) throw new ServiceError('The upload to TikTok stopped partway.');
      }
      await this.#waitForInbox(id);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  async #waitForInbox(id) {
    for (let i = 0; i < this.polls; i += 1) {
      const { status, fail_reason: reason } = await this.#call('status/fetch/', { publish_id: id });
      if (status === 'FAILED') throw new ServiceError(`TikTok could not use the video (${reason}).`);
      if (status === 'SEND_TO_USER_INBOX' || status === 'PUBLISH_COMPLETE') return;
      await wait(this.pollMs);
    }
    throw new ServiceError('TikTok is still processing the video. Look in your TikTok inbox before sending it again.');
  }
}
