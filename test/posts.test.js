import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPost, toMetricool, withOffset } from '../src/posts.js';

const context = {
  timezone: 'America/New_York',
  connected: ['instagram', 'facebook', 'tiktok'],
  now: Date.parse('2027-01-01T00:00:00Z'),
};
const image = 'https://example.com/a.jpg';
const video = 'https://example.com/a.mp4';
const input = (changes) => ({
  text: 'Hello', networks: ['instagram', 'facebook', 'tiktok'], format: 'post', media: [image], when: '2027-01-05T18:30', ...changes,
});
const rejects = (changes, pattern, overrides) =>
  assert.throws(() => buildPost(input(changes), { ...context, ...overrides }), pattern);

test('builds one post for all three networks', () => {
  assert.deepEqual(toMetricool(buildPost(input(), context)), {
    date: '2027-01-05T18:30:00-05:00',
    info: {
      text: 'Hello',
      media: [image],
      providers: [{ network: 'instagram' }, { network: 'facebook' }, { network: 'tiktok' }],
      publicationDate: { dateTime: '2027-01-05T18:30:00', timezone: 'America/New_York' },
      autoPublish: true,
      draft: false,
      instagramData: { type: 'POST', isAiGenerated: false },
      facebookData: { type: 'POST' },
      tiktokData: { privacyOption: 'PUBLIC_TO_EVERYONE', isAigc: false },
    },
  });
});

test('passes on the AI label', () => {
  const { info } = toMetricool(buildPost(input({ madeWithAi: true }), context));
  assert.equal(info.instagramData.isAiGenerated, true);
  assert.equal(info.tiktokData.isAigc, true);
});

test('offsets follow daylight saving time', () => {
  assert.equal(withOffset('2027-07-05T18:30', 'America/New_York'), '2027-07-05T18:30:00-04:00');
  assert.equal(withOffset('2027-01-05T18:30', 'Asia/Kolkata'), '2027-01-05T18:30:00+05:30');
  assert.equal(withOffset('2027-03-14T03:30', 'America/New_York'), '2027-03-14T03:30:00-04:00');
  assert.throws(() => withOffset('2027-03-14T02:30', 'America/New_York'), /skipped/);
  assert.throws(() => withOffset('2027-02-31T10:00', 'America/New_York'), /Pick a date/);
  assert.throws(() => withOffset('', 'America/New_York'), /Pick a date/);
});

test('enforces what each network needs', () => {
  rejects({ networks: [] }, /at least one network/);
  rejects({ media: [] }, /Add an image or video.*instagram, tiktok/);
  rejects({ media: ['nope'] }, /not a link/);
  rejects({ media: ['http://example.com/a.jpg'] }, /https/);
  rejects({ media: Array(11).fill(image) }, /10 images/);
  rejects({ text: '' }, /caption/);
  rejects({ text: 'x'.repeat(2201) }, /2201 characters.*instagram is 2200/);
  rejects({ when: '2026-12-31T18:59' }, /future/);
  rejects({}, /Not connected: tiktok/, { connected: ['instagram', 'facebook'] });
  assert.ok(buildPost(input({ networks: ['facebook'], media: [] }), context));
  assert.ok(buildPost(input({ networks: ['instagram'], text: '' }), context));
});

test('reels need a video and stories have no caption', () => {
  rejects({ format: 'reel' }, /exactly one video/);
  rejects({ format: 'reel', media: [video, video] }, /exactly one video/);
  assert.equal(toMetricool(buildPost(input({ format: 'reel', media: [video] }), context)).info.instagramData.type, 'REEL');
  // Share links carry no file extension, so Metricool checks those.
  assert.ok(buildPost(input({ format: 'reel', media: ['https://drive.google.com/file/d/abc/view'] }), context));
  rejects({ format: 'story' }, /TikTok stories/);
  rejects({ format: 'story', networks: ['instagram'] }, /no caption/);
  assert.equal(toMetricool(buildPost(input({ format: 'story', networks: ['instagram'], text: '' }), context)).info.instagramData.type, 'STORY');
});
