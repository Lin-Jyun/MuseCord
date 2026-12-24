import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, HubError } from '../../relay/src/hub.ts';
import { memSql } from './helpers.ts';

const msg = (id: string, extra: Record<string, unknown> = {}) => ({ messageId: id, content: `hi ${id}`, trustScope: 'owner', ...extra });
const ID1 = '800000000000000001';
const ID2 = '800000000000000002';

function setup() {
  let t = 1_000_000;
  const sql = memSql();
  const hub = new Hub(sql, () => t);
  return { hub, sql, tick: (ms: number) => (t += ms) };
}

test('hub: inbox dedupe; claim leases; reply goes to outbox once; content dropped after reply', () => {
  const { hub } = setup();
  assert.deepEqual(hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] }), { accepted: [ID1, ID2], duplicates: [], rejected: [] });
  assert.deepEqual(hub.daemonInbox({ messages: [msg(ID1)] }).duplicates, [ID1]);
  const claimed = hub.museClaim({ max: 5 }).messages as any[];
  assert.deepEqual(claimed.map((m) => m.messageId), [ID1, ID2]);
  assert.equal(claimed[0].claim.attempt, 1);
  assert.equal((hub.museClaim({}).messages as any[]).length, 0, 'leased messages are not handed out twice');
  let out = hub.daemonOutbox(20).items;
  assert.deepEqual(
    out.map((i) => ({ type: i.type, source_message_id: i.source_message_id, stage: i.stage })),
    [
      { type: 'progress', source_message_id: ID1, stage: 'claimed' },
      { type: 'progress', source_message_id: ID2, stage: 'claimed' },
    ],
    'claim auto-writes one claimed progress item per message',
  );
  hub.museReply({ source_message_id: ID1, content: '回覆' });
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'again' }), (e: HubError) => e.status === 409);
  out = hub.daemonOutbox(20).items;
  assert.deepEqual(out.map((i) => [i.type, i.source_message_id, i.content]), [
    ['progress', ID2, undefined],
    ['reply', ID1, '回覆'],
  ]);
  const reply = out.find((i) => i.type === 'reply')!;
  assert.equal(reply.content, '回覆');
  assert.equal('tool_calls' in reply, false, 'plain replies do not gain an empty tool_calls field');
  assert.equal('stage' in reply, false);
  hub.daemonAck({ ids: out.map((i) => i.id) });
  assert.equal(hub.daemonOutbox(20).items.length, 0);
});

test('hub: expired lease returns to pending; after 5 attempts the message expires', () => {
  const { hub, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1)] });
  for (let i = 1; i <= 5; i++) {
    const got = hub.museClaim({ lease_seconds: 15 }).messages as any[];
    assert.equal(got.length, 1, `attempt ${i}`);
    assert.equal(got[0].claim.attempt, i);
    tick(16_000);
  }
  assert.equal((hub.museClaim({}).messages as any[]).length, 0);
  assert.equal(hub.health().inbox_pending, 0);
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'expired').length, 1, 'expiry emits one expired outbox item');
  assert.equal((hub.museClaim({}).messages as any[]).length, 0);
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'expired').length, 1, 'expired item is emitted only once');
});

test('hub: typing is deduped while pending; ack without reply; unknown ids 404; health reports muse last seen', () => {
  const { hub } = setup();
  hub.daemonInbox({ messages: [msg(ID1)] });
  assert.equal(hub.health().muse_last_seen_at, null);
  hub.museTyping({ source_message_id: ID1 });
  hub.museTyping({ source_message_id: ID1 });
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'typing').length, 1);
  hub.museAck({ source_message_id: ID1 });
  const out = hub.daemonOutbox(20).items;
  assert.deepEqual(out.map((i) => i.type), ['typing', 'ack']);
  assert.equal(out[1].source_message_id, ID1);
  assert.equal('content' in out[1], false);
  assert.throws(() => hub.museReply({ source_message_id: '899999999999999999', content: 'x' }), (e: HubError) => e.status === 404);
  assert.ok(hub.health().muse_last_seen_at);
});

test('hub: validation and retention', () => {
  const { hub, tick } = setup();
  assert.throws(() => hub.daemonInbox({ messages: [] }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.daemonInbox({ messages: [{ messageId: 'abc' }] }), (e: HubError) => e.status === 400);
  assert.deepEqual(hub.daemonInbox({ messages: [msg(ID1, { content: 'x'.repeat(35_000) })] }), { accepted: [], duplicates: [], rejected: [ID1] });
  hub.daemonInbox({ messages: [msg(ID1)] });
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'x'.repeat(20_001) }), (e: HubError) => e.status === 413);
  tick(25 * 3_600_000);
  hub.daemonInbox({ messages: [msg(ID2)] }); // triggers cleanup
  assert.equal(hub.health().inbox_pending, 1, 'messages older than 24h are purged');
});

test('hub (review 2.3): reply after ack → 409; reply after expiry → 410; typing on handled/expired is ignored; expired payload cleared', () => {
  const { hub, sql, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] });
  hub.museClaim({ lease_seconds: 15 });
  hub.museAck({ source_message_id: ID1 });
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'late' }), (e: HubError) => e.status === 409);
  hub.museTyping({ source_message_id: ID1 });
  let out = hub.daemonOutbox(20).items;
  assert.equal(out.filter((i) => i.type === 'typing').length, 0, 'no ghost typing for handled messages');
  assert.equal(out.filter((i) => i.type === 'ack' && i.source_message_id === ID1).length, 1);
  assert.equal(out.filter((i) => i.type === 'progress' && i.source_message_id === ID1).length, 0, 'ack cleared pending progress');
  for (let i = 0; i < 4; i++) {
    tick(16_000);
    hub.museClaim({ lease_seconds: 15 });
  }
  tick(16_000);
  hub.museClaim({ lease_seconds: 15 });
  assert.throws(() => hub.museReply({ source_message_id: ID2, content: 'late' }), (e: HubError) => e.status === 410);
  hub.museTyping({ source_message_id: ID2 });
  out = hub.daemonOutbox(50).items;
  assert.equal(out.filter((i) => i.type === 'typing').length, 0, 'no ghost typing for expired messages');
  assert.equal(out.filter((i) => i.type === 'expired' && i.source_message_id === ID2).length, 1);
  assert.equal(out.filter((i) => i.type === 'progress' && i.source_message_id === ID2).length, 1, 'progress always replaced, never accumulated');
  const row = sql.exec(`SELECT status, payload FROM inbox WHERE source_message_id = ?`, ID2).toArray()[0];
  assert.deepEqual({ ...row }, { status: 'expired', payload: '{}' }, 'expired message content is dropped immediately');
});

test('hub (review 5.3): lease expiry race — claim #2 vs late reply #1 accepts only first reply and returns 409 to second', () => {
  const { hub, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1)] });
  assert.equal((hub.museClaim({ lease_seconds: 15 }).messages as any[]).length, 1);
  tick(16_000);
  const second = hub.museClaim({ lease_seconds: 15 }).messages as any[];
  assert.equal(second.length, 1);
  assert.equal(second[0].claim.attempt, 2);
  // Attempt #1 replies late while attempt #2 holds the lease: accepted once, then attempt #2 gets 409.
  assert.deepEqual(hub.museReply({ source_message_id: ID1, content: 'from attempt 1' }), { ok: true });
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'from attempt 2' }), (e: HubError) => e.status === 409);
  const out = hub.daemonOutbox(20).items;
  assert.equal(out.length, 1);
  assert.equal(out[0].content, 'from attempt 1');
});

test('hub (review 2.2): oversized items are rejected individually; the rest of the batch is accepted', () => {
  const { hub } = setup();
  const r = hub.daemonInbox({ messages: [msg(ID1), msg(ID2, { content: 'x'.repeat(40_000) })] });
  assert.deepEqual(r, { accepted: [ID1], duplicates: [], rejected: [ID2] });
});

test('hub (review 3.1): retention is enforced on every entry point, even with no new inbox traffic', () => {
  const { hub, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1)] });
  tick(25 * 3_600_000);
  assert.equal((hub.museClaim({}).messages as any[]).length, 0, 'stale messages are never handed to Muse');
  assert.equal(hub.health().inbox_pending, 0);
});

// ---------------------------------------------------------------- v0.3.0 relay protocol

test('hub v0.3.0: claim keeps one latest claimed progress per source, replacing it on re-claim', () => {
  const { hub, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] });
  assert.deepEqual((hub.museClaim({ max: 1, lease_seconds: 15 }).messages as any[]).map((m) => m.messageId), [ID1]);
  let items = hub.daemonOutbox(20).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].type, 'progress');
  assert.equal(items[0].stage, 'claimed');
  assert.equal(items[0].source_message_id, ID1);
  assert.equal('content' in items[0], false);
  assert.equal('label' in items[0], false);
  hub.museClaim({ max: 1, lease_seconds: 15 });
  items = hub.daemonOutbox(20).items;
  assert.equal(items.filter((i) => i.type === 'progress' && i.source_message_id === ID1).length, 1);
  assert.equal(items.filter((i) => i.type === 'progress' && i.source_message_id === ID2).length, 1);
  const oldId = items.find((i) => i.type === 'progress' && i.source_message_id === ID1)!.id;
  tick(16_000);
  hub.museClaim({ max: 1, lease_seconds: 15 }); // ID1 lease expired → re-claimed
  items = hub.daemonOutbox(20).items;
  const id1Progress = items.filter((i) => i.type === 'progress' && i.source_message_id === ID1);
  assert.equal(id1Progress.length, 1, 'old unpulled progress row replaced');
  assert.notEqual(id1Progress[0].id, oldId);
  assert.equal(id1Progress[0].stage, 'claimed');
});

test('hub v0.3.0: museProgress validates stage/label, replaces unpulled progress, and skips done/expired', () => {
  const { hub, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] });
  hub.museClaim({ max: 5, lease_seconds: 15 });
  assert.throws(() => hub.museProgress({ source_message_id: '899999999999999999', stage: 'thinking' }), (e: HubError) => e.status === 404);
  for (const stage of ['claimed', 'bogus', undefined, 123, '']) {
    assert.throws(() => hub.museProgress({ source_message_id: ID1, stage }), (e: HubError) => e.status === 400, `stage ${String(stage)}`);
  }
  assert.throws(() => hub.museProgress({ source_message_id: ID1, stage: 'thinking', label: 42 }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museProgress({ source_message_id: ID1, stage: 'thinking', label: 'x'.repeat(61) }), (e: HubError) => e.status === 400);

  assert.deepEqual(hub.museProgress({ source_message_id: ID1, stage: 'thinking', label: '  查資料\u0007中  ' }), { ok: true });
  let items = hub.daemonOutbox(20).items;
  let p1 = items.filter((i) => i.type === 'progress' && i.source_message_id === ID1);
  assert.equal(p1.length, 1);
  assert.equal(p1[0].stage, 'thinking');
  assert.equal(p1[0].label, '查資料中', 'label is trimmed and control characters stripped');

  assert.deepEqual(hub.museProgress({ source_message_id: ID1, stage: 'searching', label: '字'.repeat(60) }), { ok: true });
  items = hub.daemonOutbox(20).items;
  p1 = items.filter((i) => i.type === 'progress' && i.source_message_id === ID1);
  assert.equal(p1.length, 1);
  assert.equal(p1[0].stage, 'searching');
  assert.equal(p1[0].label, '字'.repeat(60), 'label of exactly 60 chars is accepted');

  assert.deepEqual(hub.museProgress({ source_message_id: ID1, stage: 'drafting' }), { ok: true });
  items = hub.daemonOutbox(20).items;
  p1 = items.filter((i) => i.type === 'progress' && i.source_message_id === ID1);
  assert.equal(p1.length, 1, 'only the latest unpulled progress item exists');
  assert.equal(p1[0].stage, 'drafting');
  assert.equal('label' in p1[0], false);
  assert.equal(items.filter((i) => i.type === 'progress' && i.source_message_id === ID2).length, 1, 'other sources untouched');

  hub.museReply({ source_message_id: ID1, content: 'done' });
  const doneCount = hub.daemonOutbox(20).items.length;
  assert.deepEqual(hub.museProgress({ source_message_id: ID1, stage: 'thinking', label: 'ignored' }), { ok: true });
  items = hub.daemonOutbox(20).items;
  assert.equal(items.length, doneCount, 'done message is silently ignored');
  assert.equal(items.filter((i) => i.type === 'progress' && i.source_message_id === ID1).length, 0);

  for (let i = 0; i < 4; i++) {
    tick(16_000);
    hub.museClaim({ lease_seconds: 15 });
  }
  tick(16_000);
  hub.museClaim({ lease_seconds: 15 }); // ID2 reaches max attempts and expires
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'expired' && i.source_message_id === ID2).length, 1);
  const before = JSON.stringify(hub.daemonOutbox(50).items);
  assert.deepEqual(hub.museProgress({ source_message_id: ID2, stage: 'thinking', label: 'ignored' }), { ok: true });
  assert.equal(JSON.stringify(hub.daemonOutbox(50).items), before, 'expired message is silently ignored');
  assert.equal(hub.health().muse_last_seen_at !== null, true);
});

const ADM1 = 'adm_11111111-1111-4111-8111-111111111111';
const ADM2 = 'adm_22222222-2222-4222-8222-222222222222';

test('hub v0.3.0: memory_admin uses its own queue — chat inbox refuses it, old /muse/claim never sees it, admin claim/result round-trip', () => {
  const { hub, sql } = setup();
  // The chat inbox refuses memory_admin payloads outright (SPEC v3.2 §3.3).
  assert.throws(() => hub.daemonInbox({ messages: [msg(ID1, { kind: 'memory_admin', action: 'list' })] }), (e: HubError) => e.status === 400);
  assert.equal(sql.exec(`SELECT COUNT(*) AS n FROM inbox`).toArray()[0].n, 0);

  // Request ids are their own id space: snowflakes are rejected, adm_ ids accepted; duplicates are idempotent.
  assert.throws(() => hub.daemonAdmin({ request_id: ID1, action: 'list' }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.daemonAdmin({ request_id: ADM1, action: 'drop_table' }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.daemonAdmin({ request_id: ADM1, action: 'forget' }), (e: HubError) => e.status === 400, 'forget needs target');
  assert.throws(() => hub.daemonAdmin({ request_id: ADM1, action: 'list', target: 'x' }), (e: HubError) => e.status === 400);
  assert.deepEqual(hub.daemonAdmin({ request_id: ADM1, action: 'list', policy: { write_policy: 'owner_dm_only' } }), { ok: true, request_id: ADM1, duplicate: false });
  assert.deepEqual(hub.daemonAdmin({ request_id: ADM1, action: 'list' }), { ok: true, request_id: ADM1, duplicate: true });
  hub.daemonAdmin({ request_id: ADM2, action: 'forget', target: '舊暱稱' });
  hub.daemonInbox({ messages: [msg(ID2)] });

  // An old watcher only ever sees chat.
  const chat = hub.museClaim({ max: 10 }).messages as any[];
  assert.deepEqual(chat.map((m) => m.messageId), [ID2]);
  assert.equal(hub.health().admin_pending, 2);

  const tasks = hub.museAdminClaim({ max: 10 }).tasks as any[];
  assert.deepEqual(tasks.map((t) => t.request_id), [ADM1, ADM2]);
  assert.equal(tasks[0].kind, 'memory_admin');
  assert.deepEqual(tasks[0].policy, { write_policy: 'owner_dm_only' });
  assert.equal(tasks[1].target, '舊暱稱');
  assert.equal((hub.museAdminClaim({}).tasks as any[]).length, 0, 'leased tasks are not handed out twice');

  // Result validation
  assert.throws(() => hub.museAdminResult({ request_id: ID2, ok: true }), (e: HubError) => e.status === 400, 'chat ids are not admin ids');
  assert.throws(() => hub.museAdminResult({ request_id: 'adm_99999999-9999-4999-8999-999999999999', ok: true }), (e: HubError) => e.status === 404);
  assert.throws(() => hub.museAdminResult({ request_id: ADM1, ok: 'yes' }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museAdminResult({ request_id: ADM1, ok: true, detail: 42 }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museAdminResult({ request_id: ADM1, ok: true, detail: 'x'.repeat(4001) }), (e: HubError) => e.status === 400);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(() => hub.museAdminResult({ request_id: ADM1, ok: true, data: circular }), (e: HubError) => e.status === 400);
  // A chat reply can never be produced for an admin id.
  assert.throws(() => hub.museReply({ source_message_id: ADM1, content: '不該送出' }), (e: HubError) => e.status === 400);

  const data = { entries: [{ id: 'm1', scope: 'guild_safe' }], total: 1 };
  assert.deepEqual(hub.museAdminResult({ request_id: ADM1, ok: true, detail: '已列出 1 筆', data }), { ok: true });
  assert.deepEqual(hub.museAdminResult({ request_id: ADM2, ok: false, summary: '找不到' }), { ok: true });
  const admins = hub.daemonOutbox(20).items.filter((i) => i.type === 'admin_result');
  assert.deepEqual(admins.map((a) => [a.source_message_id, a.ok, a.detail]), [[ADM1, true, '已列出 1 筆'], [ADM2, false, '找不到']]);
  assert.deepEqual(admins[0].data, data);
  assert.equal('content' in admins[0], false);
  const row = sql.exec(`SELECT status, target, policy FROM admin_queue WHERE request_id = ?`, ADM2).toArray()[0];
  assert.deepEqual({ ...row }, { status: 'done', target: null, policy: null }, 'target/policy dropped once handled');
  assert.throws(() => hub.museAdminResult({ request_id: ADM1, ok: false }), (e: HubError) => e.status === 409);
});

test('hub v0.3.0: unclaimed memory_admin (old watcher) expires after 10 min with a not_supported admin_result; exhausted leases time out', () => {
  const { hub, tick } = setup();
  hub.daemonAdmin({ request_id: ADM1, action: 'list' });
  tick(9 * 60_000);
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'admin_result').length, 0);
  tick(2 * 60_000);
  const [r] = hub.daemonOutbox(20).items.filter((i) => i.type === 'admin_result');
  assert.equal(r.source_message_id, ADM1);
  assert.equal(r.ok, false);
  assert.match(String(r.detail), /尚未支援雲端記憶治理/);
  assert.deepEqual(r.data, { code: 'not_supported' });
  assert.throws(() => hub.museAdminResult({ request_id: ADM1, ok: true }), (e: HubError) => e.status === 410);

  hub.daemonAdmin({ request_id: ADM2, action: 'sync_policy' });
  for (let i = 0; i < 3; i++) {
    assert.equal((hub.museAdminClaim({}).tasks as any[]).length, 1);
    tick(121_000);
  }
  hub.cleanup();
  const timeout = hub.daemonOutbox(20).items.find((i) => i.type === 'admin_result' && i.source_message_id === ADM2)!;
  assert.equal(timeout.ok, false);
  assert.deepEqual(timeout.data, { code: 'timeout' });
  assert.throws(() => hub.museAdminResult({ request_id: ADM2, ok: true }), (e: HubError) => e.status === 410);
});

test('hub v0.3.0: health advertises protocol_version 3 and features for daemon capability detection', () => {
  const { hub } = setup();
  const h = hub.health();
  assert.equal(h.protocol_version, 3);
  assert.deepEqual(h.features, ['progress', 'memory_admin', 'tool_calls', 'memory_proposals', 'image_proxy', 'friend_fallback', 'friend_collab', 'file_delivery', 'file_guests', 'file_receive', 'file_collab', 'storage']);
});

test('hub v0.3.0: reply memory_proposals validated (≤3, ≤500 chars, scope_hint enum) and round-trip on the reply item', () => {
  const { hub } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] });
  hub.museClaim({ max: 5 });
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'x', memory_proposals: 'no' }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'x', memory_proposals: [{ content: 'a' }, { content: 'b' }, { content: 'c' }, { content: 'd' }] }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'x', memory_proposals: [{ content: '字'.repeat(501) }] }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'x', memory_proposals: [{ content: 'a', scope_hint: 'public' }] }), (e: HubError) => e.status === 400);
  assert.deepEqual(hub.museReply({ source_message_id: ID1, content: '好喔', memory_proposals: [{ content: ' 喜歡綠茶 ', scope_hint: 'guild_safe' }] }), { ok: true });
  assert.deepEqual(hub.museReply({ source_message_id: ID2, memory_proposals: [{ content: '只有提議' }] }), { ok: true });
  const replies = hub.daemonOutbox(20).items.filter((i) => i.type === 'reply');
  assert.deepEqual(replies[0].memory_proposals, [{ content: '喜歡綠茶', scope_hint: 'guild_safe' }]);
  assert.deepEqual(replies[1].memory_proposals, [{ content: '只有提議' }]);
  assert.equal(replies[1].content, '');
});

test('hub v0.3.0: ack outbox item; duplicate ack deduped; reply then ack adds no ack', () => {
  const { hub, sql } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] });
  hub.museClaim({ max: 5 });

  assert.deepEqual(hub.museAck({ source_message_id: ID1 }), { ok: true });
  let out = hub.daemonOutbox(20).items;
  const id1Items = out.filter((i) => i.source_message_id === ID1);
  assert.equal(id1Items.length, 1);
  assert.equal(id1Items[0].type, 'ack');
  assert.equal('content' in id1Items[0], false);
  assert.equal('stage' in id1Items[0], false);
  assert.equal(out.filter((i) => i.type === 'progress' && i.source_message_id === ID1).length, 0, 'ack cleared pending progress');

  assert.deepEqual(hub.museAck({ source_message_id: ID1 }), { ok: true });
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'ack' && i.source_message_id === ID1).length, 1, 'duplicate ack adds no ack item');
  const ackRow = sql.exec(`SELECT status, payload FROM inbox WHERE source_message_id = ?`, ID1).toArray()[0];
  assert.deepEqual({ ...ackRow }, { status: 'done', payload: '{}' });

  assert.deepEqual(hub.museReply({ source_message_id: ID2, content: '最終回覆' }), { ok: true });
  assert.deepEqual(hub.museAck({ source_message_id: ID2 }), { ok: true });
  out = hub.daemonOutbox(20).items;
  const id2Items = out.filter((i) => i.source_message_id === ID2);
  assert.deepEqual(id2Items.map((i) => i.type), ['reply'], 'ack after reply must not emit an ack (would delete the final message)');
  assert.equal(id2Items[0].content, '最終回覆');
  assert.throws(() => hub.museReply({ source_message_id: ID2, content: 'late' }), (e: HubError) => e.status === 409);
});

test('hub v0.3.0: expiry emits one expired item; existing expired item deduped; already-expired rows never re-emit', () => {
  const { hub, sql, tick } = setup();
  hub.daemonInbox({ messages: [msg(ID1)] });
  hub.museClaim({ lease_seconds: 15 }); // attempt 1
  for (let i = 0; i < 4; i++) {
    tick(16_000);
    hub.museClaim({ lease_seconds: 15 }); // attempts 2..5
  }
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'expired').length, 0);
  // Seed an existing expired item for this source to exercise dedupe on the expiring claim.
  sql.exec(`INSERT INTO outbox (type, source_message_id, created_at) VALUES ('expired', ?, ?)`, ID1, 1_000_000);
  tick(16_000);
  assert.equal((hub.museClaim({ lease_seconds: 15 }).messages as any[]).length, 0);
  let expired = hub.daemonOutbox(20).items.filter((i) => i.type === 'expired');
  assert.equal(expired.length, 1, 'existing expired item prevents duplicate emission');
  assert.equal(expired[0].source_message_id, ID1);
  assert.equal('content' in expired[0], false);
  assert.equal(sql.exec(`SELECT status FROM inbox WHERE source_message_id = ?`, ID1).toArray()[0].status, 'expired');
  hub.museClaim({});
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'expired').length, 1, 'already-expired message never re-emits');
  // An inbox row that is already expired but has no outbox item must not be retroactively emitted.
  sql.exec(`INSERT INTO inbox (source_message_id, payload, status, attempts, created_at) VALUES (?, '{}', 'expired', 5, ?)`, ID2, 1_000_000);
  hub.museClaim({});
  assert.equal(hub.daemonOutbox(20).items.filter((i) => i.type === 'expired' && i.source_message_id === ID2).length, 0);

  // Natural expiry path emits an expired item even when none pre-existed.
  const fresh = setup();
  fresh.hub.daemonInbox({ messages: [msg(ID1)] });
  fresh.hub.museClaim({ lease_seconds: 15 });
  for (let i = 0; i < 4; i++) {
    fresh.tick(16_000);
    fresh.hub.museClaim({ lease_seconds: 15 });
  }
  fresh.tick(16_000);
  fresh.hub.museClaim({ lease_seconds: 15 });
  expired = fresh.hub.daemonOutbox(50).items.filter((i) => i.type === 'expired');
  assert.equal(expired.length, 1);
  assert.equal(expired[0].source_message_id, ID1);
});

test('hub v0.3.0: retention cleanup drops new outbox item types after 24h', () => {
  const { hub, tick } = setup();
  hub.daemonAdmin({ request_id: ADM1, action: 'list' });
  hub.museAdminClaim({});
  hub.museAdminResult({ request_id: ADM1, ok: true });
  assert.ok(hub.health().outbox >= 1);
  tick(25 * 3_600_000);
  assert.equal(hub.health().outbox, 0);
});

test('hub v0.3.0: reply tool_calls round-trip with content; empty/missing content allowed only with non-empty tool_calls', () => {
  const { hub } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2), msg('800000000000000003')] });
  hub.museClaim({ max: 5 });
  const calls = [
    { name: 'music.play', args: { query: '周杰倫 晴天' } },
    { name: 'music.volume', args: { volume: 60 } },
  ];
  assert.deepEqual(hub.museReply({ source_message_id: ID1, content: '幫你點歌囉', tool_calls: calls }), { ok: true });
  let out = hub.daemonOutbox(20).items;
  const first = out.find((i) => i.type === 'reply' && i.source_message_id === ID1)!;
  assert.equal(first.content, '幫你點歌囉');
  assert.deepEqual(first.tool_calls, calls);
  assert.equal('stage' in first, false);

  assert.deepEqual(hub.museReply({ source_message_id: ID2, content: '', tool_calls: [{ name: 'music.pause', args: {} }] }), { ok: true });
  assert.deepEqual(hub.museReply({ source_message_id: '800000000000000003', tool_calls: [{ name: 'music.stop', args: {} }] }), { ok: true });
  out = hub.daemonOutbox(20).items;
  const emptyContent = out.find((i) => i.type === 'reply' && i.source_message_id === ID2)!;
  assert.equal(emptyContent.content, '');
  assert.deepEqual(emptyContent.tool_calls, [{ name: 'music.pause', args: {} }]);
  const omittedContent = out.find((i) => i.type === 'reply' && i.source_message_id === '800000000000000003')!;
  assert.equal(omittedContent.content, '');
  assert.deepEqual(omittedContent.tool_calls, [{ name: 'music.stop', args: {} }]);
});

test('hub v0.3.0: reply tool_calls validation rejects malformed input with 400 and keeps old reply rules', () => {
  const { hub, sql } = setup();
  hub.daemonInbox({ messages: [msg(ID1), msg(ID2)] });
  assert.throws(() => hub.museReply({ source_message_id: ID1 }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: '   ' }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: '', tool_calls: [] }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, tool_calls: [] }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 123, tool_calls: [{ name: 'music.stop', args: {} }] }), (e: HubError) => e.status === 400);
  assert.throws(() => hub.museReply({ source_message_id: ID1, content: 'x'.repeat(20_001), tool_calls: [{ name: 'music.stop', args: {} }] }), (e: HubError) => e.status === 413);

  const badToolCalls: unknown[] = [
    'not-an-array',
    null,
    {},
    [{ name: 'music.play' }],
    [{ name: 'music.play', args: [] }],
    [{ name: 'music.play', args: null }],
    [{ name: 'music.play', args: 'x' }],
    [{ name: 'exec', args: {} }],
    [{ name: 'music.play; rm -rf /', args: {} }],
    [{ name: 'music.play', args: {} }, 'bad-item'],
    Array.from({ length: 11 }, () => ({ name: 'music.pause', args: {} })),
  ];
  for (const tool_calls of badToolCalls) {
    assert.throws(
      () => hub.museReply({ source_message_id: ID1, content: 'hi', tool_calls }),
      (e: HubError) => e.status === 400,
      `malformed tool_calls should be 400: ${String(JSON.stringify(tool_calls))}`,
    );
  }
  assert.throws(
    () => hub.museReply({ source_message_id: ID1, content: 'hi', tool_calls: [{ name: 'music.play', args: { query: 1n } }] }),
    (e: HubError) => e.status === 400,
  );
  assert.throws(
    () => hub.museReply({ source_message_id: ID1, content: 'hi', tool_calls: [new Date()] }),
    (e: HubError) => e.status === 400,
  );
  assert.equal(sql.exec(`SELECT 1 FROM outbox WHERE type = 'reply'`).toArray().length, 0, 'rejected replies write nothing');
  assert.equal(sql.exec(`SELECT status FROM inbox WHERE source_message_id = ?`, ID1).toArray()[0].status, 'pending');

  const ten = Array.from({ length: 10 }, (_, i) => ({ name: 'music.volume', args: { volume: i } }));
  assert.deepEqual(hub.museReply({ source_message_id: ID1, content: '十個工具', tool_calls: ten }), { ok: true });
  const out = hub.daemonOutbox(20).items;
  const reply = out.find((i) => i.type === 'reply')!;
  assert.equal(reply.content, '十個工具');
  assert.deepEqual(reply.tool_calls, ten);
  assert.equal(out.filter((i) => i.type === 'reply').length, 1);
  assert.equal(sql.exec(`SELECT status FROM inbox WHERE source_message_id = ?`, ID1).toArray()[0].status, 'done');

  assert.deepEqual(hub.museReply({ source_message_id: ID2, content: '', tool_calls: [{ name: 'music.stop', args: {} }] }), { ok: true });
});

test('hub v0.3.0: old outbox schema without tool_calls column is migrated safely', () => {
  const sql = memSql(`CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    content TEXT,
    created_at INTEGER NOT NULL
  )`);
  const hub = new Hub(sql, () => 1_000_000);
  hub.daemonInbox({ messages: [msg(ID1)] });
  hub.museClaim({});
  assert.deepEqual(hub.museReply({ source_message_id: ID1, content: 'hi', tool_calls: [{ name: 'music.pause', args: {} }] }), { ok: true });
  const item = hub.daemonOutbox(20).items.find((i) => i.type === 'reply')!;
  assert.equal(item.content, 'hi');
  assert.deepEqual(item.tool_calls, [{ name: 'music.pause', args: {} }]);
});
