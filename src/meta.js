// Posts straight to Instagram and Facebook through Meta's Graph API.
import { NotConnectedError, ServiceError } from './errors.js';
import { requestJson, wait } from './http.js';
import { mediaKind } from './posts.js';
import { PrivateFile } from './private-file.js';

const VERSION = 'v26.0';
const SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish'];
const SIGN_IN_AGAIN = 190;

export class Meta {
  constructor({
    appId, appSecret, authFile, redirectUrl,
    graphUrl = 'https://graph.facebook.com', dialogUrl = 'https://www.facebook.com', pollMs = 10_000, polls = 30,
  }) {
    Object.assign(this, { appId, appSecret, redirectUrl, pollMs, polls });
    this.graphUrl = `${graphUrl}/${VERSION}`;
    this.dialogUrl = `${dialogUrl}/${VERSION}/dialog/oauth`;
    this.file = new PrivateFile(authFile);
  }

  get configured() { return Boolean(this.appId && this.appSecret); }
  async pages() { return (await this.file.read()).pages ?? []; }
  signOut() { return this.file.save({ pages: undefined }); }

  async startSignIn() {
    const url = new URL(this.dialogUrl);
    url.search = new URLSearchParams({
      client_id: this.appId, redirect_uri: this.redirectUrl, state: await this.file.newState(),
      response_type: 'code', scope: SCOPES.join(','),
    });
    return url.href;
  }

  async finishSignIn({ code, state }) {
    if (!(await this.file.takeState(state))) throw new ServiceError('This sign-in link has expired. Connect again.');
    const app = { client_id: this.appId, client_secret: this.appSecret };
    const short = await this.#send('GET', 'oauth/access_token', { ...app, redirect_uri: this.redirectUrl, code });
    const long = await this.#send('GET', 'oauth/access_token', {
      ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token,
    });
    // Page tokens that come from a long-lived token have no fixed end date.
    const { data = [] } = await this.#send('GET', 'me/accounts', {
      access_token: long.access_token, fields: 'id,name,access_token,instagram_business_account{id,username}', limit: 100,
    });
    if (!data.length) throw new ServiceError('Meta did not share any Facebook Page. Connect again and tick your Page.');
    await this.file.save({
      pages: data.map((page) => ({
        id: page.id, name: page.name, token: page.access_token,
        instagram: page.instagram_business_account && {
          id: page.instagram_business_account.id, username: page.instagram_business_account.username,
        },
      })),
    });
  }

  async #send(method, path, params) {
    const query = new URLSearchParams(params);
    const url = `${this.graphUrl}/${path}`;
    const { ok, body } = await (method === 'GET'
      ? requestJson('Meta', `${url}?${query}`)
      : requestJson('Meta', url, { method, body: query }));
    if (ok && !body.error) return body;
    if (body.error?.code === SIGN_IN_AGAIN) throw new NotConnectedError('Your Facebook sign-in has expired. Connect again.');
    throw new ServiceError(body.error?.error_user_msg || body.error?.message || 'Meta refused the request.');
  }

  async #page(id) {
    const page = (await this.pages()).find((p) => p.id === id);
    if (!page) throw new NotConnectedError('This Facebook Page is no longer connected.');
    return page;
  }

  /** Asks again until `check` gives an answer, and returns undefined when it never does. */
  async #poll(check) {
    for (let i = 0; i < this.polls; i += 1) {
      const answer = await check();
      if (answer !== undefined) return answer;
      await wait(this.pollMs);
    }
    return undefined;
  }

  async instagram(pageId, { text, media, format, madeWithAi }) {
    const { token, instagram } = await this.#page(pageId);
    if (!instagram) throw new NotConnectedError('No Instagram account is linked to this Facebook Page.');

    const container = async (params) => {
      const { id } = await this.#send('POST', `${instagram.id}/media`, { ...params, access_token: token });
      const ready = await this.#poll(async () => {
        const { status_code: code } = await this.#send('GET', id, { fields: 'status_code', access_token: token });
        if (code === 'ERROR' || code === 'EXPIRED') throw new ServiceError('Instagram could not process the image or video.');
        return code === 'FINISHED' ? true : undefined;
      });
      if (!ready) throw new ServiceError('Instagram took too long to process the image or video.');
      return id;
    };
    const source = (url) => ({ [mediaKind(url) === 'video' ? 'video_url' : 'image_url']: url });
    const label = madeWithAi ? { is_ai_generated: true } : {};

    let creation;
    if (media.length > 1) {
      const children = [];
      for (const url of media) {
        const type = mediaKind(url) === 'video' ? { media_type: 'VIDEO' } : {};
        children.push(await container({ ...source(url), ...type, is_carousel_item: true }));
      }
      creation = await container({ media_type: 'CAROUSEL', children: children.join(','), caption: text, ...label });
    } else if (format === 'story') {
      creation = await container({ media_type: 'STORIES', ...source(media[0]), ...label });
    } else {
      // Instagram publishes every single video as a reel.
      const type = mediaKind(media[0]) === 'video' ? { media_type: 'REELS' } : {};
      creation = await container({ ...type, ...source(media[0]), caption: text, ...label });
    }
    await this.#send('POST', `${instagram.id}/media_publish`, { creation_id: creation, access_token: token });
  }

  async facebook(pageId, { text, media, format }) {
    const { token } = await this.#page(pageId);
    const send = (path, params) => this.#send('POST', `${pageId}/${path}`, { ...params, access_token: token });
    const hidden = async (url) => (await send('photos', { url, published: false })).id;
    const video = media.length === 1 && mediaKind(media[0]) === 'video';

    if (video) {
      let id;
      if (format === 'post') {
        ({ id } = await send('videos', { file_url: media[0], description: text }));
      } else {
        const edge = format === 'reel' ? 'video_reels' : 'video_stories';
        const upload = await send(edge, { upload_phase: 'start' });
        id = upload.video_id;
        const { ok, body } = await requestJson('Facebook', upload.upload_url, {
          method: 'POST', headers: { authorization: `OAuth ${token}`, file_url: media[0] },
        });
        if (!ok || !body.success) throw new ServiceError('Facebook could not fetch the video.');
        const finish = { upload_phase: 'finish', video_id: id };
        await send(edge, format === 'reel' ? { ...finish, video_state: 'PUBLISHED', description: text } : finish);
      }
      await this.#poll(async () => {
        const { status } = await this.#send('GET', id, { fields: 'status', access_token: token });
        if (status?.video_status === 'error') throw new ServiceError('Facebook could not process the video.');
        return status?.video_status === 'ready' ? true : undefined;
      });
    } else if (format === 'story') {
      await send('photo_stories', { photo_id: await hidden(media[0]) });
    } else if (media.length === 1) {
      await send('photos', { url: media[0], caption: text });
    } else {
      const attached = {};
      for (const [i, url] of media.entries()) {
        attached[`attached_media[${i}]`] = JSON.stringify({ media_fbid: await hidden(url) });
      }
      await send('feed', { message: text, ...attached });
    }
  }
}
