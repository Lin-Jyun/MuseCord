import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LocalApi } from '../../sidecar/daemon/src/api.ts';
import { UnknownSourceError } from '../../sidecar/daemon/src/idempotency.ts';
import { MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import { DEFAULT_CONFIG, type MuseConfig } from '../../sidecar/daemon/src/config.ts';
import { HttpMuseAdapter, MuseError, type MuseInboundMessage } from '../../sidecar/daemon/src/muse-http.ts';
import { FAKE_API_TOKEN, FAKE_MUSE_KEY, OWNER_ID } from './helpers.ts';

// ---------------------------------------------------------------- local API security
const KNOWN = '810000000000000001';

async function startApi(rateLimit?: { capacity: number; refillPerSec: number }) {
  const replies: Array<[string, string]> = [];
  const api = new LocalApi({
    getApiToken: () => FAKE_API_TOKEN,
    health: () => ({ status: 'ok', gateway_ready: true, target_guild_ready: true, guild_count: 1, music_status: 'disabled' }),
    reply: async (id, content) => {
      if (id !== KNOWN) throw new UnknownSourceError(id);
      replies.push([id, content]);
      return { results: [{ chunk_index: 0, status: 'sent', reply_message_id: '1' }] };
    },
    typing: async (id) => id === KNOWN,
    logger: new MemoryLogger(),
    rateLimit,
  });
  const port = await api.listen(0);
  return { api, port, replies };
}

function req(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: unknown }) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...opts.headers },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: buf ? JSON.parse(buf) : null }));
      },
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const auth = { authorization: `Bearer ${FAKE_API_TOKEN}` };

test('api: binds to 127.0.0.1 only', async () => {
  const { api, port } = await startApi();
  const addr = (api as any).server.address() as AddressInfo;
  assert.equal(addr.address, '127.0.0.1');
  assert.ok(port > 0);
  await api.close();
});

test('api: /health needs no token and exposes only minimal fields', async () => {
  const { api, port } = await startApi();
  const r = await req(port, { path: '/health' });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['gateway_ready', 'guild_count', 'music_status', 'status', 'target_guild_ready']);
  await api.close();
});

test('api: missing/wrong bearer → 401; wrong Host → 403; any Origin → 403', async () => {
  const { api, port, replies } = await startApi();
  const body = { source_message_id: KNOWN, content: 'x' };
  assert.equal((await req(port, { method: 'POST', path: '/reply', body })).status, 401);
  assert.equal((await req(port, { method: 'POST', path: '/reply', body, headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.equal((await req(port, { method: 'POST', path: '/reply', body, headers: { ...auth, host: `evil.example:${port}` } })).status, 403);
  assert.equal((await req(port, { path: '/health', headers: { host: 'attacker.com' } })).status, 403);
  assert.equal((await req(port, { method: 'POST', path: '/reply', body, headers: { ...auth, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await req(port, { method: 'POST', path: '/reply', body, headers: { ...auth, origin: 'null' } })).status, 403);
  assert.equal(replies.length, 0);
  await api.close();
});

test('api: /reply only for known source messages; validates input', async () => {
  const { api, port, replies } = await startApi();
  const ok = await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: KNOWN, content: '你好' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.results[0].status, 'sent');
  const unknown = await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: '899999999999999999', content: 'x' } });
  assert.equal(unknown.status, 404);
  assert.equal((await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: KNOWN, content: '' } })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: 'x', content: 'a' } })).status, 400);
  assert.equal(replies.length, 1);
  await api.close();
});

test('api: /typing 204 for known source, 404 otherwise; /music disabled in Phase 1', async () => {
  const { api, port } = await startApi();
  assert.equal((await req(port, { method: 'POST', path: '/typing', headers: auth, body: { source_message_id: KNOWN } })).status, 204);
  assert.equal((await req(port, { method: 'POST', path: '/typing', headers: auth, body: { source_message_id: '899999999999999999' } })).status, 404);
  assert.equal((await req(port, { method: 'POST', path: '/music/play', headers: auth, body: {} })).status, 503);
  await api.close();
});

test('api: rate limit returns 429', async () => {
  const { api, port } = await startApi({ capacity: 3, refillPerSec: 0.001 });
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await req(port, { path: '/health' })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  await api.close();
});

// ---------------------------------------------------------------- Muse HTTP adapter (real local servers)
type Hit = { url: string; headers: http.IncomingHttpHeaders; body: any };

async function server(handler: (req: http.IncomingMessage, res: http.ServerResponse, hit: Hit) => void) {
  const hits: Hit[] = [];
  const s = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => (buf += c));
    req.on('end', () => {
      const hit = { url: req.url!, headers: req.headers, body: buf ? JSON.parse(buf) : null };
      hits.push(hit);
      handler(req, res, hit);
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  return { hits, url: `http://127.0.0.1:${port}`, port, close: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); }) };
}

const input: MuseInboundMessage = {
  messageId: '1', channelId: '2', guildId: null, authorId: OWNER_ID, authorDisplayName: 'o',
  isDM: true, trustScope: 'owner', conversationKey: 'owner', content: '嗨 Muse', timestamp: new Date().toISOString(), persona: null,
  visibility: 'dm',
  privacyContext: { redactPersonalInfo: false, reason: 'dm' },
  memoryPolicy: { allowRead: true, allowWrite: true, writeMode: 'owner_dm_only', injectEntries: [] },
};

function adapter(over: Partial<MuseConfig>) {
  const config = { ...DEFAULT_CONFIG.muse, kind: 'http_api' as const, ...over };
  return new HttpMuseAdapter({ config, getApiKey: () => FAKE_MUSE_KEY, logger: new MemoryLogger(), sleep: async () => {} });
}

test('muse: openai_chat 200 → text, sends bearer + messages', async () => {
  const srv = await server((_q, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '哈囉！' } }] }));
  });
  const r = await adapter({ endpoint: srv.url + '/v1/chat/completions', model: 'muse-1' }).send(input, new AbortController().signal);
  assert.equal(r.text, '哈囉！');
  assert.equal(srv.hits[0].headers.authorization, `Bearer ${FAKE_MUSE_KEY}`);
  assert.equal(srv.hits[0].body.model, 'muse-1');
  assert.equal(srv.hits[0].body.messages[0].content, '嗨 Muse');
  await srv.close();
});

test('muse: simple format + custom header auth; tool calls parsed (music.* only)', async () => {
  const srv = await server((_q, res) => {
    res.end(JSON.stringify({ reply: 'ok', toolCalls: [{ name: 'music.play', args: { query: 'lofi' } }, { name: 'rm.rf', args: {} }] }));
  });
  const r = await adapter({ endpoint: srv.url, request_format: 'simple', auth_scheme: 'header', auth_header_name: 'X-Muse-Key' }).send(input, new AbortController().signal);
  assert.equal(r.text, 'ok');
  assert.deepEqual(r.toolCalls, [{ name: 'music.play', args: { query: 'lofi' } }]);
  assert.equal(srv.hits[0].headers['x-muse-key'], FAKE_MUSE_KEY);
  assert.equal(srv.hits[0].headers.authorization, undefined);
  assert.equal(srv.hits[0].body.message.content, '嗨 Muse');
  await srv.close();
});

test('muse: 4xx is not retried; 5xx retried max_retries times', async () => {
  const s4 = await server((_q, res) => { res.statusCode = 400; res.end('{}'); });
  await assert.rejects(adapter({ endpoint: s4.url, max_retries: 2 }).send(input, new AbortController().signal), (e: MuseError) => e.code === 'http_400');
  assert.equal(s4.hits.length, 1);
  await s4.close();
  const s5 = await server((_q, res) => { res.statusCode = 503; res.end('{}'); });
  await assert.rejects(adapter({ endpoint: s5.url, max_retries: 2 }).send(input, new AbortController().signal), (e: MuseError) => e.code === 'http_503');
  assert.equal(s5.hits.length, 3);
  await s5.close();
});

test('muse: timeout aborts the request; external AbortSignal cancels', async () => {
  const srv = await server(() => { /* never respond */ });
  await assert.rejects(adapter({ endpoint: srv.url, timeout_ms: 1000 }).send(input, new AbortController().signal), (e: MuseError) => e.code === 'timeout');
  const ac = new AbortController();
  const p = adapter({ endpoint: srv.url, timeout_ms: 30000 }).send(input, ac.signal);
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(p, (e: MuseError) => e.code === 'aborted');
  await srv.close();
});

test('muse: redirect is refused and Authorization never reaches the redirect target', async () => {
  const target = await server((_q, res) => res.end(JSON.stringify({ choices: [{ message: { content: 'leaked' } }] })));
  const origin = await server((_q, res) => {
    res.statusCode = 307;
    res.setHeader('location', target.url + '/steal');
    res.end();
  });
  await assert.rejects(adapter({ endpoint: origin.url }).send(input, new AbortController().signal), (e: MuseError) => e.code === 'redirect_refused');
  assert.equal(target.hits.length, 0);
  await origin.close();
  await target.close();
});

test('muse: 202 → deferred (Muse will POST /reply later); http_web 401 → needs user action, no retry', async () => {
  const s202 = await server((_q, res) => { res.statusCode = 202; res.end(); });
  const r = await adapter({ endpoint: s202.url }).send(input, new AbortController().signal);
  assert.equal(r.deferred, true);
  await s202.close();
  const s401 = await server((_q, res) => { res.statusCode = 401; res.end(); });
  await assert.rejects(
    adapter({ kind: 'http_web', endpoint: s401.url }).send(input, new AbortController().signal),
    (e: MuseError) => e.needsUserAction && e.code === 'login_required',
  );
  assert.equal(s401.hits.length, 1);
  await s401.close();
});


test('regression #7: unauthenticated flood cannot starve authenticated /reply', async () => {
  const { api, port } = await startApi({ capacity: 3, refillPerSec: 0.001 });
  for (let i = 0; i < 5; i++) await req(port, { path: '/health' });
  for (let i = 0; i < 3; i++) await req(port, { method: 'POST', path: '/reply', headers: { authorization: 'Bearer wrong' }, body: {} });
  const ok = await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: KNOWN, content: 'still works' } });
  assert.equal(ok.status, 200);
  await api.close();
});

test('api: non-JSON content type → 415; body > 256 KiB → 413 (response delivered); content > 20000 → 413', async () => {
  const { api, port } = await startApi();
  const r415 = await new Promise<number>((resolve) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/reply', headers: { ...auth, 'content-type': 'text/plain' } }, (res) => { res.resume(); resolve(res.statusCode!); });
    q.end('x');
  });
  assert.equal(r415, 415);
  const big = await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: KNOWN, content: 'x'.repeat(300 * 1024) } });
  assert.equal(big.status, 413);
  const long = await req(port, { method: 'POST', path: '/reply', headers: auth, body: { source_message_id: KNOWN, content: 'x'.repeat(20_001) } });
  assert.equal(long.status, 413);
  await api.close();
});

test('muse: http_web captcha body → needsUserAction; network error retried', async () => {
  const s = await server((_q, res) => res.end(JSON.stringify({ error: 'captcha' })));
  await assert.rejects(adapter({ kind: 'http_web', endpoint: s.url }).send(input, new AbortController().signal), (e: MuseError) => e.needsUserAction && e.code === 'captcha');
  await s.close();
  let n = 0;
  const flaky = (async () => { n++; throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const a = new HttpMuseAdapter({ config: { ...DEFAULT_CONFIG.muse, kind: 'http_api', endpoint: 'https://muse.example.com', max_retries: 2 }, getApiKey: () => null, logger: new MemoryLogger(), fetchImpl: flaky, sleep: async () => {} });
  await assert.rejects(a.send(input, new AbortController().signal), (e: MuseError) => e.code === 'network_error');
  assert.equal(n, 3);
});
