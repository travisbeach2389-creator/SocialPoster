// Checks what was typed in the form, and turns it into a post.

import { ValidationError } from './errors.js';

export const NETWORKS = ['instagram', 'facebook', 'tiktok'];
export const FORMATS = ['post', 'reel', 'story'];
export const CAPTION_LIMITS = { instagram: 2200, tiktok: 2200, facebook: 63206 };

const VIDEO = /\.(mp4|mov|m4v|webm)$/i;
const IMAGE = /\.(jpe?g|png|webp|gif|heic)$/i;

/** 'video', 'image', or 'unknown' when the link has no file extension (Drive, Dropbox share links). */
export function mediaKind(url) {
  const { pathname } = new URL(url);
  if (VIDEO.test(pathname)) return 'video';
  if (IMAGE.test(pathname)) return 'image';
  return 'unknown';
}

const wallClock = (timezone) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

function offsetMinutes(instant, timezone) {
  const parts = Object.fromEntries(wallClock(timezone).formatToParts(instant).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return Math.round((asUtc - Math.floor(instant / 1000) * 1000) / 60000);
}

/** '2027-01-05T18:30' in a timezone, as an ISO 8601 string that carries its UTC offset. */
export function withOffset(local, timezone) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2})?$/.exec(local ?? '');
  const guess = match ? Date.parse(`${match[1]}:00Z`) : NaN;
  if (Number.isNaN(guess) || new Date(guess).toISOString().slice(0, 16) !== match[1]) {
    throw new ValidationError('Pick a date and time.');
  }
  // The second pass corrects the offset when the first guess lands across a clock change.
  let offset = offsetMinutes(guess, timezone);
  offset = offsetMinutes(guess - offset * 60000, timezone);
  if (offsetMinutes(guess - offset * 60000, timezone) !== offset) {
    throw new ValidationError('That time is skipped when the clocks change. Pick another time.');
  }
  const abs = Math.abs(offset);
  const pad = (n) => String(n).padStart(2, '0');
  return `${match[1]}:00${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function parseMedia(media) {
  if (!Array.isArray(media)) return [];
  return media.map((entry) => String(entry).trim()).filter(Boolean).map((entry) => {
    let url;
    try { url = new URL(entry); } catch { throw new ValidationError(`This is not a link: ${entry}`); }
    if (url.protocol !== 'https:') throw new ValidationError(`Media links must start with https://: ${entry}`);
    return entry;
  });
}

/** Returns a checked post, or throws a ValidationError to show the person. */
export function buildPost(input, { timezone, connected, now = Date.now() }) {
  const text = String(input.text ?? '').trim();
  const networks = NETWORKS.filter((n) => Array.isArray(input.networks) && input.networks.includes(n));
  const format = input.format ?? 'post';
  const media = parseMedia(input.media);
  const kinds = media.map(mediaKind);

  if (!networks.length) throw new ValidationError('Choose at least one network.');
  if (!FORMATS.includes(format)) throw new ValidationError('Choose post, reel or story.');
  const missing = networks.filter((n) => !connected.includes(n));
  if (missing.length) throw new ValidationError(`Not connected: ${missing.join(', ')}.`);

  if (format === 'story') {
    if (networks.includes('tiktok')) throw new ValidationError('TikTok stories are not supported. Untick TikTok, or choose post or reel.');
    if (text) throw new ValidationError('Stories have no caption. Clear the caption, or choose post or reel.');
    if (media.length !== 1) throw new ValidationError('A story needs exactly one image or video.');
  } else {
    if (!text && networks.some((n) => n !== 'instagram')) throw new ValidationError('Write a caption.');
    const needMedia = networks.filter((n) => n !== 'facebook');
    if (!media.length && needMedia.length) {
      throw new ValidationError(`Add an image or video. Required for: ${needMedia.join(', ')}.`);
    }
  }
  if (format === 'reel' && (media.length !== 1 || kinds[0] === 'image')) {
    throw new ValidationError('A reel needs exactly one video.');
  }
  if (media.length > 10) throw new ValidationError('Use 10 images or fewer.');
  for (const n of networks) {
    if (text.length > CAPTION_LIMITS[n]) {
      throw new ValidationError(`The caption is ${text.length} characters. The limit for ${n} is ${CAPTION_LIMITS[n]}.`);
    }
  }

  const date = withOffset(input.when, timezone);
  if (Date.parse(date) <= now) throw new ValidationError('Pick a time in the future.');

  return {
    text, networks, format, media, date, timezone,
    localTime: date.slice(0, 19),
    madeWithAi: input.madeWithAi === true,
  };
}

/** The arguments for Metricool's createScheduledPost. */
export function toMetricool({ text, networks, format, media, date, timezone, localTime, madeWithAi }) {
  const type = format.toUpperCase();
  const info = {
    text,
    media,
    providers: networks.map((network) => ({ network })),
    publicationDate: { dateTime: localTime, timezone },
    autoPublish: true,
    draft: false,
  };
  if (networks.includes('instagram')) info.instagramData = { type, isAiGenerated: madeWithAi };
  if (networks.includes('facebook')) info.facebookData = { type };
  if (networks.includes('tiktok')) info.tiktokData = { privacyOption: 'PUBLIC_TO_EVERYONE', isAigc: madeWithAi };
  return { date, info };
}

/** Extra rules for posting without Metricool, which otherwise converts and hosts the files. */
export function checkDirect({ networks, media }) {
  const kinds = media.map(mediaKind);
  if (kinds.includes('unknown')) {
    throw new ValidationError('Direct posting needs links to the file itself, ending in something like .jpg or .mp4.');
  }
  if (networks.includes('instagram') && media.some((url, i) => kinds[i] === 'image' && !/\.jpe?g$/i.test(new URL(url).pathname))) {
    throw new ValidationError('Instagram only accepts JPEG images. Use a .jpg link.');
  }
  if (networks.includes('facebook') && media.length > 1 && kinds.includes('video')) {
    throw new ValidationError('A Facebook post can have several images or one video, not a mix.');
  }
  if (networks.includes('tiktok') && (media.length !== 1 || kinds[0] !== 'video')) {
    throw new ValidationError('Direct posting to TikTok needs exactly one video.');
  }
}
