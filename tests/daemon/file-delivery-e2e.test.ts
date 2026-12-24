// The whole way: real daemon ↔ real relay router ↔ real hub. Only Discord is faked, and Muse is played over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DM_CHANNEL, friendHarness, RELAY_TEST_URL } from './friend-harness.ts';
import { BOT_ID, message, OWNER_ID } from './helpers.ts';

const ID = '774000000000000001';
const DONE_TEXT = '📬 檔案已私訊給你。';
type Harness = Awaited<ReturnType<typeof friendHarness>>;
type Opts = NonNullable<Parameters<typeof friendHarness>[1]>;

const start = async (fallback: Record<string, unknown> = {}, opts: Opts = {}) => {
  const s = await friendHarness(fallback, {
    placeholder: true, ...opts,
    config: { relay: { url: RELAY_TEST_URL, poll_interval_ms: 1000, fallback, files: { enabled: true } }, ...opts.config },
  });
  await s.until(() => s.daemon.status().relay.files.supported !== null, 'Worker features known');
  return s;
};
const post = async (send: Harness['muse'], path: string, body: unknown) => {
  const r = await send('POST', path, JSON.stringify(body));
  return { status: r.status, body: (await r.json()) as any };
};
const claim = async (s: Harness) => (await post(s.muse, '/muse/claim', { max: 1, lease_seconds: 300 })).body.messages as any[];
const making = (s: Harness, id = ID) => post(s.muse, '/muse/progress', { source_message_id: id, stage: 'making_file', label: '排版' });
const upload = async (s: Harness, name: string, data: Uint8Array, id = ID) => {
  const r = await s.muse('POST', `/muse/files?id=${id}&name=${encodeURIComponent(name)}`, data);
  const body = (await r.json()) as any;
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.size, data.length);
  return body.file_id as string;
};
const reply = async (s: Harness, body: Record<string, unknown>) => {
  const r = await post(s.muse, '/muse/reply', { source_message_id: ID, ...body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  s.kick();
};
const row = (s: Harness) => s.daemon.auditList({}).file_deliveries[0];
const settled = (s: Harness, status: string) => s.until(() => row(s)?.status === status && !s.daemon.status().busy, `delivery ${status}`);
/** The file messages Discord received. */
const dms = async (s: Harness) => Promise.all(s.calls.filter((c) => c.init.body instanceof FormData).map(async (c) => {
  const form = c.init.body as FormData;
  const files: Array<{ name: string; data: Buffer }> = [];
  for (let n = 0; form.has(`files[${n}]`); n++) {
    const f = form.get(`files[${n}]`) as File;
    files.push({ name: f.name, data: Buffer.from(await f.arrayBuffer()) });
  }
  return { channel: /channels\/(\d+)\//.exec(c.url)![1], content: JSON.parse(String(form.get('payload_json'))).content, files };
}));
const left = (s: Harness) => s.hub.daemonFilesDone({ source_message_id: ID }).deleted;

test('files e2e: a server request with a Chinese and emoji name reaches the Owner’s DM byte for byte', async () => {
  await using s = await start();
  await s.send(message({ id: ID, content: `<@${BOT_ID}> 做一份行程表 PDF` }));
  const [got] = await claim(s);
  assert.deepEqual(got.fileDelivery, { max_files: 5, max_total_bytes: 20_971_520, extensions: null, work_minutes: 30 });
  assert.equal((await making(s)).status, 200);
  s.kick();
  await s.until(() => s.said().some((c) => /^📄 Muse（Muse）正在製作檔案…（\d+ 秒）\n🔎 排版$/.test(c)), 'making_file shown');

  const name = '行程表 🗾👨‍👩‍👧 #1&2%.pdf';
  const data = randomBytes(2_500_000);
  await reply(s, { content: '共 5 天', files: [await upload(s, name, data)] });
  await settled(s, 'sent');
  const sent = await dms(s);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.channel, DM_CHANNEL);
  assert.equal(sent[0]!.content, '共 5 天');
  assert.deepEqual(sent[0]!.files.map((f) => f.name), [name]);
  assert.ok(sent[0]!.files[0]!.data.equals(data));
  assert.deepEqual(s.calls.filter((c) => c.url.endsWith('/users/@me/channels')).map((c) => c.body), [{ recipient_id: OWNER_ID }]);
  assert.equal(s.said().at(-1), DONE_TEXT);
  assert.ok(!s.said().some((c) => c.includes('行程表 🗾') || c.includes('共 5 天')), 'the server sees neither name nor description');
  assert.equal(left(s), 0, 'the relay has deleted the file');
  assert.deepEqual(s.hub.daemonOutbox(20).items, []);
});

test('files e2e: two files arrive in Muse’s order, filling both limits exactly', async () => {
  await using s = await start();
  await s.send(message({ id: ID }));
  await claim(s);
  const a = randomBytes(20_000_000), b = randomBytes(971_520);
  const idA = await upload(s, 'a.bin', a);
  const idB = await upload(s, 'b.bin', b);
  const content = '🗾'.repeat(900); // 1800 characters as both sides count them
  await reply(s, { content, files: [idB, idA] });
  await settled(s, 'sent');
  const [sent] = await dms(s);
  assert.equal(sent!.content, content);
  assert.deepEqual(sent!.files.map((f) => f.name), ['b.bin', 'a.bin']);
  assert.ok(sent!.files[0]!.data.equals(b) && sent!.files[1]!.data.equals(a));
  assert.equal(row(s)!.total_bytes, 20_971_520);
});

test('files e2e: files without text are delivered; "files": [] is an ordinary text reply', async () => {
  {
    await using s = await start();
    await s.send(message({ id: ID }));
    await claim(s);
    await reply(s, { files: [await upload(s, 'a.txt', randomBytes(3))] });
    await settled(s, 'sent');
    assert.equal((await dms(s))[0]!.content, '');
  }
  await using s = await start();
  await s.send(message({ id: ID }));
  await claim(s);
  await upload(s, 'a.txt', randomBytes(3));
  await reply(s, { content: '這份做不出來', files: [] });
  await s.until(() => s.said().includes('這份做不出來'), 'text reply');
  assert.equal(row(s), undefined);
  assert.deepEqual(await dms(s), []);
});

test('files e2e: MuseCord closed before the reply, started 23 hours later, still delivers once', async () => {
  const first = await start();
  await first.send(message({ id: ID }));
  await claim(first);
  await making(first);
  await first.until(() => !!first.store.getPlaceholder(ID), 'progress message');
  const progressId = first.store.getPlaceholder(ID)!;
  await first.daemon.shutdown();
  const data = randomBytes(1_000_001);
  await reply(first, { content: '好了', files: [await upload(first, '報告.docx', data)] });
  first.tick(23 * 3_600_000);

  await using s = await start({}, { from: first });
  await settled(s, 'sent');
  const sent = [...(await dms(first)), ...(await dms(s))];
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.files[0]!.name, '報告.docx');
  assert.ok(sent[0]!.files[0]!.data.equals(data));
  const note = s.calls.find((c) => c.body?.content === DONE_TEXT)!;
  assert.equal(note.init.method, 'PATCH');
  assert.ok(note.url.endsWith(`/${progressId}`), 'the old progress message shows the result');
  assert.equal(left(s), 0);
});

test('files e2e: the friend’s Muse never sees or answers a file job', async () => {
  const ON = { enabled: true, friend_name: '小明' };
  { // Muse starts in time: the friend is never asked.
    await using s = await start(ON);
    await s.send(message({ id: ID }));
    assert.ok(s.inbox[0].fallback, 'the backup was on for this message');
    await claim(s);
    await making(s);
    s.tick(9 * 60_000); // longer than the friend's wait, within the renewed lease
    assert.deepEqual((await post(s.friend, '/friend/claim', {})).body.messages, []);
    assert.equal((await s.friend('POST', `/muse/files?id=${ID}&name=a.txt`, randomBytes(3))).status, 401);
    await reply(s, { files: [await upload(s, 'a.txt', randomBytes(3))] });
    await settled(s, 'sent');
    assert.ok(!s.said().some((c) => c.includes('小明')));
  }
  // Muse starts after the friend has taken the message: the friend's answer comes too late.
  await using s = await start(ON);
  await s.send(message({ id: ID }));
  s.tick(180_000);
  const [taken] = (await post(s.friend, '/friend/claim', {})).body.messages;
  assert.equal(taken.messageId, ID);
  assert.equal('fileDelivery' in taken, false);
  assert.equal((await claim(s)).length, 1);
  assert.equal((await making(s)).status, 200);
  assert.equal((await post(s.friend, '/friend/reply', { source_message_id: ID, content: '我來答' })).status, 409);
  await reply(s, { files: [await upload(s, 'a.txt', randomBytes(3))] });
  await settled(s, 'sent');
  assert.ok(!s.said().some((c) => c.includes('我來答')));
});

test('files e2e: switched off while Muse is making the file: nothing is sent, and the asking message says so', async () => {
  await using s = await start();
  await s.send(message({ id: ID }));
  await claim(s);
  await making(s);
  await s.daemon.setConfig({ config: { relay: { files: { enabled: false } } } });
  await reply(s, { content: '好了', files: [await upload(s, 'a.txt', randomBytes(3))] });
  await settled(s, 'declined');
  assert.deepEqual(await dms(s), []);
  assert.equal(s.said().at(-1), '這份檔案沒有送出。');
  assert.equal(left(s), 0);
});

test('files e2e: not finished within 30 minutes → the usual timeout text, once', async () => {
  await using s = await start();
  await s.send(message({ id: ID }));
  await claim(s);
  await making(s);
  const id = await upload(s, 'a.txt', randomBytes(3));
  s.tick(30 * 60_000 + 1);
  s.kick();
  await s.until(() => s.said().some((c) => c.startsWith('⌛')), 'timeout text');
  assert.equal((await post(s.muse, '/muse/reply', { source_message_id: ID, files: [id] })).status, 410);
  assert.equal(s.said().filter((c) => c.startsWith('⌛')).length, 1);
  assert.equal(row(s), undefined);
});

test('files e2e: an old Worker keeps plain chat identical', async () => {
  const chat = async (files: boolean) => {
    await using s = await friendHarness({}, {
      oldWorker: true, placeholder: false,
      config: { relay: { url: RELAY_TEST_URL, poll_interval_ms: 1000, files: { enabled: files } } },
    });
    if (files) await s.until(() => s.daemon.status().relay.files.supported === false, 'old Worker noticed');
    await s.send(message({ id: ID, timestamp: '2026-12-24T00:00:00.000Z' }));
    await claim(s);
    assert.equal((await s.muse('POST', `/muse/files?id=${ID}&name=a.txt`, randomBytes(3))).status, 404);
    await reply(s, { content: '你好' });
    await s.until(() => s.said().includes('你好'), 'reply');
    return { pushed: JSON.stringify(s.inbox), said: s.said() };
  };
  const on = await chat(true);
  assert.deepEqual(on, await chat(false));
  assert.ok(!on.pushed.includes('fileDelivery'));
});
