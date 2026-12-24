import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../../relay/src/router.ts';
import { Hub } from '../../relay/src/hub.ts';
import { memSql } from './helpers.ts';

const ID = '800000000000000001';
const ID2 = '800000000000000002';
const ADMIN = 'adm_12345678-aaaa-bbbb';
const MIN = 60_000;

const msg = (id: string) => ({ messageId: id, content: `問題 ${id}`, authorDisplayName: '主人', trustScope: 'owner' });

function setup() {
  let t = 1_000_000_000;
  const hub = new Hub(memSql(), () => t);
  return {
    hub,
    pass: (ms: number) => (t += ms),
    wake: () => hub.museWake().signal,
    claim: (lease_seconds = 300) => hub.museClaim({ max: 1, lease_seconds }).messages as any[],
    items: (type: string) => hub.daemonOutbox(50).items.filter((i) => i.type === type),
  };
}

test('muse wake: signals a waiting message without its content, and counts as being online', () => {
  const s = setup();
  assert.equal(s.hub.health().muse_last_seen_at, null);
  assert.deepEqual(s.hub.museWake(), { signal: null });
  assert.ok(s.hub.health().muse_last_seen_at);
  s.hub.daemonInbox({ messages: [msg(ID)] });
  const first = s.wake();
  assert.match(first!, /^[0-9]+-[0-9]+-[0-9]+$/);
  assert.equal(s.wake(), first, 'same signal while the model is starting');
  assert.equal(s.items('progress').length, 0, 'looking claims nothing');
  s.claim();
  assert.equal(s.wake(), null, 'being answered');
  s.hub.museReply({ source_message_id: ID, content: 'ok' });
  assert.equal(s.wake(), null);
});

test('muse wake: a lapsed lease is offered again with a new signal', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  const first = s.wake();
  s.claim(60);
  s.pass(MIN + 1);
  const again = s.wake();
  assert.ok(again && again !== first);
  assert.equal(s.claim().length, 1);
});

test('muse wake: nobody else polls /muse/claim, so it also gives up after 5 leases', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  for (let i = 0; i < 5; i++) {
    assert.ok(s.wake(), `lease ${i + 1}`);
    s.claim(60);
    s.pass(MIN + 1);
  }
  assert.equal(s.wake(), null);
  assert.equal(s.items('expired').length, 1);
});

test('muse wake: a model that did not start is woken again every 5 minutes, but not forever', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  const seen = new Set<string | null>();
  for (let i = 0; i < 4 * 120; i++) {
    seen.add(s.wake());
    s.pass(15_000);
  }
  assert.equal(seen.size, 6);
  s.hub.daemonInbox({ messages: [msg(ID2)] });
  assert.ok(!seen.has(s.wake()), 'an old unanswered message never hides a new one');
});

test('muse wake: memory tasks wake it too', () => {
  const s = setup();
  s.hub.daemonAdmin({ request_id: ADMIN, action: 'list' });
  assert.match(s.wake()!, /^[0-9]+-[0-9]+-[0-9]+$/);
  s.hub.museAdminClaim({});
  assert.equal(s.wake(), null);
});

test('muse wake: a question held for the friend’s Muse does not wake it yet', () => {
  const s = setup();
  s.hub.friendWake();
  s.hub.daemonInbox({ messages: [{ ...msg(ID), collab: { wait_seconds: 180, daily_limit: 20 } }] });
  assert.equal(s.wake(), null);
  s.hub.friendClaim({});
  s.hub.friendReply({ source_message_id: ID, content: '朋友的答案' });
  assert.ok(s.wake());
});

test('router muse wake: the path comes from /muse/health only, needs no token, and dies with MUSE_TOKEN', async () => {
  const D = 'd'.repeat(64), M = 'm'.repeat(64), F = 'f'.repeat(64);
  const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
  const s = setup();
  const call = async (op: string) => {
    if (op === 'health') return s.hub.health();
    if (op === 'muse.wake') return s.hub.museWake();
    if (op === 'friend.wake') return s.hub.friendWake();
    throw new Error(`unexpected ${op}`);
  };
  const get = (path: string, token?: string, e: object = env, method = 'GET') =>
    handle(new Request('https://r.example.dev' + path, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }), e, call);
  const { wake_path } = (await (await get('/muse/health', M)).json()) as any;
  assert.match(wake_path, /^\/muse\/wake\/[0-9a-f]{32}$/);
  assert.equal(((await (await get('/daemon/health', D)).json()) as any).wake_path, undefined);
  assert.equal((await get(wake_path)).status, 204);
  s.hub.daemonInbox({ messages: [msg(ID)] });
  const hit = await get(wake_path);
  assert.equal(hit.status, 200);
  assert.deepEqual(Object.keys((await hit.json()) as object), ['signal']);
  assert.equal((await get('/muse/wake/' + '0'.repeat(32))).status, 401);
  assert.equal((await get(wake_path.replace('/muse/', '/friend/'))).status, 401);
  assert.equal((await get(wake_path, undefined, { ...env, MUSE_TOKEN: 'x'.repeat(64) })).status, 401);
  assert.equal((await get(wake_path, undefined, env, 'POST')).status, 404);
});
