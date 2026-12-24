import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../../relay/src/router.ts';
import { Hub, HubError } from '../../relay/src/hub.ts';
import { memSql } from './helpers.ts';

const ID = '800000000000000001';
const ID2 = '800000000000000002';
const ID3 = '800000000000000003';
const MIN = 60_000;

const msg = (id: string, extra: Record<string, unknown> = {}) => ({
  messageId: id, content: `問題 ${id}`, authorDisplayName: '主人', trustScope: 'owner',
  channelId: '600000000000000006', guildId: '400000000000000004', authorId: '200000000000000002', conversationKey: 'owner',
  persona: { id: 'p', name: 'P', emoji: '', prompt: '私人人設' },
  memoryPolicy: { allowRead: true, allowWrite: false, writeMode: 'owner_only', injectEntries: [{ id: 'm', scope: 'owner_private', content: '私人記憶' }] },
  fallback: { wait_seconds: 180, daily_limit: 20 }, ...extra,
});

function setup() {
  let t = 1_000_000_000;
  const sql = memSql();
  const hub = new Hub(sql, () => t);
  return {
    hub, sql,
    /** Time passes with the Owner's watcher polling as usual (once it has shown up at all). */
    tick: (ms: number) => {
      for (let left = ms; left > 0; left -= 30_000) {
        t += Math.min(left, 30_000);
        if (hub.health().muse_last_seen_at) hub.museAdminClaim({});
      }
    },
    /** Time passes while the Owner's Muse is asleep. */
    sleep: (ms: number) => (t += ms),
    items: (type?: string) => hub.daemonOutbox(50).items.filter((i) => !type || i.type === type),
    friend: (b: unknown = {}) => hub.friendClaim(b).messages as any[],
    muse: (b: unknown = {}) => hub.museClaim(b).messages as any[],
  };
}
const status = (n: number) => (e: unknown) => e instanceof HubError && e.status === n;

test('friend: nothing before the wait is over; then only the allowlisted fields are handed over', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  assert.equal('fallback' in s.muse()[0], false, 'the owner’s Muse never sees the handover settings');
  s.tick(3 * MIN - 1);
  assert.equal(s.friend().length, 0);
  s.tick(1);
  const got = s.friend();
  assert.equal(got.length, 1);
  assert.deepEqual(Object.keys(got[0]).sort(), ['authorDisplayName', 'claim', 'content', 'messageId']);
  assert.equal(got[0].content, `問題 ${ID}`);
  assert.equal(s.friend().length, 0, 'leased');
  assert.deepEqual(s.items('progress').map((i) => i.stage), ['handover'], 'replaces the older progress item');
});

test('friend: messages without `fallback`, from guests, with images, or with bad settings are never handed over', () => {
  const s = setup();
  const bad = [
    { fallback: undefined }, { trustScope: 'public' }, { trustScope: 'friend' }, { attachments: [{ url: 'x' }] },
    { fallback: { wait_seconds: 5, daily_limit: 20 } }, { fallback: { wait_seconds: 180, daily_limit: 0 } }, { fallback: 'yes' }, { content: '  ' },
  ];
  const r = s.hub.daemonInbox({ messages: bad.map((b, i) => msg(`80000000000000010${i}`, b)) });
  assert.equal(r.accepted.length, bad.length, 'still delivered to the owner’s Muse as usual');
  s.tick(9 * MIN);
  assert.equal(s.friend({ max: 5 }).length, 0);
});

test('friend: real progress restarts the wait, up to 8 minutes after arrival', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  s.muse({ lease_seconds: 600 });
  s.tick(2 * MIN);
  s.hub.museProgress({ source_message_id: ID, stage: 'searching' });
  s.tick(2 * MIN);
  assert.equal(s.friend().length, 0, '4 min: still working');
  s.hub.museProgress({ source_message_id: ID, stage: 'drafting' });
  s.tick(2 * MIN);
  s.hub.museProgress({ source_message_id: ID, stage: 'drafting' });
  s.tick(2 * MIN - 1);
  assert.equal(s.friend().length, 0);
  s.tick(1);
  assert.equal(s.friend().length, 1, '8 min cap');
});

test('friend: a watcher that only re-claims and sends a scripted "thinking" does not delay the handover', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  for (let i = 0; i < 2; i++) {
    assert.equal(s.muse({ lease_seconds: 60 }).length, 1);
    s.hub.museProgress({ source_message_id: ID, stage: 'thinking' });
    s.tick(90_000);
  }
  assert.equal(s.friend().length, 1, '3 min after arrival');
});

test('friend: first answer wins in both directions and the text is dropped', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID), msg(ID2)] });
  s.muse({ max: 5, lease_seconds: 600 });
  s.tick(3 * MIN);
  assert.equal(s.friend({ max: 5 }).length, 2);
  s.hub.friendReply({ source_message_id: ID, content: '代答' });
  assert.throws(() => s.hub.museReply({ source_message_id: ID, content: '慢了' }), status(409));
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: '再一次' }), status(409));
  s.hub.museReply({ source_message_id: ID2, content: '本人' });
  assert.throws(() => s.hub.friendReply({ source_message_id: ID2, content: '慢了' }), status(409));
  assert.deepEqual(s.items('reply').map((i) => [i.source_message_id, i.content, i.via]), [[ID, '代答', 'friend'], [ID2, '本人', undefined]]);
  const left = JSON.stringify([...s.sql.exec('SELECT * FROM fallback').toArray(), ...s.sql.exec('SELECT * FROM inbox').toArray()]);
  assert.ok(!left.includes('問題'), 'message text is gone from both tables');
  s.tick(20 * MIN);
  assert.equal(s.friend().length, 0);
  assert.equal(s.items('expired').length, 0);
});

test('friend: an ack from the owner’s Muse ends it for both; a friend ack only hands it back', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID), msg(ID2)] });
  s.muse({ max: 5, lease_seconds: 600 });
  s.tick(3 * MIN);
  s.friend({ max: 5 });
  s.hub.museAck({ source_message_id: ID });
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: 'x' }), status(409));
  s.hub.friendAck({ source_message_id: ID2 });
  assert.equal(s.items('progress').find((i) => i.source_message_id === ID2)?.stage, 'handback');
  assert.throws(() => s.hub.friendReply({ source_message_id: ID2, content: 'x' }), status(409));
  s.tick(5 * MIN);
  assert.equal(s.friend({ max: 5 }).length, 0, 'not offered again');
  s.hub.museReply({ source_message_id: ID2, content: '我來' });
  assert.equal(s.items('reply').length, 1);
});

test('friend: the timeout notice waits for the friend, and is sent once', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID), msg(ID2)] });
  for (let i = 0; i < 5; i++) { s.muse({ max: 5, lease_seconds: 60 }); s.tick(MIN + 1); if (i === 2) s.friend({ max: 5, lease_seconds: 600 }); }
  s.muse();
  assert.equal(s.items('expired').length, 0, 'the friend is still working');
  assert.throws(() => s.hub.museReply({ source_message_id: ID, content: '太晚' }), status(410));
  s.hub.friendReply({ source_message_id: ID, content: '代答' });
  assert.equal(s.items('reply').length, 1);
  s.tick(9 * MIN);
  s.friend();
  s.muse();
  assert.deepEqual(s.items('expired').map((i) => i.source_message_id), [ID2]);
  assert.throws(() => s.hub.friendReply({ source_message_id: ID2, content: 'x' }), status(410));
});

test('friend: declining after the owner’s Muse gave up sends the timeout notice', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  for (let i = 0; i < 5; i++) { s.muse({ lease_seconds: 60 }); s.tick(MIN + 1); if (i === 2) s.friend(); }
  s.muse();
  s.hub.friendAck({ source_message_id: ID });
  assert.equal(s.items('expired').length, 1);
});

test('friend: owner’s watcher is offline → the friend answers; if the friend stalls too, it times out after 10 min', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  s.tick(3 * MIN);
  assert.equal(s.friend().length, 1);
  s.tick(10 * MIN + 1);
  assert.equal(s.items('expired').length, 1, 'noticed by the daemon’s own polling, no Muse needed');
  assert.equal(s.muse().length, 0);
});

test('friend: a stalled friend never cuts off the owner’s Muse while it holds a live lease', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  s.tick(3 * MIN);
  s.friend();
  s.tick(9 * MIN);
  s.muse({ lease_seconds: 600 });
  s.tick(2 * MIN);
  assert.equal(s.items('expired').length, 0);
  assert.equal(s.items('progress').at(-1)?.stage, 'handback');
  s.hub.museReply({ source_message_id: ID, content: '終於' });
  assert.equal(s.items('reply').length, 1);
});

test('friend: the daily limit counts handed-over messages in a rolling 24 h', () => {
  const s = setup();
  const lim = { fallback: { wait_seconds: 60, daily_limit: 2 } };
  s.hub.daemonInbox({ messages: [msg(ID, lim), msg(ID2, lim), msg(ID3, lim)] });
  s.tick(MIN);
  assert.equal(s.friend({ max: 5 }).length, 2);
  s.hub.friendReply({ source_message_id: ID, content: 'a' });
  s.hub.friendReply({ source_message_id: ID2, content: 'b' });
  assert.equal(s.friend({ max: 5 }).length, 0, 'answered messages still count');
  s.tick(24 * 60 * MIN);
  s.hub.daemonInbox({ messages: [msg('800000000000000009', lim)] });
  s.tick(MIN);
  assert.equal(s.friend({ max: 5 }).length, 1);
});

test('friend: text only; unknown, unclaimed or malformed ids are refused', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: '偷跑' }), status(409));
  assert.throws(() => s.hub.friendReply({ source_message_id: ID3, content: 'x' }), status(404));
  assert.throws(() => s.hub.friendAck({ source_message_id: "1' OR 1=1" }), status(400));
  s.tick(3 * MIN);
  s.friend();
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: 'x', tool_calls: [{ name: 'music.stop', args: {} }] }), status(400));
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: 'x', memory_proposals: [{ content: 'm' }] }), status(400));
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: ' ' }), status(400));
  assert.throws(() => s.hub.friendReply({ source_message_id: ID, content: 'x'.repeat(20_001) }), status(413));
  s.hub.friendReply({ source_message_id: ID, content: 'ok' });
});

test('friend: text is kept at most 24 h even if nobody ever claims it', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  s.tick(24 * 60 * MIN + 1);
  assert.equal(s.friend().length, 0);
  assert.ok(!JSON.stringify(s.sql.exec('SELECT * FROM fallback').toArray()).includes('問題'));
});

test('friend: an outbox table from an older Worker gains the `via` column', () => {
  const sql = memSql('CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, source_message_id TEXT NOT NULL, content TEXT, tool_calls TEXT, memory_proposals TEXT, created_at INTEGER NOT NULL)');
  let t = 1_000_000_000;
  const hub = new Hub(sql, () => t);
  hub.daemonInbox({ messages: [msg(ID)] });
  t += 3 * MIN;
  hub.friendClaim({});
  hub.friendReply({ source_message_id: ID, content: 'ok' });
  assert.equal(hub.daemonOutbox(20).items.at(-1)?.via, 'friend');
});

// ---------------------------------------------------------------- router
const D = 'd'.repeat(64), M = 'm'.repeat(64), F = 'f'.repeat(64);
const call = (hub: Hub) => async (op: string, body: unknown) => {
  const ops: Record<string, () => unknown> = {
    health: () => hub.health(), 'muse.claim': () => hub.museClaim(body), 'friend.claim': () => hub.friendClaim(body),
    'friend.reply': () => hub.friendReply(body), 'friend.ack': () => hub.friendAck(body), 'friend.health': () => hub.friendHealth(),
  };
  if (!ops[op]) throw new HubError(404, 'not found');
  return ops[op]();
};
const req = (method: string, path: string, token: string) =>
  new Request('https://r.example.dev' + path, { method, headers: { authorization: `Bearer ${token}` }, ...(method === 'POST' ? { body: '{}' } : {}) });

test('router friend: FRIEND_TOKEN opens only /friend/*, and /friend/* opens only with it', async () => {
  const c = call(new Hub(memSql()));
  const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
  assert.equal((await handle(req('POST', '/friend/claim', F), env, c)).status, 200);
  for (const [m, p] of [['POST', '/muse/claim'], ['POST', '/muse/reply'], ['GET', '/muse/image'], ['POST', '/muse/admin/claim'], ['POST', '/daemon/inbox'], ['GET', '/daemon/outbox'], ['GET', '/daemon/health']]) {
    assert.equal((await handle(req(m, p, F), env, c)).status, 401, p);
  }
  for (const t of [D, M]) assert.equal((await handle(req('POST', '/friend/claim', t), env, c)).status, 401);
  assert.equal((await handle(req('POST', '/friend/claim', F), { DAEMON_TOKEN: D, MUSE_TOKEN: M }, c)).status, 401, 'off until the secret is set');
});

test('router friend: a FRIEND_TOKEN equal to another token is refused; health tells the App but not the friend', async () => {
  const hub = new Hub(memSql());
  const c = call(hub);
  for (const dup of [D, M]) assert.equal((await handle(req('GET', '/daemon/health', D), { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: dup }, c)).status, 500);
  const health = async (env: object) => (await (await handle(req('GET', '/daemon/health', D), env, c)).json()) as any;
  const base = { DAEMON_TOKEN: D, MUSE_TOKEN: M };
  assert.equal((await health(base)).friend_token_set, false);
  let h = await health({ ...base, FRIEND_TOKEN: F });
  assert.deepEqual([h.friend_token_set, h.friend_last_seen_at, h.features.includes('friend_fallback')], [true, null, true]);
  const own = (await (await handle(req('GET', '/friend/health', F), { ...base, FRIEND_TOKEN: F }, c)).json()) as any;
  assert.deepEqual(Object.keys(own).sort(), ['ok', 'wake_path'], 'nothing about the owner’s queue');
  h = await health({ ...base, FRIEND_TOKEN: F });
  assert.ok(h.friend_last_seen_at);
});

test('friend: the owner’s Muse gives up before the wait is over → offered at once; friend offline → timeout after 2 min', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID), msg(ID2)] });
  for (let i = 0; i < 5; i++) { s.muse({ max: 5, lease_seconds: 15 }); s.tick(16_000); }
  s.muse();
  assert.equal(s.items('expired').length, 0);
  assert.deepEqual(s.friend().map((m) => m.messageId), [ID], 'no reason to wait any longer');
  s.tick(2 * MIN + 1);
  assert.deepEqual(s.items('expired').map((i) => i.source_message_id), [ID2]);
  s.hub.friendReply({ source_message_id: ID, content: 'ok' });
});

test('friend: at the daily limit, a waiting message never blocks re-claiming one already handed over', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID, { fallback: { wait_seconds: 480, daily_limit: 1 } })] });
  s.tick(1);
  s.hub.daemonInbox({ messages: [msg(ID2, { fallback: { wait_seconds: 420, daily_limit: 1 } })] });
  s.tick(7 * MIN);
  assert.deepEqual(s.friend({ lease_seconds: 60 }).map((m) => m.messageId), [ID2]);
  s.tick(MIN + 1);
  assert.deepEqual(s.friend().map((m) => m.messageId), [ID2], 'its lease lapsed; the older one is over the limit');
});

// ---------------------------------------------------------------- wake URL (polled by a hook script that holds no credentials)
test('friend wake: says only that something is waiting; same signal until it is taken; respects wait and limit', () => {
  const s = setup();
  const lim = { fallback: { wait_seconds: 180, daily_limit: 1 } };
  s.hub.daemonInbox({ messages: [msg(ID, lim)] });
  assert.equal(s.hub.health().friend_last_seen_at, null);
  assert.deepEqual(s.hub.friendWake(), { signal: null });
  assert.ok(s.hub.health().friend_last_seen_at, 'polling the wake URL counts as online');
  s.tick(3 * MIN);
  const first = s.hub.friendWake();
  assert.match(first.signal!, /^[0-9]+-[0-9]+$/);
  assert.deepEqual(Object.keys(first), ['signal']);
  assert.deepEqual(s.hub.friendWake(), first, 'a model that cannot run is not woken again and again');
  assert.equal(s.items().length, 0, 'looking hands nothing over');
  s.friend({ lease_seconds: 60 });
  assert.equal(s.hub.friendWake().signal, null, 'being answered');
  s.tick(MIN + 1);
  const again = s.hub.friendWake().signal;
  assert.ok(again && again !== first.signal, 'lease lapsed: a new signal');
  s.friend();
  s.hub.friendReply({ source_message_id: ID, content: 'ok' });
  s.hub.daemonInbox({ messages: [msg(ID2, lim)] });
  s.tick(3 * MIN);
  assert.equal(s.hub.friendWake().signal, null, 'over the daily limit');
});

test('router friend wake: the path comes from /friend/health, needs no token, and dies with FRIEND_TOKEN', async () => {
  let t = 1_000_000_000;
  const hub = new Hub(memSql(), () => t);
  const base = call(hub);
  const c = async (op: string, body: unknown) => (op === 'friend.wake' ? hub.friendWake() : base(op, body));
  const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
  const { wake_path } = (await (await handle(req('GET', '/friend/health', F), env, c)).json()) as any;
  assert.match(wake_path, /^\/friend\/wake\/[0-9a-f]{32}$/);
  assert.ok(!wake_path.includes(F.slice(0, 8)));
  const get = (path: string, e: object = env, method = 'GET') => handle(new Request('https://r.example.dev' + path, { method }), e, c);
  assert.equal((await get(wake_path)).status, 204);
  hub.daemonInbox({ messages: [msg(ID)] });
  t += 3 * MIN;
  const hit = await get(wake_path);
  assert.equal(hit.status, 200);
  assert.deepEqual(Object.keys((await hit.json()) as object), ['signal']);
  assert.equal((await get('/friend/wake/' + '0'.repeat(32))).status, 401);
  assert.equal((await get(wake_path, { ...env, FRIEND_TOKEN: 'x'.repeat(64) })).status, 401);
  assert.equal((await get(wake_path, { DAEMON_TOKEN: D, MUSE_TOKEN: M })).status, 401);
  assert.equal((await get(wake_path, env, 'POST')).status, 404);
});

test('friend: the Owner’s Muse has been silent for over 5 minutes → no point in waiting', () => {
  const s = setup();
  const long = { fallback: { wait_seconds: 480, daily_limit: 20 } };
  s.muse();
  s.sleep(5 * MIN - 1);
  s.hub.daemonInbox({ messages: [msg(ID, long)] });
  assert.equal(s.hub.friendWake().signal, null, 'hooks can pause for minutes: could still be there');
  s.sleep(2);
  assert.ok(s.hub.friendWake().signal);
  assert.equal(s.friend().length, 1);
  s.hub.friendReply({ source_message_id: ID, content: '代答' });
  assert.equal(s.items('reply').length, 1);
});

test('friend: silence while the Owner’s Muse holds the message is work, not absence', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID, { fallback: { wait_seconds: 480, daily_limit: 20 } })] });
  s.muse({ lease_seconds: 360 });
  s.sleep(359_000);
  assert.equal(s.friend().length, 0);
  s.sleep(2_000);
  assert.equal(s.friend().length, 1, 'lease lapsed, never reported any progress and still nobody there');
});

test('friend: once the Owner’s Muse reported progress, silence alone never hands the message over', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID, { fallback: { wait_seconds: 480, daily_limit: 20 } })] });
  s.muse({ lease_seconds: 120 });
  s.hub.museProgress({ source_message_id: ID, stage: 'drafting' });
  s.sleep(8 * MIN - 1);
  assert.equal(s.hub.friendWake().signal, null);
  s.sleep(1);
  assert.ok(s.hub.friendWake().signal, 'the normal wait still applies');
});

test('friend: a Muse that was never connected is not "offline"; the normal wait applies', () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  s.sleep(2 * MIN);
  assert.equal(s.friend().length, 0);
  s.sleep(MIN);
  assert.equal(s.friend().length, 1);
});

test('friend: a v0.5.0 fallback table without progress_at is migrated in place', () => {
  const sql = memSql();
  new Hub(sql);
  sql.exec('ALTER TABLE fallback DROP COLUMN progress_at');
  const hub = new Hub(sql);
  hub.daemonInbox({ messages: [msg(ID)] });
  hub.museClaim({});
  hub.museProgress({ source_message_id: ID, stage: 'drafting' });
  assert.equal(hub.friendWake().signal, null);
});
