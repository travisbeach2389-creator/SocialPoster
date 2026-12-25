import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Direct } from '../src/direct.js';
import { Meta } from '../src/meta.js';
import { Metricool } from '../src/metricool.js';
import { createApp } from '../src/server.js';
import { TikTok } from '../src/tiktok.js';
import { startFakeMetricool } from './fake-metricool.js';

let fake, app, dir, base;
const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

before(async () => {
  fake = await startFakeMetricool();
  dir = await mkdtemp(join(tmpdir(), 'socialposter-'));
  const port = await freePort();
  base = `http://localhost:${port}`;
  const metricool = new Metricool({ url: fake.url, authFile: join(dir, 'auth.json'), redirectUrl: `${base}/oauth/callback` });
  const meta = new Meta({ authFile: join(dir, 'meta.json') });
  const tiktok = new TikTok({ authFile: join(dir, 'tiktok.json') });
  const direct = new Direct({ meta, tiktok, queueFile: join(dir, 'queue.json'), timezone: 'UTC' });
  app = createApp({ metricool, meta, tiktok, direct, port });
  await new Promise((resolve) => app.listen(port, '127.0.0.1', resolve));
});
after(async () => {
  app.closeAllConnections();
  app.close();
  fake.close();
  await rm(dir, { recursive: true });
});

const get = async (path) => {
  const response = await fetch(base + path);
  return { status: response.status, body: await response.json() };
};
const post = async (path, body, origin = base) => {
  const response = await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const draft = {
  brand: '42', text: 'Hello', networks: ['instagram', 'tiktok'], format: 'post',
  media: ['https://example.com/a.jpg'], when: '2099-01-05T18:30',
};

test('sign in, schedule, list, then recover from an expired sign-in', async () => {
  const fresh = await get('/api/state');
  assert.deepEqual(fresh.body.brands, []);
  assert.deepEqual(fresh.body.services.map((s) => [s.id, s.configured, s.connected]), [
    ['metricool', true, false], ['meta', false, false], ['tiktok', false, false],
  ]);

  const forged = await fetch(`${base}/oauth/callback?code=x&state=y`, { redirect: 'manual' });
  assert.match(forged.headers.get('location'), /problem=.*expired/);

  const home = await fetch(`${base}/connect/metricool`);
  assert.equal(home.url, `${base}/`);
  assert.equal((await stat(join(dir, 'auth.json'))).mode & 0o777, 0o600);

  const state = await get('/api/state');
  assert.deepEqual(state.body.brands, [{
    id: '42', name: 'Test Brand', timezone: 'America/New_York',
    accounts: { instagram: 'test_ig', facebook: '1', tiktok: 'test_tt' },
  }]);

  assert.equal((await post('/api/posts', draft)).status, 200);
  assert.equal(fake.scheduled[0].blogId, '42');
  assert.equal(fake.scheduled[0].date, '2099-01-05T18:30:00-05:00');

  const upcoming = await get('/api/posts?brand=42');
  assert.deepEqual(upcoming.body.map((p) => p.text), ['Hello']);

  fake.failNext = 'You have reached your monthly limit.';
  const refused = await post('/api/posts', draft);
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /monthly limit/);

  assert.equal((await post('/api/posts', { ...draft, media: [] })).status, 400);
  assert.equal((await post('/api/posts', { ...draft, brand: '7' })).status, 400);
  assert.equal(fake.scheduled.length, 1);

  fake.revokeAll();
  assert.equal((await get('/api/posts?brand=42')).status, 401);
  assert.deepEqual((await get('/api/state')).body.brands, []);
  await fetch(`${base}/connect/metricool`);
  assert.equal((await get('/api/state')).body.brands.length, 1);

  assert.equal((await post('/api/disconnect', { service: 'metricool' })).status, 200);
  assert.deepEqual((await get('/api/state')).body.brands, []);
});

test('other websites cannot use the app', async () => {
  assert.equal((await post('/api/posts', draft, 'https://evil.example')).status, 403);
  const status = await new Promise((resolve, reject) => {
    request(`${base}/api/state`, { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); })
      .on('error', reject).end();
  });
  assert.equal(status, 403);
});
