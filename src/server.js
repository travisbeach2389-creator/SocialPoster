import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Metricool, MetricoolError, NotConnectedError } from './metricool.js';
import { ValidationError, buildPost, withOffset } from './posts.js';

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

export function createApp({ metricool, port }) {
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];

  async function findBrand(id) {
    const brand = (await metricool.brands()).find((b) => b.id === String(id));
    if (!brand) throw new ValidationError('Choose a brand.');
    return brand;
  }

  const routes = {
    'GET /connect': async (_req, res) => {
      res.writeHead(302, { location: (await metricool.startSignIn()) ?? '/' }).end();
    },
    'GET /oauth/callback': async (_req, res, url) => {
      const code = url.searchParams.get('code');
      let location = '/';
      try {
        if (!code) throw new MetricoolError('Metricool was not connected.');
        await metricool.finishSignIn({ code, state: url.searchParams.get('state') });
      } catch (error) {
        console.error('Metricool sign-in failed:', error.message);
        location = '/?signin=failed';
      }
      res.writeHead(302, { location }).end();
    },
    'GET /api/brands': () => metricool.brands(),
    'GET /api/posts': async (_req, _res, url) => {
      const { id, timezone } = await findBrand(url.searchParams.get('brand'));
      const now = Date.now();
      return metricool.upcoming(id, {
        from: withOffset(`${localDay(now, timezone)}T00:00`, timezone),
        to: withOffset(`${localDay(now + DAYS_AHEAD * 86_400_000, timezone)}T23:59`, timezone),
        timezone,
      });
    },
    'POST /api/posts': async (req) => {
      const input = await readJson(req);
      const brand = await findBrand(input.brand);
      const post = buildPost(input, { timezone: brand.timezone, connected: Object.keys(brand.accounts) });
      await metricool.schedule(brand.id, post);
      return { when: post.info.publicationDate };
    },
    'POST /api/disconnect': async () => {
      await metricool.signOut();
      return {};
    },
  };

  return createServer(async (req, res) => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'self'; frame-ancestors 'none'");
    try {
      // The app acts on the signed-in Metricool account, so other websites must not be able to drive it.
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
      if (error instanceof MetricoolError) return send(502, { error: `Metricool: ${error.message}` });
      console.error(error);
      send(502, { error: 'Could not reach Metricool. Check Metricool before trying again, in case the post went through.' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  const metricool = new Metricool({
    url: process.env.METRICOOL_URL ?? 'https://ai.metricool.com/mcp',
    authFile: fileURLToPath(new URL('data/metricool.json', root)),
    redirectUrl: `http://localhost:${port}/oauth/callback`,
  });
  createApp({ metricool, port }).listen(port, '127.0.0.1', () => {
    console.log(`Socialposter is running. Open http://localhost:${port}`);
  });
}
