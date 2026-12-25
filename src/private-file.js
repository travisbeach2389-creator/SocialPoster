import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** A small JSON object kept on disk, readable only by this computer's user. */
export class PrivateFile {
  #data;
  #writes = Promise.resolve();

  constructor(path) { this.path = path; }

  async read() {
    this.#data ??= readFile(this.path, 'utf8').then(JSON.parse).catch((error) => {
      if (error.code === 'ENOENT') return {};
      this.#data = undefined;
      throw error;
    });
    return this.#data;
  }

  async save(changes = {}) {
    const data = Object.assign(await this.read(), changes);
    const write = async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, JSON.stringify(data), { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
    };
    this.#writes = this.#writes.then(write, write);
    return this.#writes;
  }

  /** A one-time value that proves a sign-in answer belongs to a sign-in this app started. */
  async newState() {
    const state = randomUUID();
    await this.save({ state });
    return state;
  }

  async takeState(received) {
    const { state } = await this.read();
    await this.save({ state: undefined });
    const a = Buffer.from(String(state ?? ''));
    const b = Buffer.from(String(received ?? ''));
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  }
}
