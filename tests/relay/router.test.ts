import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../../relay/src/router.ts';
import { Hub, HubError } from '../../relay/src/hub.ts';
import { memSql } from './helpers.ts';

const D = 'd'.repeat(64);
const M = 'm'.repeat(64);
const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M };
const BASE = 'https://relay.example.workers.dev';

function hubCall(hub = new Hub(memSql())) {
  return async (op: string, body: unknown, limit: number) => {
    switch (op) {
      case 'daemon.inbox': return hub.daemonInbox(body);
      case 'daemon.outbox': return hub.daemonOutbox(limit);
      case 'daemon.ack': return hub.daemonAck(body);
      case 'daemon.admin': return hub.daemonAdmin(body);
      case 'health': return hub.health();
      case 'muse.claim': return hub.museClaim(body);
      case 'muse.reply': return hub.museReply(body);
      case 'muse.typing': return hub.museTyping(body);
      case 'muse.progress': return hub.museProgress(body);
      case 'muse.adminClaim': return hub.museAdminClaim(body);
      case 'muse.adminResult': return hub.museAdminResult(body);
      case 'muse.ack': return hub.museAck(body);
      default: throw new HubError(404, 'not found');
    }
  };
}
const req = (method: string, path: string, token?: string, body?: BodyInit, headers: Record<string, string> = {}) =>
  new Request(BASE + path, { method, body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, duplex: 'half' } as RequestInit);

test('router: role isolation — daemon token cannot call muse routes and vice versa; bad/short/missing tokens → 401', async () => {
  const call = hubCall();
  assert.equal((await handle(req('GET', '/muse/health', D), env, call)).status, 401);
  assert.equal((await handle(req('GET', '/daemon/health', M), env, call)).status, 401);
  assert.equal((await handle(req('GET', '/daemon/health'), env, call)).status, 401);
  assert.equal((await handle(req('GET', '/daemon/health', 'Basic xyz'), env, call)).status, 401);
  assert.equal((await handle(req('GET', '/daemon/health', 'short'), { DAEMON_TOKEN: 'short', MUSE_TOKEN: M }, call)).status, 401, 'secrets shorter than 32 chars are never accepted');
  const ok = await handle(req('GET', '/daemon/health', D), env, call);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal((await handle(req('GET', '/nope', D), env, call)).status, 404);
});

test('router: identical DAEMON_TOKEN and MUSE_TOKEN is refused as misconfiguration', async () => {
  const r = await handle(req('GET', '/daemon/health', D), { DAEMON_TOKEN: D, MUSE_TOKEN: D }, hubCall());
  assert.equal(r.status, 500);
});

test('router: empty POST body is {}; invalid JSON 400; oversized chunked body 413 without Content-Length', async () => {
  const call = hubCall();
  assert.equal((await handle(req('POST', '/muse/claim', M), env, call)).status, 200);
  assert.equal((await handle(req('POST', '/muse/claim', M, '{bad'), env, call)).status, 400);
  const big = new ReadableStream({
    start(c) {
      for (let i = 0; i < 12; i++) c.enqueue(new Uint8Array(100_000).fill(32));
      c.close();
    },
  });
  const r = await handle(req('POST', '/muse/claim', M, big), env, call);
  assert.equal(r.status, 413);
});

test('router: HubError and RPC-encoded status map to HTTP; anything else is a bare 500 (no details leaked)', async () => {
  const hub = new Hub(memSql());
  hub.daemonInbox({ messages: [{ messageId: '800000000000000001', content: 'x' }] });
  const call = hubCall(hub);
  const body = JSON.stringify({ source_message_id: '800000000000000001', content: 'a' });
  assert.equal((await handle(req('POST', '/muse/reply', M, body), env, call)).status, 200);
  assert.equal((await handle(req('POST', '/muse/reply', M, body), env, call)).status, 409);
  const rpc = async () => { throw new Error('410|expired'); };
  assert.equal((await handle(req('POST', '/muse/reply', M, body), env, rpc)).status, 410);
  const weird = async () => { throw new Error('999|nope'); };
  assert.equal((await handle(req('POST', '/muse/reply', M, body), env, weird)).status, 500);
  const leak = async () => { throw new Error('stack secret /path/to/file.ts:42'); };
  const r = await handle(req('POST', '/muse/reply', M, body), env, leak);
  assert.deepEqual(await r.json(), { error: 'internal' });
});

test('router v0.3.0: /muse/progress, /daemon/admin and /muse/admin/{claim,result} enforce roles, route to hub, and map validation errors', async () => {
  const hub = new Hub(memSql());
  const MEM = '790000000000000001';
  const ADM = 'adm_33333333-3333-4333-8333-333333333333';
  hub.daemonInbox({ messages: [{ messageId: MEM, content: 'hi', trustScope: 'owner' }] });
  hub.museClaim({ max: 5 });
  const call = hubCall(hub);

  // Role isolation on every new endpoint.
  assert.equal((await handle(req('POST', '/muse/progress', D, JSON.stringify({ source_message_id: MEM, stage: 'thinking' })), env, call)).status, 401);
  assert.equal((await handle(req('POST', '/muse/progress', undefined, JSON.stringify({ source_message_id: MEM, stage: 'thinking' })), env, call)).status, 401);
  assert.equal((await handle(req('POST', '/daemon/admin', M, JSON.stringify({ request_id: ADM, action: 'list' })), env, call)).status, 401);
  assert.equal((await handle(req('POST', '/muse/admin/claim', D, '{}'), env, call)).status, 401);
  assert.equal((await handle(req('POST', '/muse/admin/result', D, JSON.stringify({ request_id: ADM, ok: true })), env, call)).status, 401);
  assert.equal((await handle(req('GET', '/muse/progress', M), env, call)).status, 404);
  assert.equal((await handle(req('POST', '/muse/admin-result', M, '{}'), env, call)).status, 404, 'pre-release alias is gone');

  // Muse token can update progress.
  let r = await handle(req('POST', '/muse/progress', M, JSON.stringify({ source_message_id: MEM, stage: 'searching', label: '查記憶' })), env, call);
  assert.equal(r.status, 200);
  const progress = hub.daemonOutbox(20).items.filter((i) => i.type === 'progress' && i.source_message_id === MEM);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].label, '查記憶');
  r = await handle(req('POST', '/muse/progress', M, JSON.stringify({ source_message_id: MEM, stage: 'claimed' })), env, call);
  assert.equal(r.status, 400);
  r = await handle(req('POST', '/muse/progress', M, JSON.stringify({ source_message_id: MEM, stage: 'thinking', label: 'x'.repeat(61) })), env, call);
  assert.equal(r.status, 400);

  // Daemon queues an admin task; Muse claims and answers it.
  r = await handle(req('POST', '/daemon/admin', D, JSON.stringify({ request_id: ADM, action: 'forget', target: '舊暱稱' })), env, call);
  assert.equal(r.status, 200);
  r = await handle(req('POST', '/daemon/admin', D, JSON.stringify({ request_id: MEM, action: 'list' })), env, call);
  assert.equal(r.status, 400, 'snowflake ids are not admin ids');
  r = await handle(req('POST', '/muse/admin/claim', M, '{}'), env, call);
  assert.equal(r.status, 200);
  const claimed = (await r.json()) as { tasks: any[] };
  assert.deepEqual(claimed.tasks.map((t) => [t.request_id, t.action, t.target]), [[ADM, 'forget', '舊暱稱']]);
  r = await handle(req('POST', '/muse/admin/result', M, JSON.stringify({ request_id: ADM, ok: 'yes' })), env, call);
  assert.equal(r.status, 400);
  r = await handle(req('POST', '/muse/admin/result', M, JSON.stringify({ request_id: ADM, ok: true, detail: 'done', data: { n: 1 } })), env, call);
  assert.equal(r.status, 200);
  const admin = hub.daemonOutbox(20).items.find((i) => i.type === 'admin_result' && i.source_message_id === ADM)!;
  assert.equal(admin.ok, true);
  assert.deepEqual(admin.data, { n: 1 });
  r = await handle(req('POST', '/muse/admin/result', M, JSON.stringify({ request_id: ADM, ok: false })), env, call);
  assert.equal(r.status, 409);
  r = await handle(req('POST', '/muse/admin/result', M, JSON.stringify({ request_id: 'adm_44444444-4444-4444-8444-444444444444', ok: true })), env, call);
  assert.equal(r.status, 404);

  // health exposes the protocol version to the daemon
  r = await handle(req('GET', '/daemon/health', D), env, call);
  assert.equal(((await r.json()) as { protocol_version: number }).protocol_version, 3);
});

test('router v0.3.0: /muse/reply forwards tool_calls and rejects malformed ones with 400', async () => {
  const hub = new Hub(memSql());
  const ID = '790000000000000002';
  hub.daemonInbox({ messages: [{ messageId: ID, content: 'hi', trustScope: 'owner' }] });
  hub.museClaim({ max: 5 });
  const call = hubCall(hub);
  const body = JSON.stringify({
    source_message_id: ID,
    content: '播歌',
    tool_calls: [{ name: 'music.play', args: { query: '晴天' } }],
  });
  const r = await handle(req('POST', '/muse/reply', M, body), env, call);
  assert.equal(r.status, 200);
  const item = hub.daemonOutbox(20).items.find((i) => i.type === 'reply')!;
  assert.equal(item.content, '播歌');
  assert.deepEqual(item.tool_calls, [{ name: 'music.play', args: { query: '晴天' } }]);

  const ID2 = '790000000000000003';
  hub.daemonInbox({ messages: [{ messageId: ID2, content: 'hi', trustScope: 'owner' }] });
  const bad = await handle(
    req('POST', '/muse/reply', M, JSON.stringify({ source_message_id: ID2, content: 'x', tool_calls: [{ name: 'system.exec', args: {} }] })),
    env,
    call,
  );
  assert.equal(bad.status, 400);
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'reply' && i.source_message_id === ID2).length, 0);
});
