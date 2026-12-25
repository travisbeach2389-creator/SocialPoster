// A stand-in for Metricool's MCP server, with a real OAuth sign-in, so tests never touch a live account.
import { randomUUID } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export async function startFakeMetricool() {
  const clients = new Map();
  const codes = new Map();
  const tokens = new Set();
  const fake = { scheduled: [], failNext: null, revokeAll: () => tokens.clear() };

  const issue = () => {
    const access_token = randomUUID();
    tokens.add(access_token);
    return { access_token, token_type: 'bearer', expires_in: 3600 };
  };
  const provider = {
    clientsStore: {
      getClient: (id) => clients.get(id),
      registerClient: (client) => { clients.set(client.client_id, client); return client; },
    },
    async authorize(_client, params, res) {
      const code = randomUUID();
      codes.set(code, params.codeChallenge);
      const url = new URL(params.redirectUri);
      url.searchParams.set('code', code);
      url.searchParams.set('state', params.state);
      res.redirect(url.href);
    },
    challengeForAuthorizationCode: async (_client, code) => codes.get(code),
    exchangeAuthorizationCode: async () => issue(),
    exchangeRefreshToken: async () => issue(),
    async verifyAccessToken(token) {
      if (!tokens.has(token)) throw new InvalidTokenError('expired');
      return { token, clientId: 'x', scopes: [], expiresAt: Date.now() / 1000 + 3600 };
    },
  };

  const answer = (body) => ({ content: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }] });
  function mcp() {
    const server = new McpServer({ name: 'fake-metricool', version: '1.0.0' });
    server.registerTool('getBrandSettings', { inputSchema: {} }, async () => answer({
      data: [{
        id: 42, label: 'Test Brand', timezone: 'America/New_York',
        networksData: { facebookData: '1', instagramData: 'test_ig', tiktokData: 'test_tt' },
      }],
    }));
    server.registerTool('createScheduledPost', {
      inputSchema: { blogId: z.string(), date: z.string(), info: z.string() },
    }, async (args) => {
      if (fake.failNext) {
        const text = fake.failNext;
        fake.failNext = null;
        return answer(text);
      }
      fake.scheduled.push({ ...args, info: JSON.parse(args.info) });
      return answer({ data: { id: fake.scheduled.length } });
    });
    server.registerTool('getScheduledPosts', {
      inputSchema: { brandId: z.string(), fromDate: z.string(), toDate: z.string(), timezone: z.string() },
    }, async () => answer({
      data: [
        { text: 'Already out', publicationDate: { dateTime: '2020-01-01T09:00:00' }, providers: [{ network: 'instagram', status: 'PUBLISHED' }] },
        ...fake.scheduled.map(({ info }) => ({ ...info, providers: info.providers.map((p) => ({ ...p, status: 'PENDING' })) })),
      ],
    }));
    return server;
  }

  const app = express();
  const listener = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
  const base = `http://localhost:${listener.address().port}`;
  app.use(mcpAuthRouter({ provider, issuerUrl: new URL(base) }));
  app.post('/mcp', requireBearerAuth({ verifier: provider }), express.json(), async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp().connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => res.status(405).end());

  return Object.assign(fake, { url: `${base}/mcp`, close: () => { listener.closeAllConnections(); listener.close(); } });
}
