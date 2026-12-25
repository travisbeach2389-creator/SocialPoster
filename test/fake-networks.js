// Stand-ins for Meta and TikTok, so tests never touch a live account.
import { createHash } from 'node:crypto';
import express from 'express';

export async function startFakeNetworks() {
  const app = express();
  const listener = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
  const url = `http://localhost:${listener.address().port}`;
  const fake = { url, calls: [], video: Buffer.alloc(1000, 7), uploaded: null, failInstagram: false, refreshes: 0, challenge: null };
  let nextId = 100;

  app.use(express.urlencoded({ extended: false }), express.json());

  const graph = express.Router();
  graph.get('/dialog/oauth', (req, res) => {
    res.redirect(`${req.query.redirect_uri}?${new URLSearchParams({ code: 'meta-code', state: req.query.state })}`);
  });
  graph.get('/oauth/access_token', (req, res) => {
    if (req.query.client_secret !== 'meta-secret') return res.status(400).json({ error: { message: 'bad secret' } });
    res.json({ access_token: req.query.fb_exchange_token ? 'long' : 'short' });
  });
  graph.get('/me/accounts', (req, res) => {
    res.json({
      data: req.query.access_token === 'long'
        ? [{ id: 'page1', name: 'Test Page', access_token: 'page-token', instagram_business_account: { id: 'ig1', username: 'test_ig' } }]
        : [],
    });
  });
  graph.get('/:id', (_req, res) => { res.json({ status_code: 'FINISHED', status: { video_status: 'ready' } }); });
  graph.post('/:owner/:edge', (req, res) => {
    const { access_token: token, ...params } = req.body;
    if (token !== 'page-token') return res.status(400).json({ error: { code: 190, message: 'expired' } });
    fake.calls.push([`${req.params.owner}/${req.params.edge}`, params]);
    if (fake.failInstagram && req.params.edge === 'media') {
      return res.status(400).json({ error: { code: 1, message: 'raw', error_user_msg: 'The image is too small.' } });
    }
    nextId += 1;
    res.json(params.upload_phase === 'start'
      ? { video_id: `v${nextId}`, upload_url: `${url}/fb-upload` }
      : { id: String(nextId), success: true });
  });
  app.use('/v26.0', graph);
  app.post('/fb-upload', (req, res) => {
    fake.calls.push(['fb-upload', { file_url: req.headers.file_url, authorization: req.headers.authorization }]);
    res.json({ success: true });
  });

  app.get('/tiktok/authorize', (req, res) => {
    fake.challenge = req.query.code_challenge;
    res.redirect(`${req.query.redirect_uri}?${new URLSearchParams({ code: 'tt-code', state: req.query.state })}`);
  });
  app.post('/v2/oauth/token/', (req, res) => {
    const { grant_type: grant, code_verifier: verifier } = req.body;
    if (grant === 'refresh_token') fake.refreshes += 1;
    else if (createHash('sha256').update(verifier).digest('hex') !== fake.challenge) return res.status(400).json({ error: 'invalid_grant' });
    // The first token is already due for a refresh.
    res.json({ access_token: `tt-${grant}`, refresh_token: 'r', expires_in: grant === 'refresh_token' ? 86400 : 10 });
  });
  app.post(/^\/v2\/post\/publish\//, (req, res) => {
    if (req.headers.authorization !== 'Bearer tt-refresh_token') return res.status(401).json({ error: { code: 'access_token_invalid' } });
    fake.calls.push([req.path, req.body]);
    res.json({ data: { publish_id: 'p1', upload_url: `${url}/tt-upload`, status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } });
  });
  app.put('/tt-upload', express.raw({ type: () => true, limit: '10mb' }), (req, res) => {
    fake.uploaded = { body: req.body, range: req.headers['content-range'], type: req.headers['content-type'] };
    res.status(201).end();
  });
  app.get('/clip.mp4', (_req, res) => { res.type('video/mp4').send(fake.video); });

  return Object.assign(fake, { close: () => { listener.closeAllConnections(); listener.close(); } });
}
