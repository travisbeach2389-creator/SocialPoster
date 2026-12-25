// Talks to Metricool's MCP server, which works on every Metricool plan, Free included.
// (Metricool's REST API needs the Advanced plan.)
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { auth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { NETWORKS } from './posts.js';

export class NotConnectedError extends Error {}
export class MetricoolError extends Error {}

/** Keeps the Metricool sign-in in one private file, and collects the sign-in link when one is needed. */
class SignIn {
  #saved;
  #writes = Promise.resolve();
  pendingUrl;

  constructor(file, redirectUrl) {
    this.file = file;
    this.redirectUrl = redirectUrl;
  }

  get clientMetadata() {
    return {
      client_name: 'socialposter',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  async #load() {
    if (!this.#saved) {
      try {
        this.#saved = JSON.parse(await readFile(this.file, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        this.#saved = {};
      }
    }
    return this.#saved;
  }

  async #save(changes) {
    Object.assign(await this.#load(), changes);
    const write = async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(`${this.file}.tmp`, JSON.stringify(this.#saved), { mode: 0o600 });
      await rename(`${this.file}.tmp`, this.file);
    };
    this.#writes = this.#writes.then(write, write);
    return this.#writes;
  }

  async state() {
    const state = randomUUID();
    await this.#save({ state });
    return state;
  }

  async checkState(received) {
    const { state } = await this.#load();
    await this.#save({ state: undefined });
    const a = Buffer.from(String(state ?? ''));
    const b = Buffer.from(String(received ?? ''));
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  }

  async clientInformation() {
    const { client, clientRedirect } = await this.#load();
    // A registration only covers the address it was made with, so a new port needs a new one.
    return clientRedirect === this.redirectUrl ? client : undefined;
  }
  saveClientInformation(client) { return this.#save({ client, clientRedirect: this.redirectUrl }); }
  async tokens() { return (await this.#load()).tokens; }
  saveTokens(tokens) { return this.#save({ tokens }); }
  redirectToAuthorization(url) { this.pendingUrl = url.href; }
  saveCodeVerifier(verifier) { return this.#save({ verifier }); }
  async codeVerifier() { return (await this.#load()).verifier; }

  async invalidateCredentials(scope) {
    const clear = {
      all: ['client', 'tokens', 'verifier'], client: ['client'], tokens: ['tokens'], verifier: ['verifier'],
    }[scope] ?? [];
    await this.#save(Object.fromEntries(clear.map((key) => [key, undefined])));
  }
}

export class Metricool {
  constructor({ url, authFile, redirectUrl }) {
    this.url = new URL(url);
    this.signIn = new SignIn(authFile, redirectUrl);
  }

  /** The Metricool page where the person signs in, or null when they already are. */
  async startSignIn() {
    this.signIn.pendingUrl = undefined;
    const result = await auth(this.signIn, { serverUrl: this.url });
    return result === 'AUTHORIZED' ? null : this.signIn.pendingUrl;
  }

  async finishSignIn({ code, state }) {
    if (!(await this.signIn.checkState(state))) {
      throw new MetricoolError('This sign-in link has expired. Connect Metricool again.');
    }
    await auth(this.signIn, { serverUrl: this.url, authorizationCode: code });
  }

  signOut() { return this.signIn.invalidateCredentials('tokens'); }

  async #call(name, args = {}) {
    if (!(await this.signIn.tokens())) throw new NotConnectedError('Connect Metricool first.');
    const client = new Client({ name: 'socialposter', version: '0.1.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(this.url, { authProvider: this.signIn }));
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (result.isError) throw new MetricoolError(text || 'Metricool refused the request.');
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        // Metricool reports some failures as a plain sentence.
        throw new MetricoolError(text || 'Metricool sent an empty answer.');
      }
      if (body?.error) throw new MetricoolError(typeof body.error === 'string' ? body.error : JSON.stringify(body.error));
      return body;
    } catch (error) {
      if (error instanceof UnauthorizedError) throw new NotConnectedError('Your Metricool sign-in has expired. Connect again.');
      throw error;
    } finally {
      await client.close().catch(() => {});
    }
  }

  async brands() {
    const { data } = await this.#call('getBrandSettings');
    if (!Array.isArray(data)) throw new MetricoolError('Metricool did not return your brands.');
    return data.map((brand) => ({
      id: String(brand.id),
      name: brand.label,
      timezone: brand.timezone,
      accounts: Object.fromEntries(
        NETWORKS.filter((n) => brand.networksData?.[`${n}Data`]).map((n) => [n, brand.networksData[`${n}Data`]]),
      ),
    }));
  }

  schedule(brandId, { date, info }) {
    return this.#call('createScheduledPost', { blogId: brandId, date, info: JSON.stringify(info) });
  }

  async upcoming(brandId, { from, to, timezone }) {
    const { data } = await this.#call('getScheduledPosts', { brandId, fromDate: from, toDate: to, timezone });
    if (!Array.isArray(data)) throw new MetricoolError('Metricool did not return your scheduled posts.');
    return data
      // Metricool's answer also holds posts from the period that have already gone out.
      .filter((post) => !(post.providers?.length && post.providers.every((p) => p.status === 'PUBLISHED')))
      .map((post) => ({
        when: post.publicationDate?.dateTime ?? '',
        text: post.text ?? '',
        networks: (post.providers ?? []).map((p) => p.network),
        draft: Boolean(post.draft),
      }))
      .sort((a, b) => a.when.localeCompare(b.when));
  }
}
