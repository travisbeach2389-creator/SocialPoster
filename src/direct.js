// Posting without Metricool: keeps its own queue, and publishes each post when it is due while the app is running.
import { randomUUID } from 'node:crypto';
import { NotConnectedError, ServiceError, ValidationError } from './errors.js';
import { checkDirect } from './posts.js';
import { PrivateFile } from './private-file.js';

const HOUR = 3_600_000;
// A post that is later than this is not sent, so an old post never goes out as a surprise.
const LATEST = HOUR;
const KEEP_FINISHED = 7 * 24 * HOUR;

export class Direct {
  #timer;

  constructor({ meta, tiktok, queueFile, timezone }) {
    Object.assign(this, { meta, tiktok, timezone });
    this.file = new PrivateFile(queueFile);
  }

  async #jobs() {
    const data = await this.file.read();
    data.jobs ??= [];
    return data.jobs;
  }

  async brands() {
    const tiktok = (await this.tiktok.connected()) ? { tiktok: 'connected' } : {};
    const pages = await this.meta.pages();
    const brand = (id, name, accounts) => ({ id, name: `${name} (direct)`, timezone: this.timezone, accounts, direct: true });
    if (!pages.length) return tiktok.tiktok ? [brand('direct:', 'TikTok', tiktok)] : [];
    return pages.map((page) => brand(`direct:${page.id}`, page.name, {
      ...(page.instagram && { instagram: page.instagram.username }), facebook: page.name, ...tiktok,
    }));
  }

  async schedule(brandId, post) {
    checkDirect(post);
    const jobs = await this.#jobs();
    jobs.push({
      id: randomUUID(), brandId, post, at: Date.parse(post.date),
      results: Object.fromEntries(post.networks.map((n) => [n, { status: 'waiting' }])),
    });
    await this.file.save();
  }

  async upcoming(brandId) {
    return (await this.#jobs())
      .filter((job) => job.brandId === brandId)
      .sort((a, b) => a.at - b.at)
      .map((job) => ({
        id: job.id,
        when: job.post.localTime,
        text: job.post.text,
        networks: Object.entries(job.results).map(([network, result]) => ({ network, ...result })),
        draft: false,
        canCancel: Object.values(job.results).every((r) => r.status === 'waiting'),
      }));
  }

  async cancel(id) {
    const jobs = await this.#jobs();
    const index = jobs.findIndex((job) => job.id === id);
    if (index < 0) throw new ValidationError('That post is no longer in the queue.');
    if (Object.values(jobs[index].results).some((r) => r.status !== 'waiting')) {
      throw new ValidationError('That post has already started going out.');
    }
    jobs.splice(index, 1);
    await this.file.save();
  }

  async start(everyMs = 15_000) {
    // A post that was going out when the app stopped may be live already, so it is never sent again.
    for (const job of await this.#jobs()) {
      for (const result of Object.values(job.results)) {
        if (result.status === 'sending') {
          Object.assign(result, { status: 'failed', note: 'The app stopped while this was going out. Check your account before posting it again.' });
        }
      }
    }
    await this.file.save();
    const tick = () => this.publishDue().catch((error) => console.error('Publishing failed:', error));
    tick();
    this.#timer = setInterval(tick, everyMs);
  }

  stop() { clearInterval(this.#timer); }

  async publishDue(now = Date.now()) {
    const jobs = await this.#jobs();
    const waiting = jobs.filter((job) => job.at <= now)
      .flatMap((job) => Object.entries(job.results).filter(([, r]) => r.status === 'waiting').map(([n, r]) => [job, n, r]));
    for (const [job, , result] of waiting) {
      if (now - job.at > LATEST) {
        Object.assign(result, { status: 'missed', note: 'The app was not running at this time, so it was not posted.' });
      } else {
        result.status = 'sending';
      }
    }
    const old = jobs.filter((job) => now - job.at > KEEP_FINISHED);
    for (const job of old) jobs.splice(jobs.indexOf(job), 1);
    // Saved before anything is sent, so a restart cannot send a post twice.
    if (waiting.length || old.length) await this.file.save();

    await Promise.all(waiting.filter(([, , r]) => r.status === 'sending').map(async ([job, network, result]) => {
      try {
        await this.#publish(job, network);
        Object.assign(result, network === 'tiktok'
          ? { status: 'inbox', note: 'Open your TikTok inbox to add the caption and any AI label, then post it.' }
          : { status: 'posted' });
      } catch (error) {
        const known = error instanceof ServiceError || error instanceof NotConnectedError;
        if (!known) console.error(error);
        Object.assign(result, { status: 'failed', note: known ? error.message : 'Something went wrong. Check your account before posting again.' });
      }
      await this.file.save();
    }));
  }

  #publish({ brandId, post }, network) {
    const pageId = brandId.slice('direct:'.length);
    if (network === 'instagram') return this.meta.instagram(pageId, post);
    if (network === 'facebook') return this.meta.facebook(pageId, post);
    return this.tiktok.sendToInbox(post);
  }
}
