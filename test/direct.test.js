import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Direct } from '../src/direct.js';
import { Meta } from '../src/meta.js';
import { TikTok, chunkPlan } from '../src/tiktok.js';
import { startFakeNetworks } from './fake-networks.js';

const HOUR = 3_600_000;
const image = 'https://example.com/a.jpg';
let fake, dir, meta, tiktok, direct;

async function signIn(service) {
  const response = await fetch(await service.startSignIn(), { redirect: 'manual' });
  const { searchParams } = new URL(response.headers.get('location'));
  await service.finishSignIn({ code: searchParams.get('code'), state: searchParams.get('state') });
}
const makeDirect = () => new Direct({ meta, tiktok, queueFile: join(dir, 'queue.json'), timezone: 'UTC' });

before(async () => {
  fake = await startFakeNetworks();
  dir = await mkdtemp(join(tmpdir(), 'socialposter-'));
  const quick = { pollMs: 1, polls: 3 };
  meta = new Meta({
    appId: 'meta-id', appSecret: 'meta-secret', authFile: join(dir, 'meta.json'), redirectUrl: 'http://localhost:1/oauth/meta',
    graphUrl: fake.url, dialogUrl: fake.url, ...quick,
  });
  tiktok = new TikTok({
    clientKey: 'k', clientSecret: 's', authFile: join(dir, 'tiktok.json'), redirectUrl: 'http://localhost:1/oauth/tiktok',
    apiUrl: fake.url, signInUrl: `${fake.url}/tiktok/authorize`, ...quick,
  });
  await signIn(meta);
  await signIn(tiktok);
});
beforeEach(async () => {
  await rm(join(dir, 'queue.json'), { force: true });
  direct = makeDirect();
  fake.calls = [];
  fake.failInstagram = false;
});
after(async () => {
  fake.close();
  await rm(dir, { recursive: true });
});

const at = Date.parse('2027-01-05T18:30:00Z');
const post = (changes) => ({
  text: 'Hello', networks: ['instagram'], format: 'post', media: [image], madeWithAi: false,
  date: '2027-01-05T18:30:00+00:00', localTime: '2027-01-05T18:30:00', timezone: 'UTC', ...changes,
});
const results = async () => (await direct.upcoming('direct:page1')).map((p) => p.networks);
async function publish(changes) {
  await direct.schedule('direct:page1', post(changes));
  await direct.publishDue(at);
  return (await results())[0];
}

test('offers each Page with its Instagram account', async () => {
  assert.deepEqual(await direct.brands(), [{
    id: 'direct:page1', name: 'Test Page (direct)', timezone: 'UTC', direct: true,
    accounts: { instagram: 'test_ig', facebook: 'Test Page', tiktok: 'connected' },
  }]);
});

test('rejects a sign-in answer it did not ask for', async () => {
  await assert.rejects(meta.finishSignIn({ code: 'x', state: 'forged' }), /expired/);
});

test('waits until the time, then posts once', async () => {
  await direct.schedule('direct:page1', post({ networks: ['instagram', 'facebook'] }));
  await direct.publishDue(at - 1);
  assert.equal(fake.calls.length, 0);
  await Promise.all([direct.publishDue(at), direct.publishDue(at)]);
  await direct.publishDue(at + 1);
  assert.deepEqual(fake.calls.map(([path]) => path).sort(), ['ig1/media', 'ig1/media_publish', 'page1/photos']);
  assert.deepEqual(await results(), [[{ network: 'instagram', status: 'posted' }, { network: 'facebook', status: 'posted' }]]);
});

test('sends Instagram carousels, reels and stories in the right shape', async () => {
  await publish({ media: [image, 'https://example.com/b.mp4'], madeWithAi: true });
  const { children } = fake.calls[2][1];
  assert.equal(new Set(children.split(',')).size, 2);
  assert.deepEqual(fake.calls.slice(0, 3).map(([, params]) => params), [
    { image_url: image, is_carousel_item: 'true' },
    { video_url: 'https://example.com/b.mp4', media_type: 'VIDEO', is_carousel_item: 'true' },
    { media_type: 'CAROUSEL', children, caption: 'Hello', is_ai_generated: 'true' },
  ]);
  fake.calls = [];
  await direct.schedule('direct:page1', post({ format: 'reel', media: ['https://example.com/b.mp4'] }));
  await direct.schedule('direct:page1', post({ format: 'story', text: '' }));
  await direct.publishDue(at);
  const sent = fake.calls.filter(([path]) => path === 'ig1/media').map(([, params]) => params.media_type).sort();
  assert.deepEqual(sent, ['REELS', 'STORIES']);
});

test('sends Facebook text, albums, videos, reels and stories', async () => {
  const video = ['https://example.com/b.mp4'];
  const paths = async (changes) => {
    fake.calls = [];
    await direct.schedule('direct:page1', post({ networks: ['facebook'], ...changes }));
    await direct.publishDue(at);
    return fake.calls.map(([path]) => path);
  };
  assert.deepEqual(await paths({ media: [] }), ['page1/feed']);
  assert.deepEqual(await paths({ media: [image, image] }), ['page1/photos', 'page1/photos', 'page1/feed']);
  assert.ok(JSON.parse(fake.calls[2][1]['attached_media[1]']).media_fbid);
  assert.deepEqual(await paths({ media: video }), ['page1/videos']);
  assert.deepEqual(await paths({ format: 'reel', media: video }), ['page1/video_reels', 'fb-upload', 'page1/video_reels']);
  assert.deepEqual(await paths({ format: 'story', text: '', media: video }), ['page1/video_stories', 'fb-upload', 'page1/video_stories']);
  assert.deepEqual(await paths({ format: 'story', text: '' }), ['page1/photos', 'page1/photo_stories']);
});

test('one network failing does not stop another', async () => {
  fake.failInstagram = true;
  assert.deepEqual(await publish({ networks: ['instagram', 'facebook'] }), [
    { network: 'instagram', status: 'failed', note: 'The image is too small.' },
    { network: 'facebook', status: 'posted' },
  ]);
});

test('uploads a video to the TikTok inbox, refreshing the sign-in first', async () => {
  // Links must be https in the form, so the stand-in's address goes to the uploader itself.
  await tiktok.sendToInbox({ media: [`${fake.url}/clip.mp4`] });
  assert.equal(fake.refreshes, 1);
  assert.deepEqual(fake.uploaded.body, fake.video);
  assert.equal(fake.uploaded.range, 'bytes 0-999/1000');
  assert.equal(fake.uploaded.type, 'video/mp4');
  assert.deepEqual(fake.calls[0][1].source_info, {
    source: 'FILE_UPLOAD', video_size: 1000, chunk_size: 1000, total_chunk_count: 1,
  });
});

test('splits large videos by TikTok\'s rules', () => {
  const MB = 1024 * 1024;
  assert.equal(chunkPlan(64 * MB).ranges.length, 1);
  const { ranges, chunkSize } = chunkPlan(100 * MB + 5);
  assert.equal(ranges.length, Math.floor((100 * MB + 5) / chunkSize));
  assert.deepEqual(ranges.at(-1), [64 * MB, 100 * MB + 5]);
});

test('never sends a post more than an hour late', async () => {
  await direct.schedule('direct:page1', post());
  await direct.publishDue(at + HOUR + 1);
  assert.equal(fake.calls.length, 0);
  assert.equal((await results())[0][0].status, 'missed');
});

test('keeps the queue across a restart, without repeating a post that was going out', async () => {
  const soon = new Date(Date.now() + HOUR).toISOString();
  await direct.schedule('direct:page1', post({ date: soon }));
  await direct.schedule('direct:page1', post({ date: soon, text: 'Interrupted' }));
  (await direct.file.read()).jobs[1].results.instagram.status = 'sending';
  await direct.file.save();

  direct = makeDirect();
  await direct.start();
  direct.stop();
  const [waiting, interrupted] = await direct.upcoming('direct:page1');
  assert.equal(waiting.networks[0].status, 'waiting');
  assert.equal(interrupted.networks[0].status, 'failed');
  assert.equal(fake.calls.length, 0);

  await direct.cancel(waiting.id);
  await assert.rejects(direct.cancel(interrupted.id), /already started/);
  assert.equal((await results()).length, 1);
});

test('refuses media the networks would refuse', async () => {
  const refuses = (changes, pattern) => assert.rejects(direct.schedule('direct:page1', post(changes)), pattern);
  await refuses({ media: ['https://example.com/a.png'] }, /JPEG/);
  await refuses({ media: ['https://example.com/file'] }, /file itself/);
  await refuses({ networks: ['tiktok'] }, /exactly one video/);
  await refuses({ networks: ['facebook'], media: [image, 'https://example.com/b.mp4'] }, /not a mix/);
});
