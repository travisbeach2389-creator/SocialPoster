import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Direct } from './direct.js';
import { NotConnectedError, ServiceError, ValidationError } from './errors.js';
import { Meta } from './meta.js';
import { Metricool } from './metricool.js';
import { buildPost, withOffset } from './posts.js';
import { TikTok } from './tiktok.js';

const root = new URL('../', import.meta.url);
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const DAYS_AHEAD = 60;

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 200_000) throw new ValidationError('That post is too large.');
  }
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* reported below */ }
  throw new ValidationError('The form did not arrive correctly. Try again.');
}

const localDay = (instant, timezone) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(instant);

export function createApp({ metricool, meta, tiktok, direct, port }) {
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
  const services = { metricool, meta, tiktok };

  function findService(name) {
    if (!Object.hasOwn(services, name)) throw new ValidationError('Unknown service.');
    return services[name];
  }

  const publisherFor = (brandId) => (String(brandId).startsWith('direct:') ? direct : metricool);

  async function findBrand(id) {
    const brand = (await publisherFor(id).brands()).find((b) => b.id === String(id));
    if (!brand) throw new ValidationError('Choose where to post from.');
    return brand;
  }

  const connectRoute = (name) => async (_req, res) => {
    const service = findService(name);
    if (service.configured === false) throw new ValidationError('Add this service\'s keys to .env first. The README has the steps.');
    res.writeHead(302, { location: (await service.startSignIn()) ?? '/' }).end();
  };
  const callbackRoute = (name) => async (_req, res, url) => {
    let location = '/';
    try {
      const code = url.searchParams.get('code');
      if (!code) throw new ServiceError('The sign-in was cancelled.');
      await findService(name).finishSignIn({ code, state: url.searchParams.get('state') });
    } catch (error) {
      const known = error instanceof ServiceError || error instanceof NotConnectedError;
      console.error('Sign-in failed:', error.message);
      location = `/?${new URLSearchParams({ problem: known ? error.message : 'The sign-in failed. Try again.' })}`;
    }
    res.writeHead(302, { location }).end();
  };

  const routes = {
    'GET /connect/metricool': connectRoute('metricool'),
    'GET /connect/meta': connectRoute('meta'),
    'GET /connect/tiktok': connectRoute('tiktok'),
    'GET /oauth/callback': callbackRoute('metricool'),
    'GET /oauth/meta': callbackRoute('meta'),
    'GET /oauth/tiktok': callbackRoute('tiktok'),

    'GET /api/state': async () => {
      let problem = null;
      const viaMetricool = await metricool.brands().catch((error) => {
        if (error instanceof NotConnectedError) return null;
        // Direct posting still works when Metricool is unreachable.
        problem = 'Could not reach Metricool. Reload the page to try again.';
        console.error('Metricool:', error.message);
        return [];
      });
      return {
        problem,
        brands: [...(viaMetricool ?? []), ...(await direct.brands())],
        services: [
          { id: 'metricool', name: 'Metricool', configured: true, connected: viaMetricool !== null },
          { id: 'meta', name: 'Instagram and Facebook, direct', configured: meta.configured, connected: (await meta.pages()).length > 0 },
          { id: 'tiktok', name: 'TikTok inbox, direct', configured: tiktok.configured, connected: await tiktok.connected() },
        ],
      };
    },
    'GET /api/posts': async (_req, _res, url) => {
      const { id, timezone } = await findBrand(url.searchParams.get('brand'));
      const now = Date.now();
      return publisherFor(id).upcoming(id, {
        from: withOffset(`${localDay(now, timezone)}T00:00`, timezone),
        to: withOffset(`${localDay(now + DAYS_AHEAD * 86_400_000, timezone)}T23:59`, timezone),
        timezone,
      });
    },
    'POST /api/posts': async (req) => {
      const input = await readJson(req);
      const brand = await findBrand(input.brand);
      const post = buildPost(input, { timezone: brand.timezone, connected: Object.keys(brand.accounts) });
      await publisherFor(brand.id).schedule(brand.id, post);
      return { when: post.localTime };
    },
    'POST /api/cancel': async (req) => {
      await direct.cancel((await readJson(req)).id);
      return {};
    },
    'POST /api/disconnect': async (req) => {
      await findService((await readJson(req)).service).signOut();
      return {};
    },
  };

  return createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'self'; frame-ancestors 'none'");
    try {
      // The app acts on signed-in accounts, so other websites must not be able to drive it.
      if (!hosts.includes(req.headers.host)) return send(403, { error: 'Open the app at its localhost address.' });
      const { origin } = req.headers;
      if (req.method !== 'GET' && !hosts.some((h) => origin === `http://${h}`)) {
        return send(403, { error: 'Request blocked.' });
      }
      const url = new URL(req.url, `http://${req.headers.host}`);
      const page = req.method === 'GET' && Object.hasOwn(PAGES, url.pathname) && PAGES[url.pathname];
      if (page) {
        const body = await readFile(new URL(`public/${page[0]}`, root));
        return res.writeHead(200, { 'content-type': page[1] }).end(body);
      }
      const key = `${req.method} ${url.pathname}`;
      if (!Object.hasOwn(routes, key)) return send(404, { error: 'Not found.' });
      const result = await routes[key](req, res, url);
      if (!res.headersSent) send(200, result);
    } catch (error) {
      if (error instanceof ValidationError) return send(400, { error: error.message });
      if (error instanceof NotConnectedError) return send(401, { error: error.message });
      if (error instanceof ServiceError) return send(502, { error: error.message });
      console.error(error);
      send(502, { error: 'Something went wrong. If you were scheduling a post, check whether it went through before trying again.' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const settings = fileURLToPath(new URL('.env', root));
  if (existsSync(settings)) process.loadEnvFile(settings);
  const { env } = process;
  const port = Number(env.PORT || 3000);
  const data = (name) => fileURLToPath(new URL(`data/${name}.json`, root));
  const callback = (path) => `http://localhost:${port}/oauth/${path}`;

  const metricool = new Metricool({
    url: env.METRICOOL_URL || 'https://ai.metricool.com/mcp', authFile: data('metricool'), redirectUrl: callback('callback'),
  });
  const meta = new Meta({
    appId: env.META_APP_ID, appSecret: env.META_APP_SECRET, authFile: data('meta'), redirectUrl: callback('meta'),
  });
  const tiktok = new TikTok({
    clientKey: env.TIKTOK_CLIENT_KEY, clientSecret: env.TIKTOK_CLIENT_SECRET, authFile: data('tiktok'), redirectUrl: callback('tiktok'),
  });
  const direct = new Direct({
    meta, tiktok, queueFile: data('queue'), timezone: env.TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  // The port is taken first, so a second copy of the app stops here and cannot publish the same queue.
  createApp({ metricool, meta, tiktok, direct, port }).listen(port, '127.0.0.1', async () => {
    await direct.start();
    console.log(`Socialposter is running. Open http://localhost:${port}`);
  });
}
