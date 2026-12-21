import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { DiscordRest } from '../../sidecar/daemon/src/discord-rest.ts';
import { ReplyService, UnknownSourceError } from '../../sidecar/daemon/src/idempotency.ts';
import { MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import { CHANNEL_ID, FAKE_BOT_TOKEN, GUILD_ID, OWNER_ID, fakeFetch, json, tmpDir, type FetchHandler } from './helpers.ts';

const SRC = '800000000000000001';

function setup(handler: FetchHandler, dir = tmpDir()) {
  const store = new Store(path.join(dir, 'db.sqlite'));
  store.insertInbound({
    source_message_id: SRC,
    channel_id: CHANNEL_ID,
    guild_id: GUILD_ID,
    author_id: OWNER_ID,
    is_dm: false,
    trust_scope: 'owner',
    received_at: new Date().toISOString(),
  });
  const f = fakeFetch(handler);
  const sleeps: number[] = [];
  const logger = new MemoryLogger();
  const rest = new DiscordRest({
    getToken: () => FAKE_BOT_TOKEN,
    logger,
    fetchImpl: f.fn,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const unknowns: unknown[] = [];
  const svc = new ReplyService(store, rest, logger, { onUnknown: (r) => unknowns.push(r) });
  return { store, svc, f, sleeps, unknowns, dir, logger };
}

let idSeq = 900000000000000000n;
const ok: FetchHandler = () => json(200, { id: String(idSeq++) });

test('reply: same source_message_id twice → exactly one Discord POST', async () => {
  const { svc, f } = setup(ok);
  const a = await svc.reply(SRC, 'hello');
  const b = await svc.reply(SRC, 'hello again');
  assert.equal(f.calls.length, 1);
  assert.equal(a.results[0].status, 'sent');
  assert.deepEqual(a.results, b.results);
});

test('reply: concurrent duplicate calls are serialized → one POST', async () => {
  const { svc, f } = setup(async () => {
    await new Promise((r) => setTimeout(r, 20));
    return json(200, { id: '1' });
  });
  await Promise.all([svc.reply(SRC, 'x'), svc.reply(SRC, 'x'), svc.reply(SRC, 'x')]);
  assert.equal(f.calls.length, 1);
});

test('reply: request carries nonce + enforce_nonce + reply reference + no mention parsing', async () => {
  const { svc, f } = setup(ok);
  await svc.reply(SRC, '@everyone hi');
  const body = f.calls[0].body;
  assert.equal(typeof body.nonce, 'string');
  assert.ok(body.nonce.length <= 25);
  assert.equal(body.enforce_nonce, true);
  assert.deepEqual(body.allowed_mentions.parse, []);
  assert.equal(body.message_reference.message_id, SRC);
  assert.match(String((f.calls[0].init.headers as Record<string, string>).Authorization), /^Bot /);
});

test('reply: unknown source_message_id is refused', async () => {
  const { svc, f } = setup(ok);
  await assert.rejects(svc.reply('811111111111111111', 'x'), UnknownSourceError);
  assert.equal(f.calls.length, 0);
});

test('reply: >2000 chars → ordered chunks with independent sub-state', async () => {
  const { svc, f, store } = setup(ok);
  const text = Array.from({ length: 5 }, (_, i) => `P${i} ` + 'y'.repeat(900)).join('\n\n');
  const r = await svc.reply(SRC, text);
  assert.ok(r.results.length >= 3);
  assert.deepEqual(r.results.map((x) => x.chunk_index), r.results.map((_, i) => i));
  assert.ok(r.results.every((x) => x.status === 'sent'));
  assert.equal(f.calls.length, r.results.length);
  assert.match(f.calls[0].body.content, /^P0/);
  assert.ok(f.calls[0].body.message_reference, 'first chunk replies to source');
  assert.equal(f.calls[1].body.message_reference, undefined);
  for (const rec of store.getReplies(SRC)) assert.equal(rec.content, null, 'content cleared once sent');
});

test('reply: 429 waits retry_after and stays in sending, then succeeds', async () => {
  let n = 0;
  const { svc, f, sleeps } = setup(() => (n++ === 0 ? json(429, { retry_after: 1.5, global: false }) : json(200, { id: '42' })));
  const r = await svc.reply(SRC, 'hi');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(sleeps, [1500]);
  assert.equal(r.results[0].status, 'sent');
});

test('reply: timeout → unknown, never auto-resent, later chunks held back', async () => {
  const { svc, f, unknowns, store } = setup(() => {
    throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  });
  const text = 'a'.repeat(1500) + '\n\n' + 'b'.repeat(1500);
  const r = await svc.reply(SRC, text);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(r.results.map((x) => x.status), ['unknown', 'queued']);
  assert.equal(unknowns.length, 1);
  await svc.reply(SRC, text);
  await svc.resumeQueued();
  assert.equal(f.calls.length, 1, 'unknown is never resent automatically, and blocks later chunks');
  assert.equal(store.getReply(SRC, 0)?.error_code, 'timeout');
});

test('reply: 5xx and truncated body → unknown; non-429 4xx → failed', async () => {
  const s1 = setup(() => json(502, {}));
  assert.equal((await s1.svc.reply(SRC, 'x')).results[0].status, 'unknown');
  const s2 = setup(() => new Response('{"id": "12', { status: 200 }));
  assert.equal((await s2.svc.reply(SRC, 'x')).results[0].status, 'unknown');
  const s3 = setup(() => json(403, { code: 50013, message: 'Missing Permissions' }));
  const r3 = await s3.svc.reply(SRC, 'x');
  assert.equal(r3.results[0].status, 'failed');
  assert.equal(s3.store.getReply(SRC, 0)?.error_code, 'discord_50013');
});

test('reply: crash while sending → restart converts sending to unknown, never resends', async () => {
  const dir = tmpDir();
  // Simulate the process dying mid-POST: the fetch never resolves.
  const first = setup(() => new Promise<Response>(() => {}), dir);
  void first.svc.reply(SRC, 'lost in flight');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(first.store.getReply(SRC, 0)?.status, 'sending', 'write-ahead row committed before POST');

  const store2 = new Store(path.join(dir, 'db.sqlite')); // "restart"
  assert.equal(store2.recoverSendingToUnknown(), 1);
  assert.equal(store2.getReply(SRC, 0)?.status, 'unknown');
  const f2 = fakeFetch(ok);
  const svc2 = new ReplyService(store2, new DiscordRest({ getToken: () => FAKE_BOT_TOKEN, logger: new MemoryLogger(), fetchImpl: f2.fn }), new MemoryLogger());
  await svc2.resumeQueued();
  await svc2.reply(SRC, 'lost in flight');
  assert.equal(f2.calls.length, 0);
});

test('reply: manual retry of unknown reuses nonce and continues queued chunks', async () => {
  let fail = true;
  const { svc, f, store } = setup(() => {
    if (fail) throw Object.assign(new Error('x'), { name: 'TypeError' });
    return json(200, { id: String(idSeq++) });
  });
  await svc.reply(SRC, 'a'.repeat(1500) + '\n\n' + 'b'.repeat(1500));
  const nonce = f.calls[0].body.nonce;
  fail = false;
  const rec = await svc.resolve(SRC, 0, 'retry');
  assert.equal(rec.status, 'sent');
  assert.equal(f.calls[1].body.nonce, nonce);
  assert.deepEqual(store.getReplies(SRC).map((r) => r.status), ['sent', 'sent']);
});

test('reply: mark_handled settles unknown and cancels later queued chunks', async () => {
  const { svc, store, f } = setup(() => json(500, {}));
  await svc.reply(SRC, 'a'.repeat(1500) + '\n\n' + 'b'.repeat(1500));
  await svc.resolve(SRC, 0, 'mark_handled');
  const rows = store.getReplies(SRC);
  assert.deepEqual(rows.map((r) => [r.status, r.error_code]), [['failed', 'manually_resolved'], ['failed', 'cancelled']]);
  assert.ok(rows.every((r) => r.content === null));
  await assert.rejects(svc.resolve(SRC, 0, 'retry'), /只有|已清除/);
  assert.equal(f.calls.length, 1);
});

test('reply: resolve refuses sent records', async () => {
  const { svc } = setup(ok);
  await svc.reply(SRC, 'x');
  await assert.rejects(svc.resolve(SRC, 0, 'retry'));
});
