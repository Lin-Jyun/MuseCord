// Files for other people, the whole way: real daemon, relay router, hub and scan process.
// Only Discord is faked, and Muse is played over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { GUEST_FILE_TERMS } from '../../sidecar/daemon/src/file-delivery.ts';
import {
  BLOCKED, button, channelTexts, claim, DECLINED, DELIVERED, findings, FOOTER, type Harness, make, onlyFixed, post, received, relayEmpty, row, same, settled, upload, waiting, WAITING,
} from './files-e2e.ts';
import { DM_CHANNEL, dmOf, friendHarness, RELAY_TEST_URL } from './friend-harness.ts';
import { BOT_ID, CHANNEL_ID, message, OWNER_ID } from './helpers.ts';
import * as fx from './scan-fixtures.ts';

const FRIEND = '300000000000000003';
const STRANGER = '300000000000000013';
const ID = '776000000000000001';
const ID2 = '776000000000000002';
const HOUR = 3_600_000;
const TRIP = ['第一天：抵達、入住', '第二天：老街散步'];
const cleanWord = () => fx.docx(TRIP);
const cleanPdf = () => fx.fixture('scan-zh-chrome-clean.pdf');

type Opts = NonNullable<Parameters<typeof friendHarness>[1]>;
const ACCESS = {
  friends: { enabled: true, user_ids: [FRIEND] }, public_channels: { enabled: true, channel_ids: [CHANNEL_ID] },
  user_cooldown_seconds: 0, channel_cooldown_seconds: 0, daily_limit_per_user: 0,
};
const start = async (files: Record<string, unknown> = {}, opts: Opts = {}) => {
  const s = await friendHarness({}, {
    placeholder: true, ...opts,
    config: { access: ACCESS, relay: { url: RELAY_TEST_URL, poll_interval_ms: 1000, files: { enabled: true, allow_guests: true, ...files } } },
  });
  await s.until(() => s.daemon.status().relay.files.supported !== null, 'Worker features known');
  return s;
};
const ask = (s: Harness, author: string, id = ID, content = '做一份行程表') =>
  s.send(message({ id, content: `<@${BOT_ID}> ${content}`, author: { id: author, username: 'u', global_name: author === FRIEND ? '小明' : '路人' } }));
for (const [who, author] of [['a friend', FRIEND], ['someone in a public channel', STRANGER]] as const) {
  test(`guest e2e: ${who} gets clean files after the Owner agrees, byte for byte`, async () => {
    await using s = await start();
    await ask(s, author);
    const [got] = await claim(s);
    assert.deepEqual(got.fileDelivery, GUEST_FILE_TERMS);
    assert.equal(got.trustScope, author === FRIEND ? 'friend' : 'public');
    const files: Array<[string, Uint8Array]> = [['行程表 🗾.docx', cleanWord()], ['行程.PDF', cleanPdf()], ['費用.csv', Buffer.from('項目,金額\n車票,1200\n')]];
    await make(s, files);
    await waiting(s);
    assert.deepEqual(await received(s, dmOf(author)), [], 'nothing before the press');
    const [seen] = await received(s, DM_CHANNEL);
    assert.equal(findings(seen!), '沒有發現問題');
    assert.equal(seen!.payload.embeds[0].description, '**Muse 的說明**\n做好了，祝旅途愉快');
    same(seen!.files, files);
    onlyFixed(s, WAITING);
    button(s, 'send', ID, author); // the one who asked cannot agree in the Owner's place
    button(s, 'send');
    await settled(s, 'sent');
    const dms = await received(s, dmOf(author));
    assert.equal(dms.length, 1);
    assert.equal(dms[0]!.payload.content, `做好了，祝旅途愉快\n\n${FOOTER}`);
    same(dms[0]!.files, files);
    onlyFixed(s, DELIVERED);
    relayEmpty(s);
  });
}

test('guest e2e: approval off: clean files go straight out, questionable ones still ask', async () => {
  {
    await using s = await start({ guest_approval: false });
    await ask(s, FRIEND);
    await claim(s);
    const files: Array<[string, Uint8Array]> = [['行程表.docx', cleanWord()]];
    await make(s, files);
    await settled(s, 'sent');
    assert.deepEqual(await received(s, DM_CHANNEL), []);
    same((await received(s, dmOf(FRIEND)))[0]!.files, files);
    onlyFixed(s, DELIVERED);
    relayEmpty(s);
  }
  const questionable: Array<[string, Uint8Array, string]> = [
    ['店家.docx', fx.docx([`店家電話 ${fx.SECRETS.pii_phone}`, `信箱 ${fx.SECRETS.pii_email}`]), '⚠️ Email\n⚠️ 電話號碼'],
    ['照片.png', fx.png(), '⚠️ 圖片或影音，無法檢查內容'],
    ['壞掉.pdf', randomBytes(500), '⚠️ 有檔案無法檢查'],
  ];
  for (const [name, data, shown] of questionable) {
    await using s = await start({ guest_approval: false });
    await ask(s, FRIEND);
    await claim(s);
    await make(s, [[name, data]]);
    await waiting(s);
    assert.equal(findings((await received(s, DM_CHANNEL))[0]!), shown);
    assert.deepEqual(await received(s, dmOf(FRIEND)), []);
    onlyFixed(s, WAITING);
    button(s, 'drop');
    await settled(s, 'declined');
    assert.deepEqual(await received(s, dmOf(FRIEND)), []);
    onlyFixed(s, DECLINED);
    relayEmpty(s);
  }
});

test('guest e2e: flagged files the Owner sends anyway arrive unchanged', async () => {
  await using s = await start();
  await ask(s, STRANGER);
  await claim(s);
  const files: Array<[string, Uint8Array]> = [['店家.xlsx', fx.xlsx([['旅館', fx.SECRETS.pii_phone]])], ['地圖.png', fx.png()]];
  await make(s, files);
  await waiting(s);
  assert.equal(findings((await received(s, DM_CHANNEL))[0]!), '⚠️ 電話號碼\n⚠️ 圖片或影音，無法檢查內容');
  button(s, 'send');
  await settled(s, 'sent');
  same((await received(s, dmOf(STRANGER)))[0]!.files, files);
  onlyFixed(s, DELIVERED);
});

test('guest e2e: private data is blocked with approval on and off, and nobody is asked', async () => {
  const cases: Array<[string, Uint8Array, string]> = [
    ['卡.docx', fx.docx([...TRIP, fx.SECRETS.pii_card]), 'pii_card'],
    ['作者.xlsx', fx.xlsx([TRIP], { author: fx.KEYWORD }), 'custom_keyword'],
    ['中文.pdf', fx.fixture('scan-zh-mupdf.pdf'), 'pii_secret'],
    ['位置.jpg', fx.jpeg({ exif: fx.exif({}, 'position') }), 'gps'],
  ];
  await Promise.all([true, false].map(async (guest_approval) => {
    for (const [name, data, code] of cases) {
      await using s = await start({ guest_approval }, { keywords: [fx.KEYWORD] });
      await ask(s, FRIEND);
      await claim(s);
      await make(s, [['行程.txt', Buffer.from(TRIP.join('\n'))], [name, data]]);
      await settled(s, 'blocked');
      assert.equal(row(s)!.error_code, code, name);
      assert.deepEqual([await received(s, DM_CHANNEL), await received(s, dmOf(FRIEND))], [[], []]);
      onlyFixed(s, BLOCKED);
      relayEmpty(s);
    }
  }));
});

test('guest e2e: two guests at once each get exactly their own files', async () => {
  await using s = await start();
  await ask(s, FRIEND, ID);
  await ask(s, STRANGER, ID2);
  assert.deepEqual((await claim(s, 2)).map((m) => m.messageId).sort(), [ID, ID2]);
  const mine: Array<[string, Uint8Array]> = [['行程表.docx', cleanWord()]];
  const theirs: Array<[string, Uint8Array]> = [['行程表.docx', fx.docx(['另一個人的行程'])], ['b.txt', Buffer.from('第二份')]];
  await Promise.all([make(s, mine, ID, '給小明'), make(s, theirs, ID2, '給路人')]);
  await waiting(s, ID);
  await waiting(s, ID2);
  button(s, 'send', ID2);
  button(s, 'send', ID);
  await settled(s, 'sent', ID);
  await settled(s, 'sent', ID2);
  const [a, b] = [await received(s, dmOf(FRIEND)), await received(s, dmOf(STRANGER))];
  assert.deepEqual([a.map((m) => m.payload.content), b.map((m) => m.payload.content)], [[`給小明\n\n${FOOTER}`], [`給路人\n\n${FOOTER}`]]);
  same(a[0]!.files, mine);
  same(b[0]!.files, theirs);
  relayEmpty(s, ID);
  relayEmpty(s, ID2);
});

test('guest e2e: the relay refuses other types and renamed programs; a proper file still works afterwards', async () => {
  await using s = await start({ guest_approval: false });
  await ask(s, FRIEND);
  await claim(s);
  const refused: Array<[string, Uint8Array]> = [
    ['a.exe', Buffer.from('MZ')], ['a.zip', fx.zip([{ name: 'x', data: 'x' }])], ['a.docm', cleanWord()], ['行程.pdf.exe', cleanPdf()], ['行程', cleanPdf()], ['a.html', Buffer.from('<p>')],
    ['行程.pdf', Buffer.concat([Buffer.from('MZ'), randomBytes(100)])], ['行程.pdf', Buffer.concat([Buffer.from('\x7fELF', 'latin1'), randomBytes(100)])],
  ];
  for (const [name, data] of refused) assert.equal((await upload(s, name, data)).status, 415, name);
  assert.equal(s.hub.daemonFilesDone({ source_message_id: ID }).deleted, 0, 'nothing of them is kept');
  const files: Array<[string, Uint8Array]> = [['行程.docx', cleanWord()]];
  await make(s, files);
  await settled(s, 'sent');
  same((await received(s, dmOf(FRIEND)))[0]!.files, files);
});

test('guest e2e: the daily limit reaches Muse as `denied`, and the next day works again', async () => {
  await using s = await start({ guest_approval: false, guest_daily_limit: 1 });
  await ask(s, FRIEND);
  await claim(s);
  await make(s, [['行程.docx', cleanWord()]]);
  await settled(s, 'sent');

  await ask(s, FRIEND, ID2);
  const [refused] = await claim(s);
  assert.deepEqual(refused.fileDelivery, { denied: 'daily_limit' });
  assert.equal((await post(s, '/muse/progress', { source_message_id: ID2, stage: 'making_file' })).status, 403);
  assert.equal((await upload(s, 'a.docx', cleanWord(), ID2)).status, 403);
  assert.equal((await post(s, '/muse/reply', { source_message_id: ID2, content: '今天的檔案次數用完了' })).status, 200);
  s.kick();
  await s.until(() => channelTexts(s).includes('今天的檔案次數用完了'), 'text answer');
  assert.equal(row(s, ID2), null);

  s.store.db.prepare('UPDATE file_deliveries SET created_at = ?').run(new Date(Date.now() - 24 * HOUR - 1000).toISOString());
  const ID3 = '776000000000000003';
  await ask(s, FRIEND, ID3);
  assert.deepEqual((await claim(s))[0].fileDelivery, GUEST_FILE_TERMS);
  await make(s, [['行程.docx', cleanWord()]], ID3);
  await settled(s, 'sent', ID3);
  assert.equal((await received(s, dmOf(FRIEND))).length, 2);
});

test('guest e2e: MuseCord closed while the Owner thinks it over; eleven hours later the files still go out', async () => {
  const first = await start();
  await ask(first, FRIEND);
  await claim(first);
  const files: Array<[string, Uint8Array]> = [['行程.docx', cleanWord()]];
  await make(first, files);
  await waiting(first);
  await first.daemon.shutdown();
  first.tick(11 * HOUR);
  first.store.db.prepare('UPDATE file_deliveries SET updated_at = ?').run(new Date(Date.now() - 11 * HOUR).toISOString());
  await using s = await start({}, { from: first });
  button(s, 'send');
  await settled(s, 'sent');
  same((await received(s, dmOf(FRIEND)))[0]!.files, files);
  onlyFixed(s, DELIVERED);
  relayEmpty(s);
});

test('guest e2e: a Worker without file_guests leaves guests exactly as with v0.6.0', async () => {
  const chat = async (allow_guests: boolean, features?: string[]) => {
    await using s = await start({ allow_guests }, { placeholder: false, features });
    await s.send(message({ id: ID, author: { id: FRIEND, username: 'x' }, timestamp: '2026-12-24T00:00:00.000Z' }));
    const [{ claim: _lease, ...got }] = await claim(s);
    assert.equal((await upload(s, 'a.pdf', cleanPdf())).status, 403);
    assert.equal((await post(s, '/muse/reply', { source_message_id: ID, content: '你好' })).status, 200);
    s.kick();
    await s.until(() => s.said().includes('你好'), 'reply');
    assert.equal(s.store.getFileRequest(ID), null);
    return { pushed: s.inbox, got, said: s.said() };
  };
  const old = await chat(true, ['progress', 'memory_admin', 'tool_calls', 'memory_proposals', 'image_proxy', 'friend_fallback', 'friend_collab', 'file_delivery']);
  assert.deepEqual(old, await chat(false));
  assert.ok(!JSON.stringify(old.pushed).includes('fileDelivery'));
});

test('own files e2e: private data in the Owner’s file adds the warning and nothing else', async () => {
  await using s = await start();
  await ask(s, OWNER_ID);
  await claim(s);
  const files: Array<[string, Uint8Array]> = [['帳務.docx', fx.docx([fx.SECRETS.pii_card, fx.SECRETS.pii_phone])], ['tool.exe', Buffer.concat([Buffer.from('MZ'), randomBytes(50)])]];
  await make(s, files);
  await settled(s, 'sent');
  const [dm] = await received(s, DM_CHANNEL);
  assert.equal(dm!.payload.content, '做好了，祝旅途愉快\n\n⚠️ 檔案裡可能有敏感資料（信用卡號），轉傳給別人前請先檢查。');
  same(dm!.files, files);
  assert.equal(channelTexts(s).at(-1), DELIVERED);
});
