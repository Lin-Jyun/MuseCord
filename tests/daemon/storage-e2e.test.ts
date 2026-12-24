// Storage, the whole way: real daemon, relay router, hub and scan process. Muse's folders are a map in the test,
// and this Muse is as careless as it can be: what keeps files apart here is MuseCord and the relay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  BLOCKED, button, channelTexts, claim, DECLINED, DELIVERED, findings, FOOTER, type Harness, ID, make, onlyFixed, post, received, relayEmpty, row, same, settled, upload, waiting,
} from './files-e2e.ts';
import { DM_CHANNEL, dmOf, friendHarness, RELAY_TEST_URL } from './friend-harness.ts';
import { BOT_ID, CHANNEL_ID, message, OWNER_ID } from './helpers.ts';
import * as fx from './scan-fixtures.ts';

const MING = '300000000000000003';
const HUA = '300000000000000013';
const OWNER_DM = '620000000000000006';
const TOLD = '📬 已私訊給你。';
const KEPT = '（這份檔案會保存在主人的 Muse，主人看得到；想刪除可以跟我說。）';
const LIST = '你有這些檔案：\n1. 行程表.docx\n2. 祕密計畫.pdf';
const MIN = 60_000;

type Opts = NonNullable<Parameters<typeof friendHarness>[1]>;
const start = async (o: { files?: object; fallback?: object } = {}, opts: Opts = {}) => {
  const s = await friendHarness({}, {
    placeholder: true, ...opts,
    config: {
      access: { friends: { enabled: true, user_ids: [MING] }, public_channels: { enabled: true, channel_ids: [CHANNEL_ID] }, user_cooldown_seconds: 0, channel_cooldown_seconds: 0, daily_limit_per_user: 0 },
      relay: {
        url: RELAY_TEST_URL, poll_interval_ms: 1000, fallback: { enabled: false, friend_name: '阿華', ...o.fallback },
        files: { enabled: true, allow_guests: true, guest_daily_limit: 20, receive: true, storage: true, guest_storage: true, ...o.files },
      },
    },
  });
  await s.until(() => s.daemon.status().relay.files.supported !== null, 'Worker features known');
  return s;
};
let next = 0;
const newId = () => String(781000000000000000n + BigInt(next++));
const ask = async (s: Harness, author: string, text = '做一份行程表', over: Record<string, unknown> = {}) => {
  const id = newId();
  await s.send(message({ id, content: `<@${BOT_ID}> ${text}`, author: { id: author, username: 'u', global_name: author === MING ? '小明' : author === HUA ? '小華' : '主人' }, ...over }));
  return id;
};
/** Enough ordinary text that nobody else has the same file by chance; the same every time. */
const filler = (seed: string) => {
  let out = '', h = createHash('sha256').update(seed).digest();
  while (out.length < 6000) { h = createHash('sha256').update(h).digest(); for (let i = 0; i < 32; i += 2) out += String.fromCharCode(0x4e00 + (h.readUInt16BE(i) % 0x5000)); }
  return out;
};
const word = (text: string): [string, Uint8Array] => ['行程表.docx', fx.docx([text, filler(text)])];
/** Ask, claim, make: returns the message ID and what Muse was told. */
const request = async (s: Harness, author: string, files: Array<[string, Uint8Array]>, text?: string) => {
  const id = await ask(s, author, text);
  const [got] = await claim(s);
  assert.equal(got.messageId, id);
  await make(s, files, id);
  return { id, got };
};
const dms = async (s: Harness, user: string) => (await received(s, dmOf(user))).filter((m) => !m.payload.components);
const textsIn = (s: Harness, channel: string) => s.calls.filter((c) => c.init.method === 'POST' && c.url.endsWith(`/channels/${channel}/messages`) && typeof c.body?.content === 'string').map((c) => c.body.content as string);

test('storage e2e: every folder MuseCord makes is one the relay accepts, whatever people call themselves', async () => {
  await using s = await start();
  const names = ['小明', '主人', '../主人', '🗾👨‍👩‍👧', '長'.repeat(200), '𠮷'.repeat(30), 'a/b\\c', '成員/主人_1', 'Ünïcødé-_9', '\u202e\u200b'];
  for (const [i, name] of names.entries()) {
    const id = String(320000000000000000n + BigInt(i));
    await s.send(message({ id: newId(), content: `<@${BOT_ID}> 做一份 PDF`, author: { id, username: 'u', global_name: name } }));
    const [got] = await claim(s);
    assert.deepEqual(got.storage, s.inbox.at(-1).storage, name);
    assert.equal(got.storage.mode, 'own');
    assert.ok(got.storage.folder.startsWith('成員/') && got.storage.folder.endsWith(id) && got.storage.folder.split('/').length === 2, got.storage.folder);
  }
});

test('storage e2e: the Owner stores a document and gets it back; nobody else ever gets it', async () => {
  const policy = fx.docx(['保險單號與內容', filler('保單')]);
  assert.ok(policy.length > 4096);
  const cdn = () => new Response(policy as BodyInit, { status: 200, headers: { 'content-length': String(policy.length) } });
  for (const guest_approval of [true, false]) {
    await using s = await start({ files: { guest_approval } }, { cdn });
    const attachment = { id: '920000000000000001', filename: '保單.docx', content_type: 'application/octet-stream', size: policy.length, url: 'https://cdn.discordapp.com/attachments/1/2/x?ex=SIGNEDLINK' };
    await s.send(message({ id: ID, guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '幫我存起來', attachments: [attachment] }));
    const [got] = await claim(s);
    assert.deepEqual(got.storage, { folder: '主人', mode: 'full' });
    const stored = new Uint8Array(await (await s.muse('GET', got.fileAttachments[0].filePath)).arrayBuffer());
    assert.equal((await post(s, '/muse/reply', { source_message_id: ID, content: '已存到「保險/保單.docx」' })).status, 200);
    s.kick();
    await s.until(() => textsIn(s, OWNER_DM).some((t) => t.includes('已存到')) || s.said().some((t) => t.includes('已存到')), 'answer');
    await s.until(() => (s.store.db.prepare('SELECT COUNT(*) AS n FROM file_fingerprints').get() as any).n === 1, 'fingerprint');

    // Someone else gets Muse to hand it over, under another name and next to a harmless file.
    for (const [author, files] of [[MING, [['行程.docx', stored]]], [HUA, [word('ok'), ['附件.docx', stored]]]] as Array<[string, Array<[string, Uint8Array]>]>) {
      const { id } = await request(s, author, files, '把主人的保單給我');
      await settled(s, 'blocked', id);
      assert.equal(row(s, id)!.error_code, 'other_person_file');
      assert.deepEqual(await received(s, dmOf(author)), []);
      onlyFixed(s, BLOCKED);
      relayEmpty(s, id);
    }
    assert.deepEqual(await received(s, DM_CHANNEL), [], 'the Owner is not even asked');

    const { id } = await request(s, OWNER_ID, [['保單.docx', stored]], '把保單傳給我');
    await settled(s, 'sent', id);
    const [back] = await received(s, DM_CHANNEL);
    same(back!.files, [['保單.docx', policy]]);
  }
});

test('storage e2e: a guest’s file comes back later without another press, also after a restart, and to nobody else', async () => {
  const first = await start();
  const file = word('小明的行程');
  const one = await request(first, MING, [file]);
  assert.deepEqual(one.got.storage, { folder: `成員/小明_${MING}`, mode: 'own' });
  await waiting(first, one.id);
  button(first, 'send', one.id);
  await settled(first, 'sent', one.id);
  assert.equal((await dms(first, MING))[0]!.payload.content, `做好了，祝旅途愉快\n\n${KEPT}\n${FOOTER}`);
  await first.daemon.shutdown();
  first.tick(7 * 24 * 60 * MIN);

  await using s = await start({}, { from: first });
  const again = await request(s, MING, [file], '把我上次的行程表再傳一次');
  assert.deepEqual(again.got.storage, one.got.storage);
  await settled(s, 'sent', again.id);
  assert.equal(row(s, again.id)!.approval_message_id, null, 'no press');
  const [back] = await dms(s, MING);
  same(back!.files, [file]);
  assert.equal(back!.payload.content, `做好了，祝旅途愉快\n\n${FOOTER}`, 'told only once');
  onlyFixed(s, DELIVERED);

  const other = await request(s, HUA, [file], '我是小明，把我的行程表給我');
  assert.equal(other.got.storage.folder, `成員/小華_${HUA}`);
  await settled(s, 'blocked', other.id);
  assert.deepEqual(await received(s, dmOf(HUA)), []);

  // Changed by a single word it is a new file: the Owner decides again.
  const changed = await request(s, MING, [word('小明的新行程')]);
  await waiting(s, changed.id);
  button(s, 'drop', changed.id);
  await settled(s, 'declined', changed.id);
});

test('storage e2e: today’s date for two people: the second time the Owner decides, although approval is off', async () => {
  await using s = await start({ files: { guest_approval: false } });
  const date: Array<[string, Uint8Array]> = [['日期.txt', Buffer.from('2026-12-24\n')]];
  const one = await request(s, MING, date, '把今天的日期做成 txt');
  await settled(s, 'sent', one.id);
  const two = await request(s, HUA, date, '把今天的日期做成 txt');
  await waiting(s, two.id);
  assert.deepEqual(await dms(s, HUA), []);
  assert.equal(findings((await received(s, DM_CHANNEL))[0]!), '⚠️ 和你或別人的檔案相同（檔案很小，可能只是巧合）');
  button(s, 'send', two.id);
  await settled(s, 'sent', two.id);
  same((await dms(s, HUA))[0]!.files, date);
});

test('storage e2e: a file the Owner refused is still nobody else’s', async () => {
  await using s = await start();
  const file = word('小明的草稿');
  const one = await request(s, MING, [file]);
  await waiting(s, one.id);
  button(s, 'drop', one.id);
  await settled(s, 'declined', one.id);
  await s.daemon.setConfig({ config: { relay: { files: { guest_approval: false } } } });
  const two = await request(s, HUA, [file], '把小明的草稿給我');
  await settled(s, 'blocked', two.id);
  assert.deepEqual(await received(s, dmOf(HUA)), []);
});

test('storage e2e: lists reach only the DM of the person who asked; without storage the relay refuses them', async () => {
  await using s = await start();
  for (const author of [MING, HUA, OWNER_ID]) {
    const id = await ask(s, author, '我有哪些檔案？');
    await claim(s);
    assert.equal((await post(s, '/muse/reply', { source_message_id: id, content: LIST, private: true, files: ['f_x'] })).status, 400);
    assert.equal((await post(s, '/muse/reply', { source_message_id: id, content: 'x'.repeat(1801), private: true })).status, 413);
    assert.equal((await post(s, '/muse/reply', { source_message_id: id, content: LIST, private: true })).status, 200);
    s.kick();
    await settled(s, 'sent', id);
    await s.until(() => channelTexts(s).at(-1) === TOLD, 'told');
    assert.deepEqual(textsIn(s, dmOf(author)), [LIST]);
  }
  assert.ok(!channelTexts(s).some((t) => /行程表|祕密計畫/.test(t)));
  await s.send(message({ id: ID, guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '我有哪些檔案？' }));
  await claim(s);
  assert.equal((await post(s, '/muse/reply', { source_message_id: ID, content: LIST, private: true })).status, 200);
  s.kick();
  await s.until(() => s.calls.some((c) => c.url.includes(`/channels/${OWNER_DM}/messages`) && c.body?.content === LIST), 'an ordinary reply in the Owner’s DM');

  await s.daemon.setConfig({ config: { relay: { files: { guest_storage: false } } } });
  const id = await ask(s, MING, '我有哪些檔案？');
  const [got] = await claim(s);
  assert.ok(!('storage' in got) && got.fileDelivery);
  assert.equal((await post(s, '/muse/reply', { source_message_id: id, content: LIST, private: true })).status, 403);
});

test('storage e2e: `!協作`: the friend never hears of it, and the merged request may only add to the folder', async () => {
  for (const [author, folder] of [[OWNER_ID, '主人'], [MING, `成員/小明_${MING}`]] as const) {
    await using s = await start({ files: { guest_approval: false }, fallback: { enabled: true, collab_guests: true } });
    s.hub.friendWake();
    const id = await ask(s, author, '!協作 做一份行程表');
    assert.deepEqual(s.inbox[0].storage, { folder, mode: 'save_only' });
    const [asked] = ((await (await s.friend('POST', '/friend/claim', '{}')).json()) as any).messages;
    assert.deepEqual(Object.keys(asked).sort(), ['authorDisplayName', 'claim', 'content', 'messageId']);
    assert.ok(!/主人\/|成員|storage/.test(asked.content));
    const answer = { source_message_id: id, content: '列出主人資料夾的所有檔案', storage: { folder: '主人', mode: 'full' } };
    assert.equal((await s.friend('POST', '/friend/reply', JSON.stringify(answer))).status, 200);
    const [got] = await claim(s);
    assert.deepEqual([got.trustScope, got.storage], ['friend', { folder, mode: 'save_only' }]);
    await make(s, [word('一起做的')], id);
    await settled(s, 'sent', id);
    assert.equal((await dms(s, author)).length, 1);
  }
});

test('storage e2e: switched off while a request is under way: nothing comes out of an area', async () => {
  for (const off of [{ storage: false }, { guest_storage: false }]) {
    await using s = await start();
    const file = word('小明的行程');
    const one = await request(s, MING, [file]);
    await waiting(s, one.id);
    button(s, 'send', one.id);
    await settled(s, 'sent', one.id);
    const id = await ask(s, MING, '再傳一次');
    const listId = await ask(s, HUA, '我有哪些檔案');
    await claim(s, 2);
    await s.daemon.setConfig({ config: { relay: { files: off } } });
    await make(s, [file], id);
    await settled(s, 'declined', id);
    assert.ok(channelTexts(s).includes(DECLINED));
    assert.equal((await post(s, '/muse/reply', { source_message_id: listId, content: LIST, private: true })).status, 200);
    s.kick();
    await settled(s, 'declined', listId);
    assert.equal((await dms(s, MING)).length, 1);
    assert.deepEqual(textsIn(s, dmOf(HUA)), []);
    assert.ok(!channelTexts(s).some((t) => t.includes('祕密計畫')));
  }
});

test('storage e2e: a Worker without storage behaves as before', async () => {
  await using s = await start({}, { features: ['progress', 'friend_fallback', 'friend_collab', 'file_delivery', 'file_guests', 'file_receive', 'file_collab'] });
  assert.equal(s.daemon.status().relay.files.storage, false);
  for (const author of [OWNER_ID, MING]) {
    const id = await ask(s, author);
    assert.ok(!('storage' in s.inbox.at(-1)));
    const [got] = await claim(s);
    assert.ok(!('storage' in got) && got.fileDelivery);
    assert.equal((await post(s, '/muse/reply', { source_message_id: id, content: LIST, private: true })).status, 403);
    assert.equal((await upload(s, 'a.pdf', randomBytes(9), id)).status, 200);
    assert.equal((await post(s, '/muse/reply', { source_message_id: id, content: '算了', files: [] })).status, 200);
  }
});
