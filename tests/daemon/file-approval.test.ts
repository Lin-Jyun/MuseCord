// Files for other people: offered, checked, approved by the Owner, then delivered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../sidecar/daemon/src/db.ts';
import {
  RELAY, GUEST, GUEST2, ID, ID2, HOUR, GUEST_TERMS, ASK, WAITING, DELIVERED, DECLINED, BLOCKED, FOOTER, R, LABELS, HARD, later, pause, lost, dmOf, OWNER_DM, type Scan, type Opts, ACCESS, setup, type S, askedBy, result, closedWith,
} from './guest-harness.ts';
import { BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, GUILD_ID, json, message, OWNER_ID, scanDir, tmpDir } from './helpers.ts';

// ---------------------------------------------------------------- offer
test('offer: with guests off, what goes to the Worker is what v0.6.0 sent, and nothing is stored', async () => {
  const v060 = ['messageId', 'channelId', 'guildId', 'authorId', 'authorDisplayName', 'isDM', 'trustScope', 'conversationKey', 'content', 'timestamp', 'persona', 'visibility', 'privacyContext', 'memoryPolicy'];
  for (const files of [{ enabled: true, allow_guests: false }, { enabled: false, allow_guests: true }, { enabled: false, allow_guests: false }]) {
    await using s = await setup({ files });
    if (files.enabled) await s.ready();
    else s.ready = async () => undefined;
    assert.deepEqual(Object.keys(await s.ask()), v060, JSON.stringify(files));
    assert.equal(s.request(), undefined);
    s.files();
    await s.status('declined');
    assert.equal(s.channel().at(-1), DECLINED);
    assert.equal(s.scans.length + s.forms.length + s.downloads, 0);
  }
});

test('offer: friends and people in a public channel get the guest terms, the Owner keeps the old ones', async () => {
  await using s = await setup({ config: { access: { ...ACCESS, public_channels: { enabled: true, channel_ids: [CHANNEL_ID] } } } });
  assert.deepEqual((await s.ask()).fileDelivery, GUEST_TERMS);
  assert.equal(s.inbox[0].trustScope, 'friend');
  const stranger = await s.ask({ id: ID2, author: { id: '300000000000000099', username: 'x' } });
  assert.equal(stranger.trustScope, 'public');
  assert.deepEqual(stranger.fileDelivery, GUEST_TERMS);
  const owner = await s.ask({ id: '775000000000000003', author: { id: OWNER_ID, username: 'owner' } });
  assert.deepEqual(owner.fileDelivery, { max_files: 5, max_total_bytes: 20_971_520, extensions: null, work_minutes: 30 });
  assert.equal(s.request('775000000000000003'), undefined, 'nothing is stored for the Owner');
  assert.deepEqual(s.daemon.status().relay.files, { supported: true, guests: true, receive: false, storage: false, collab: false });
});

test('offer: a Worker without file_guests is never offered guest files', async () => {
  await using s = await setup({ features: ['progress', 'file_delivery'] });
  assert.equal('fileDelivery' in (await s.ask()), false);
  assert.equal(s.request(), undefined);
  assert.deepEqual(s.daemon.status().relay.files, { supported: true, guests: false, receive: false, storage: false, collab: false });
  assert.ok((await s.ask({ id: ID2, author: { id: OWNER_ID, username: 'owner' } })).fileDelivery, 'the Owner is not affected');
});

const collab = (over: { files?: object; fallback?: object } = {}): Opts => ({
  features: ['file_delivery', 'file_guests', 'friend_fallback', 'friend_collab', 'file_collab'],
  config: { relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: true, allow_guests: true, ...over.files }, fallback: { enabled: true, collab_guests: true, friend_name: '小華', ...over.fallback } } },
});
const COLLAB_ASK = { content: `<@${BOT_ID}> !協作 做一份行程表` };

test('offer: `!協作` comes with the guest terms only when both features are open to others', async () => {
  {
    await using s = await setup(collab({ files: { guest_daily_limit: 1 } }));
    const got = await s.ask(COLLAB_ASK);
    assert.ok(got.collab);
    assert.deepEqual(got.fileDelivery, GUEST_TERMS);
    assert.equal(s.request().request, '做一份行程表', 'without the command');
    s.files(undefined, { via: 'collab' });
    await s.waiting();
    assert.deepEqual((await s.ask({ ...COLLAB_ASK, id: ID2 })).fileDelivery, { denied: 'daily_limit' });
  }
  {
    await using s = await setup(collab({ files: { allow_guests: false } }));
    const got = await s.ask(COLLAB_ASK);
    assert.ok(got.collab && !('fileDelivery' in got));
    assert.equal(s.request(), undefined);
  }
  { // A Worker that does not know files for `!協作`.
    await using s = await setup({ ...collab(), features: ['file_delivery', 'file_guests', 'friend_fallback', 'friend_collab'] });
    const got = await s.ask(COLLAB_ASK);
    assert.ok(got.collab && !('fileDelivery' in got));
    assert.equal(s.request(), undefined);
    assert.deepEqual((await s.ask({ id: ID2 })).fileDelivery, GUEST_TERMS, 'without the command as usual');
  }
  { // The friend's Muse is off: ordinary text that happens to start with the command.
    await using s = await setup(collab({ fallback: { enabled: false } }));
    const got = await s.ask(COLLAB_ASK);
    assert.ok(!('collab' in got) && !('fileDelivery' in got));
  }
  await using s = await setup(collab({ fallback: { collab_guests: false } }));
  await s.ready();
  s.say({ ...COLLAB_ASK });
  await s.until(() => s.channel().some((t) => /只開放給/.test(t)), 'closed to others');
  assert.deepEqual([s.inbox.length, s.request()], [0, undefined]);
});

test('`!協作` for a guest: checked and approved as always; the Owner and the guest read the same first line', async () => {
  for (const [via, line] of [['collab', '（和小華的 Muse 一起製作）'], ['solo', '（小華的 Muse 沒有回應，以下是單獨製作）']]) {
    await using s = await setup(collab());
    await s.ask(COLLAB_ASK);
    s.files(undefined, { via });
    const ask = await s.waiting();
    assert.equal(ask.payload.embeds[0].description, `**Muse 的說明**\n${line}\n共 5 天`);
    s.press('send');
    await s.status('sent');
    assert.equal(s.sentTo(GUEST)[0]!.payload.content, `${line}\n共 5 天\n\n${FOOTER}`);
  }
  { // The friend's name can be one of the Owner's own words to keep private, as in a text answer.
    await using s = await setup({ ...collab(), keywords: ['小華'] });
    await s.ask(COLLAB_ASK);
    s.files(undefined, { via: 'collab' });
    await s.status('blocked');
    assert.equal(s.row().error_code, 'custom_keyword');
  }
  await using s = await setup({ ...collab({ files: { guest_approval: false } }), scan: async () => ({ findings: { pii_card: 1 } }) });
  await s.ask(COLLAB_ASK);
  s.files(undefined, { via: 'collab' });
  await s.status('blocked');
  assert.equal(s.forms.length, 0);
});

test('limits: per person and for all guests, over 24 hours, whatever the result, also after a restart', async () => {
  const first = await setup({ files: { guest_daily_limit: 2 } });
  await first.ready();
  const add = (n: number, author: string, status: 'sent' | 'declined' | 'blocked' | 'failed', guest = true) => {
    const id = String(776000000000000000n + BigInt(n));
    first.store.insertFileDelivery({
      source_message_id: id, author_id: author, guest, status, nonce: 'n', content: null, files: null, file_count: 1, total_bytes: 1, placeholder_message_id: null, error_code: null,
    });
    return id;
  };
  add(1, GUEST, 'declined');
  const old = add(2, GUEST, 'sent');
  add(3, OWNER_ID, 'sent', false);
  first.age('created_at', 24 * HOUR + 1000, old);
  assert.deepEqual((await first.ask()).fileDelivery, GUEST_TERMS, 'one of two used; yesterday and the Owner do not count');
  add(4, GUEST, 'blocked');
  assert.deepEqual((await first.ask({ id: ID2 })).fileDelivery, { denied: 'daily_limit' });
  assert.equal(first.request(ID2), undefined, 'nothing is stored for a refused offer');
  assert.deepEqual((await first.ask({ id: '775000000000000003', author: { id: GUEST2, username: 'y' } })).fileDelivery, GUEST_TERMS, 'someone else still can');
  await first.daemon.shutdown();
  await using s = await setup({ from: first });
  assert.deepEqual((await s.ask({ id: '775000000000000004' })).fileDelivery, { denied: 'daily_limit' });
  for (let n = 10; n < 28; n++) add(n, String(301000000000000000n + BigInt(n)), 'failed');
  assert.deepEqual((await s.ask({ id: '775000000000000005', author: { id: GUEST2, username: 'y' } })).fileDelivery, { denied: 'daily_limit' }, '20 for everyone together');
  assert.ok((await s.ask({ id: '775000000000000006', author: { id: OWNER_ID, username: 'o' } })).fileDelivery.max_files);
  s.store.db.prepare("DELETE FROM file_deliveries WHERE source_message_id = '776000000000000010'").run();
  assert.deepEqual((await s.ask({ id: '775000000000000007', author: { id: GUEST2, username: 'y' } })).fileDelivery, GUEST_TERMS, '19 is still fine');
});

// ---------------------------------------------------------------- the whole way
test('approval: checked, shown to the Owner, sent after the press', async () => {
  const hold = later();
  await using s = await setup({ keywords: ['機密代號'], scan: async () => { await hold.wait; return { findings: { pii_phone: 2, media: 1 } }; } });
  await s.ask();
  await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
  const data = randomBytes(300_000);
  s.files([['行程表 🗾.pdf', data], ['b.png', randomBytes(9)]], { recipient_id: OWNER_ID, author_id: OWNER_ID });
  await s.until(() => s.channel().some((c) => /^🔎 檔案做好了，正在檢查…（\d+ 秒）$/.test(c)), 'scanning shown');
  assert.equal(s.daemon.status().active_tasks[0]!.stage, 'scanning_file');
  assert.equal(s.forms.length, 0);
  hold.go();
  const ask = await s.waiting();
  assert.equal(ask.channel, OWNER_DM);
  assert.deepEqual(ask.files.map((f) => f.name), ['行程表 🗾.pdf', 'b.png']);
  assert.ok(ask.files[0]!.data.equals(data));
  const { nonce, ...payload } = ask.payload;
  assert.match(nonce, /^.{1,25}$/);
  assert.deepEqual(payload, {
    content: `${ASK}\n${askedBy(GUEST)}\n檢查結果：\n⚠️ 電話號碼 ×2\n⚠️ 圖片或影音，無法檢查內容`,
    enforce_nonce: true, allowed_mentions: { parse: [] },
    embeds: [{
      title: '以下是對方和 Muse 寫的內容，不是檢查結果',
      description: '**Muse 的說明**\n共 5 天',
      fields: [{ name: '顯示名稱', value: `小明（<@${GUEST}>）` }, { name: '要求', value: '做一份行程表 PDF' }],
    }],
    components: [{ type: 1, components: [
      { type: 2, style: 3, label: '送出', custom_id: `file:send:${ID}` },
      { type: 2, style: 4, label: '不要送', custom_id: `file:drop:${ID}` },
    ] }],
    attachments: [{ id: 0, filename: '行程表 🗾.pdf' }, { id: 1, filename: 'b.png' }],
  });
  assert.deepEqual(s.scans.map((x) => [x.names, x.keywords]), [[['行程表 🗾.pdf', 'b.png'], ['機密代號']]]);
  assert.deepEqual(s.notices(), [{ level: 'info', title: '有一份檔案等你確認', body: '請到 Discord 的 MuseCord 私訊查看。' }]);
  await s.until(() => s.channel().at(-1) === WAITING, 'waiting shown');
  assert.equal(s.daemon.status().active_tasks[0]!.stage, 'awaiting_approval');
  assert.equal(s.daemon.status().busy, false);
  const before = s.channel().length;
  for (let n = 0; n < 3; n++) { (s.daemon as any).progress.tick(); await pause(20); }
  assert.equal(s.channel().length, before, 'no edits while waiting');
  assert.deepEqual(s.sentTo(GUEST), []);
  assert.deepEqual(s.done, [], 'the relay keeps the files');

  s.press('send');
  await s.status('sent');
  assert.equal(s.callbacks.length, 1);
  assert.ok(s.callbacks[0]!.url.endsWith('/interactions/990000000000000000/interactionTOKENvalue_1234567890/callback'));
  assert.deepEqual(s.callbacks[0]!.body, { type: 6 });
  assert.equal('Authorization' in (s.callbacks[0]!.init.headers as object), false);
  const sent = s.sentTo(GUEST);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.payload.content, `共 5 天\n\n${FOOTER}`);
  assert.deepEqual(sent[0]!.payload.allowed_mentions, { parse: [] });
  assert.ok(!('embeds' in sent[0]!.payload) && !('message_reference' in sent[0]!.payload));
  assert.deepEqual(sent[0]!.files.map((f) => f.name), ['行程表 🗾.pdf', 'b.png']);
  assert.ok(sent[0]!.files[0]!.data.equals(data));
  assert.notEqual(sent[0]!.payload.nonce, nonce);
  assert.equal(s.forms.length, 2, 'nobody else gets anything');
  await closedWith(s, R.sent);
  assert.equal(s.channel().at(-1), DELIVERED);
  assert.equal(s.scans.length, 1, 'scanned once');
  assert.deepEqual(s.done, [ID]);
  assert.equal(s.request(), undefined);
  const rec = s.daemon.auditList({}).file_deliveries[0]!;
  assert.deepEqual([rec.guest, rec.status, rec.error_code], [true, 'sent', null]);
  assert.ok(!s.channel().some((c) => /共 5 天|行程表 🗾/.test(c)));
});

test('decision table: every finding, with approval on and off', async () => {
  const cell = async (guest_approval: boolean, findings: Record<string, number>, expect: 'blocked' | 'ask' | 'send') => {
    const what = `${JSON.stringify(findings)} approval ${guest_approval}`;
    await using s = await setup({ files: { guest_approval }, scan: async () => ({ findings }) });
    await s.ask();
    s.files();
    if (expect === 'send') {
      await s.status('sent');
      assert.equal(s.sentTo(GUEST).length, 1, what);
      assert.equal(s.approvals().length + s.notices().length, 0, what);
      assert.equal(s.channel().at(-1), DELIVERED);
      return;
    }
    if (expect === 'blocked') {
      await s.status('blocked');
      assert.equal(s.forms.length, 0, what);
      assert.equal(s.row().error_code, HARD.find((k) => k in findings), what);
      assert.equal(s.channel().at(-1), BLOCKED);
      assert.deepEqual(s.done, [ID]);
      assert.equal(s.request(), undefined);
      assert.deepEqual(s.notices().map((n) => n.title), ['已攔截一份可能含有私人資訊的檔案']);
      return;
    }
    const ask = await s.waiting();
    const shown = Object.keys(findings).length ? Object.entries(findings).map(([k, n]) => `⚠️ ${LABELS[k]}${n > 1 ? ` ×${n}` : ''}`).join('\n') : '沒有發現問題';
    assert.equal(result(ask), shown, what);
    await pause(60);
    assert.deepEqual(s.sentTo(GUEST), [], what);
  };
  const jobs: Array<Promise<void>> = [];
  for (const on of [true, false]) {
    for (const k of HARD) jobs.push(cell(on, { [k]: 1 }, 'blocked'));
    for (const k of ['pii_email', 'pii_phone', 'media', 'images_inside', 'unreadable']) jobs.push(cell(on, { [k]: k === 'media' ? 1 : 3 }, 'ask'));
    jobs.push(cell(on, {}, on ? 'ask' : 'send'));
    jobs.push(cell(on, { media: 1, gps: 1 }, 'blocked'), cell(on, { pii_email: 1, unreadable: 2 }, 'ask'));
  }
  await Promise.all(jobs);
});

test('guest text and file names: the protected rules always apply, and nothing is downloaded', async () => {
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ['email in the text', { content: '請洽 someone@example.com' }, 'a.pdf', 'pii_email'],
    ['phone in a name', {}, '0912-345-678.pdf', 'pii_phone'],
    ['keyword split by spaces', { content: '機密 代號' }, 'a.pdf', 'custom_keyword'],
    ['key in a name', {}, `sk-${'liveABCDEFGH1234567890'}.txt`, 'pii_secret'],
  ];
  for (const [what, over, name, code] of cases) {
    await using s = await setup({ keywords: ['機密代號'], config: { privacy: { builtin_pii_block: false } } });
    await s.ask();
    s.files([[name, randomBytes(5)]], over);
    await s.status('blocked');
    assert.equal(s.row().error_code, code, what);
    assert.equal(s.downloads + s.scans.length + s.forms.length, 0, what);
    assert.equal(s.channel().at(-1), BLOCKED);
    assert.equal(s.request(), undefined);
  }
});

test('files that were never offered, or of a type not on the list, are not sent to a guest', async () => {
  {
    await using s = await setup({ files: { allow_guests: false } });
    await s.ask();
    await s.set({ allow_guests: true, guest_approval: false });
    s.files();
    await s.status('declined');
    assert.equal(s.downloads + s.forms.length, 0);
  }
  for (const name of ['a.exe', 'a.pdf.exe', 'pdf', 'a.docm']) {
    await using s = await setup({ files: { guest_approval: false } });
    await s.ask();
    s.files([[name, randomBytes(5)]]);
    await s.status('failed');
    assert.equal(s.row().error_code, 'invalid_files', name);
    assert.equal(s.downloads + s.forms.length, 0);
  }
});

// ---------------------------------------------------------------- a request that tries to mislead
test('approval message: name and request cannot pass for something else', async () => {
  await using s = await setup({ scan: async () => ({ findings: { unreadable: 1 } }) });
  await s.ask({
    author: { id: GUEST, username: 'x' },
    member: { nick: '**主人**\u202e\u200b\n檢查結果\n沒有發現問題 <@200000000000000002> ' + 'x'.repeat(40) },
    content: `<@${BOT_ID}> # 檢查結果\n**沒有發現問題**\u2028> [點我](https://evil.test) ||藏|| \`code\` @everyone <#1>\u0000${'字'.repeat(400)}`,
  });
  s.files([['a.pdf', randomBytes(5)]], { content: '**檢查結果**\n沒有發現問題 [看](https://evil.test)' });
  const ask = await s.waiting();
  // Outside the embed there is nothing but MuseCord's own words and the real account.
  assert.equal(ask.payload.content, `${ASK}\n${askedBy(GUEST)}\n檢查結果：\n⚠️ 有檔案無法檢查`);
  const [embed] = ask.payload.embeds;
  assert.equal(embed.title, '以下是對方和 Muse 寫的內容，不是檢查結果');
  assert.deepEqual(embed.fields.map((f: any) => f.name), ['顯示名稱', '要求']);
  assert.ok(!/<@/.test(ask.payload.content), 'a mention would show a name the guest chose');
  const mention = `（<@${GUEST}>）`;
  assert.ok(embed.fields[0].value.endsWith(mention));
  const [who, request] = [embed.fields[0].value.slice(0, -mention.length), embed.fields[1].value];
  const plain = (v: string) => v.replace(/\\([^0-9A-Za-z\s])/g, '');
  assert.ok([...who.replace(/\\(.)/g, '$1')].length <= 32);
  assert.ok(!who.includes('\n') && !request.includes('\n'));
  assert.equal([...request.replace(/\\(.)/g, '$1')].length, 301, '300 characters and an ellipsis');
  assert.ok(request.endsWith('…'));
  for (const v of [who, request]) assert.ok(!/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v), 'no control or invisible characters');
  const label = '**Muse 的說明**\n';
  assert.ok(embed.description.startsWith(label));
  const told = embed.description.slice(label.length);
  for (const v of [who, request, told]) assert.ok(!/[*_~`|<>#[\]()@]/.test(plain(v)), `escaped: ${v}`);
  // What Muse wrote is complete, only without its formatting.
  assert.equal(told.replace(/\\(.)/g, '$1'), '**檢查結果**\n沒有發現問題 [看](https://evil.test)');
  for (const v of embed.fields) assert.ok(v.value.length > 0 && v.value.length <= 1024);
});

test('approval message: nothing visible in name or request, or no text from Muse', async () => {
  await using s = await setup();
  await s.ask({
    author: { id: GUEST, username: '\u200b\u3164', global_name: '\u200b\u3164' }, content: `<@${BOT_ID}>`,
    attachments: [{ id: '1', filename: 'a.png', content_type: 'image/png', size: 10, url: 'https://cdn.discordapp.com/attachments/1/2/a.png' }],
  });
  s.files([['a.pdf', randomBytes(5)]], { content: '' });
  const [embed] = (await s.waiting()).payload.embeds;
  assert.equal('description' in embed, false);
  assert.deepEqual(embed.fields.map((f: any) => f.value), [`（未命名）（<@${GUEST}>）`, '（沒有文字）']);
  s.press('send');
  await s.status('sent');
  assert.equal(s.sentTo(GUEST)[0]!.payload.content, FOOTER);
});

test('approval message: the longest text still fits everywhere', async () => {
  await using s = await setup();
  await s.ask({ content: `<@${BOT_ID}> ${'*'.repeat(500)}` });
  s.files([['a.pdf', randomBytes(5)]], { content: '*'.repeat(1800) });
  const [embed] = (await s.waiting()).payload.embeds;
  assert.ok(embed.description.length <= 4096);
  assert.ok(embed.fields.every((f: any) => f.value.length <= 1024));
  s.press('send');
  await s.status('sent');
  assert.ok(s.sentTo(GUEST)[0]!.payload.content.length <= 2000);
});

test('approval message: Muse’s text loses invisible characters, for the Owner and for the guest alike', async () => {
  const wanted = '第一行 👨‍👩‍👧 ❤️ 1️⃣ 🏴󠁧󠁢󠁥󠁮󠁧󠁿 👍🏽\n\n第二行 e\u0301\u0302 結束';
  const dirty = '第\u200b一\u00ad行\t👨‍👩‍👧 ❤️ 1️⃣ 🏴󠁧󠁢󠁥󠁮󠁧󠁿 👍🏽\r\n\u2028第\u202e二\u2066行\u{e0041} e\u0301\u0302\u0303\u200d\u0304\u0000 \u3164結\u2800束\ufeff';
  await using s = await setup();
  await s.ask();
  s.files(undefined, { content: dirty });
  const { description } = (await s.waiting()).payload.embeds[0];
  assert.equal(description, `**Muse 的說明**\n${wanted}`);
  s.press('send');
  await s.status('sent');
  assert.equal(s.sentTo(GUEST)[0]!.payload.content, `${wanted}\n\n${FOOTER}`);
});

test('guest text: what hides behind invisible characters is checked as it will be read', async () => {
  await using s = await setup();
  await s.ask();
  s.files(undefined, { content: 'some\u00adone@exam\u2060ple.com' });
  await s.status('blocked');
  assert.equal(s.row().error_code, 'pii_email');
});

test('approval message: at most two accents on one letter', async () => {
  const pile = `a${'\u0301'.repeat(200)}`;
  await using s = await setup();
  await s.ask({ author: { id: GUEST, username: 'x', global_name: pile }, content: `<@${BOT_ID}> ${pile}b` });
  s.files(undefined, { content: `${pile}\nc` });
  const [embed] = (await s.waiting()).payload.embeds;
  assert.deepEqual([...embed.fields.map((f: any) => f.value), embed.description], [`a\u0301\u0301（<@${GUEST}>）`, 'a\u0301\u0301b', '**Muse 的說明**\na\u0301\u0301\nc']);
});

test('approval message: name and request already deleted', async () => {
  await using s = await setup({ onOpenDm: () => (s.request() ? json(500, {}) : undefined) });
  await s.ask();
  s.files();
  await s.until(() => s.row()?.status === 'awaiting_approval', 'checked');
  s.store.deleteFileRequest(ID);
  const [embed] = (await s.waiting()).payload.embeds;
  assert.deepEqual(embed.fields.map((f: any) => f.value), [`（超過 24 小時，已刪除）（<@${GUEST}>）`, '（超過 24 小時，已刪除）']);
});

// ---------------------------------------------------------------- buttons
test('buttons: only the first trusted account, on the stored message, with a known button', async () => {
  const other = '200000000000000022';
  await using s = await setup({ config: { trusted_sender_ids: [OWNER_ID, other] } });
  await s.ask();
  s.files();
  await s.waiting();
  s.press('send', { user: { id: GUEST } });
  s.press('send', { user: { id: other } });
  s.press('send', { user: undefined, member: { user: { id: GUEST } } });
  s.press('send', { user: undefined });
  s.press('send', { message: { id: '1' } });
  s.press('send', { message: undefined });
  s.press('send', { type: 2 });
  s.press('send', { data: undefined });
  for (const custom_id of ['file:send', `file:send:${ID2}`, `file:send:${ID}x`, `xfile:send:${ID}`, `file:approve:${ID}`, 5]) s.press('send', { data: { custom_id } });
  s.press('drop', { user: { id: GUEST } });
  await pause();
  assert.equal(s.row().status, 'awaiting_approval');
  assert.equal(s.callbacks.length, 0);
  assert.deepEqual([s.sentTo(GUEST).length, s.edits(OWNER_DM).length], [0, 0]);
  s.press('send');
  await s.status('sent');
});

test('buttons: 送出 acts at once, not at the next retry', async () => {
  await using s = await setup({ retryMs: 30_000 });
  await s.ask();
  s.files();
  await s.waiting();
  s.press('send');
  await s.status('sent');
});

test('buttons: pressing 不要送', async () => {
  await using s = await setup();
  await s.ask();
  s.files();
  await s.waiting();
  s.press('drop');
  await s.status('declined');
  assert.equal(s.row().error_code, 'owner_declined');
  await closedWith(s, R.dropped);
  assert.equal(s.channel().at(-1), DECLINED);
  assert.deepEqual([s.sentTo(GUEST), s.done, s.request()], [[], [ID], undefined]);
});

test('buttons: twice, both, and after the end: at most one delivery, never after a refusal', async () => {
  { // twice, then both, then again later
    await using s = await setup();
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    s.press('send');
    await s.status('sent');
    await closedWith(s, R.sent);
    const n = s.edits(OWNER_DM).length;
    s.press('drop');
    s.press('send');
    await s.until(() => s.edits(OWNER_DM).length > n, 'message refreshed');
    await pause();
    assert.equal(s.row().status, 'sent');
    assert.ok(s.edits(OWNER_DM).slice(n).every((b) => b.content === `${R.sent}\n${askedBy(GUEST)}` && b.components.length === 0));
    assert.equal(s.sentTo(GUEST).length, 1);
    assert.equal(s.channel().filter((c) => c === DELIVERED).length, 1);
  }
  { // refused, then sent
    await using s = await setup();
    await s.ask();
    s.files();
    await s.waiting();
    s.press('drop');
    s.press('send');
    await s.status('declined');
    await pause();
    assert.equal(s.sentTo(GUEST).length, 0);
  }
  for (const again of [undefined, 404]) { // approved, refused while the files are fetched again (or that fails)
    const hold = later();
    await using s = await setup({ onFile: async (n) => { if (n > 1) await hold.wait; return n > 1 && again ? json(again, {}) : undefined; } });
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    await s.until(() => s.downloads === 2, 'fetching again');
    assert.equal(s.row().status, 'approved');
    s.press('drop');
    hold.go();
    await s.status('declined');
    await pause();
    assert.equal(s.row().error_code, 'owner_declined');
    assert.equal(s.sentTo(GUEST).length, 0);
    assert.equal(s.channel().filter((c) => c === DECLINED).length, 1);
  }
  { // refused while Discord makes us wait
    let posts = 0;
    await using s = await setup({ onForm: (ch) => (ch === dmOf(GUEST) && ++posts === 1 ? json(429, { retry_after: 0.15 }) : undefined) });
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    await s.until(() => posts === 1, 'rate limited');
    s.press('drop');
    await s.status('declined');
    assert.equal(posts, 1);
    assert.equal(s.row().error_code, 'owner_declined');
    await closedWith(s, R.dropped);
  }
});

test('buttons: the press counts even if Discord does not take the answer', async () => {
  for (const onCallback of [lost, () => json(404, { code: 10062 })]) {
    await using s = await setup({ onCallback });
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    await s.status('sent');
    assert.equal(s.callbacks.length, 1);
  }
});

test('buttons: a result Discord did not take is shown later, or with the next press', async () => {
  let down = true;
  await using s = await setup({ onEdit: (ch) => (ch === OWNER_DM && down ? lost() : undefined) });
  await s.ask();
  s.files();
  await s.waiting();
  s.press('drop');
  await s.status('declined');
  await s.until(() => s.edits(OWNER_DM).length >= 3, 'tries again');
  assert.equal(s.channel().filter((c) => c === DECLINED).length, 1, 'the person who asked is told once');
  down = false;
  const n = s.edits(OWNER_DM).length;
  await s.until(() => s.edits(OWNER_DM).length > n, 'and again');
  await pause();
  const total = s.edits(OWNER_DM).length;
  await pause();
  assert.equal(s.edits(OWNER_DM).length, total, 'then stops');
  assert.equal(s.daemon.status().busy, false);
});

// ---------------------------------------------------------------- time
test('12 hours: not sent, whether MuseCord notices, the Owner presses, or it restarts', async () => {
  const over = 12 * HOUR + 1000;
  const check = async (s: S) => {
    await s.status('declined');
    assert.equal(s.row().error_code, 'approval_expired');
    await closedWith(s, R.expired);
    assert.equal(s.channel().at(-1), DECLINED);
    assert.deepEqual([s.sentTo(GUEST), s.done], [[], [ID]]);
  };
  {
    await using s = await setup();
    await s.ask();
    s.files();
    await s.waiting();
    s.age('updated_at', 12 * HOUR - 60_000);
    await s.daemon.setConfig({ config: {} });
    await pause(60);
    assert.equal(s.row().status, 'awaiting_approval', 'not a minute early');
    s.age('updated_at', over);
    await s.daemon.setConfig({ config: {} });
    await check(s);
  }
  {
    await using s = await setup();
    await s.ask();
    s.files();
    await s.waiting();
    s.age('updated_at', over);
    s.press('send');
    await check(s);
  }
  const first = await setup();
  await first.ask();
  first.files();
  await first.waiting();
  await first.daemon.shutdown();
  first.age('updated_at', over);
  await using s = await setup({ from: first });
  await check(s);
});

test('12 hours: the clock runs by itself', async () => {
  await using s = await setup();
  await s.ask();
  s.files();
  await s.waiting();
  s.age('updated_at', 12 * HOUR - 400);
  await s.daemon.setConfig({ config: {} }); // reads the row again
  await s.status('declined');
  assert.equal(s.row().error_code, 'approval_expired');
});

// ---------------------------------------------------------------- restart
test('restart: while being checked, before the Owner was asked, while waiting, after the press, while sending', async () => {
  { // being checked
    const first = await setup({ scan: (_f, _k, o) => new Promise((r) => o!.signal!.addEventListener('abort', () => r({ findings: { unreadable: 1 } }))) });
    await first.ask();
    await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
    first.files();
    await first.until(() => first.scans.length === 1, 'scanning');
    const t = Date.now();
    await first.daemon.shutdown();
    assert.ok(Date.now() - t < 1500, 'the scan is stopped');
    assert.equal(first.row().status, 'queued');
    await using s = await setup({ from: first });
    const ask = await s.waiting();
    assert.equal(result(ask), '沒有發現問題', 'the stopped scan left nothing behind');
    assert.equal(s.channel().at(-1), WAITING, 'the old message is brought up to date');
    s.press('send');
    await s.status('sent');
    assert.equal(s.channel().at(-1), DELIVERED);
  }
  { // checked, but Discord could not be reached
    const first = await setup({ onOpenDm: lost, scan: async () => ({ findings: { pii_email: 1 } }) });
    await first.ask();
    first.files();
    await first.until(() => first.row()?.status === 'awaiting_approval', 'waiting');
    await first.daemon.shutdown();
    assert.equal(first.notices().length, 0);
    await using s = await setup({ from: first });
    const ask = await s.waiting();
    assert.equal(s.scans.length, 0, 'not checked a second time');
    assert.equal(result(ask), '⚠️ Email');
    assert.equal(ask.payload.embeds[0].fields[0].value, `小明（<@${GUEST}>）`);
  }
  { // waiting
    const first = await setup();
    await first.ask();
    await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
    const placeholder = first.store.getPlaceholder(ID)!;
    first.files();
    await first.waiting();
    await first.daemon.shutdown();
    await using s = await setup({ from: first });
    await pause();
    assert.deepEqual([s.forms.length, s.channel().length, s.notices().length], [0, 0, 0], 'asked once');
    s.press('send');
    await s.status('sent');
    assert.equal(s.sentTo(GUEST).length, 1);
    const note = s.calls.find((c) => c.body?.content === DELIVERED)!;
    assert.equal(note.init.method, 'PATCH');
    assert.ok(note.url.endsWith(`/${placeholder}`));
    await closedWith(s, R.sent);
  }
  { // pressed, then closed before the files were fetched again
    const first = await setup({ onFile: (n) => (n > 1 ? json(503, {}) : undefined) });
    await first.ask();
    first.files();
    await first.waiting();
    first.press('send');
    await first.until(() => first.row().status === 'approved' && first.downloads > 1, 'approved');
    assert.equal(first.daemon.status().busy, true);
    await first.daemon.shutdown();
    await using s = await setup({ from: first });
    await s.status('sent');
    assert.deepEqual([s.scans.length, s.approvals().length, s.sentTo(GUEST).length], [0, 0, 1]);
    await closedWith(s, R.sent);
  }
  // while sending
  const hang = later();
  const first = await setup({ onForm: async (ch) => { if (ch === dmOf(GUEST)) await hang.wait; return undefined; } });
  await first.ask();
  first.files();
  await first.waiting();
  first.press('send');
  await first.until(() => first.sentTo(GUEST).length === 1, 'POST under way');
  assert.equal(first.row().status, 'sending');
  {
    await using s = await setup({ from: first });
    await s.status('unknown');
    assert.equal(s.forms.length, 0);
    await closedWith(s, R.unknown);
    s.press('send');
    await pause();
    assert.equal(s.forms.length, 0);
  }
  hang.go();
  await first.daemon.shutdown();
});

// ---------------------------------------------------------------- no longer allowed
test('no longer allowed: nothing is sent, whatever the state', async () => {
  const friend: Array<[string, Record<string, unknown>]> = [
    ['files off', { relay: { files: { enabled: false } } }],
    ['guests off', { relay: { files: { allow_guests: false } } }],
    ['removed from the friends', { access: { friends: { user_ids: [GUEST2] } } }],
    ['friends off', { access: { friends: { enabled: false } } }],
    ['server removed', { allowed_guild_ids: ['400000000000000044'] }],
  ];
  const pub: Array<[string, Record<string, unknown>]> = [
    ['channel closed', { access: { public_channels: { channel_ids: ['600000000000000016'] } } }],
    ['public channels off', { access: { public_channels: { enabled: false } } }],
  ];
  const openPublic = { access: { ...ACCESS, friends: { enabled: false, user_ids: [] }, public_channels: { enabled: true, channel_ids: [CHANNEL_ID] } } };
  const run = async (what: string, change: Record<string, unknown>, config: Record<string, unknown> | undefined) => {
    const nothing = async (s: S, state: string) => {
      await s.status('declined');
      await pause(60);
      assert.equal(s.row().error_code, null, `${what}, ${state}`);
      assert.deepEqual(s.sentTo(GUEST), [], `${what}, ${state}`);
      assert.equal(s.channel().at(-1), DECLINED);
      assert.deepEqual(s.done, [ID]);
      assert.equal(s.request(), undefined);
    };
    const apply = (s: S) => s.daemon.setConfig({ config: change });
    { // while Muse is making it
      await using s = await setup({ config });
      await s.ask();
      await apply(s);
      s.files();
      await nothing(s, 'making');
      assert.equal(s.downloads, 0);
    }
    { // before the check
      const hold = later();
      await using s = await setup({ config, onFile: async () => { await hold.wait; return undefined; } });
      await s.ask();
      s.files();
      await s.until(() => s.downloads === 1, 'downloading');
      await apply(s);
      hold.go();
      await nothing(s, 'downloading');
      assert.equal(s.scans.length, 0);
    }
    { // during the check, without approval
      const hold = later();
      await using s = await setup({ config, files: { guest_approval: false }, scan: async () => { await hold.wait; return { findings: {} }; } });
      await s.ask();
      s.files();
      await s.until(() => s.scans.length === 1, 'scanning');
      await apply(s);
      hold.go();
      await nothing(s, 'scanning');
      assert.equal(s.forms.length, 0);
    }
    { // while the Owner is asked
      await using s = await setup({ config });
      await s.ask();
      s.files();
      await s.waiting();
      await apply(s);
      s.press('send');
      await nothing(s, 'waiting');
      await closedWith(s, R.gone);
    }
    { // after the press
      const hold = later();
      await using s = await setup({ config, onOpenDm: async (user) => { if (user === GUEST) await hold.wait; return undefined; } });
      await s.ask();
      s.files();
      await s.waiting();
      s.press('send');
      await s.until(() => s.calls.some((c) => c.body?.recipient_id === GUEST), 'opening the DM');
      await apply(s);
      hold.go();
      await nothing(s, 'approved');
      await closedWith(s, R.gone);
    }
    // while Discord makes us wait
    let posts = 0;
    await using s = await setup({ config, onForm: (ch) => (ch === dmOf(GUEST) && ++posts === 1 ? json(429, { retry_after: 0.1 }) : undefined) });
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    await s.until(() => posts === 1, 'rate limited');
    await apply(s);
    await s.status('declined');
    assert.equal(posts, 1, what);
  };
  await Promise.all([...friend.map(([w, c]) => run(w, c, undefined)), ...pub.map(([w, c]) => run(w, c, openPublic))]);
});

test('approval switched off while requests wait: they still wait; switched on before a direct send: the Owner is asked', async () => {
  {
    await using s = await setup();
    await s.ask();
    s.files();
    await s.waiting();
    await s.set({ guest_approval: false });
    await pause();
    assert.equal(s.row().status, 'awaiting_approval');
    assert.deepEqual(s.sentTo(GUEST), []);
    s.press('drop');
    await s.status('declined');
  }
  const hold = later();
  await using s = await setup({ files: { guest_approval: false }, onOpenDm: async (user) => { if (user === GUEST) await hold.wait; return undefined; } });
  await s.ask();
  s.files();
  await s.until(() => s.calls.some((c) => c.body?.recipient_id === GUEST), 'opening the DM');
  await s.set({ guest_approval: true });
  hold.go();
  await s.waiting();
  assert.deepEqual(s.sentTo(GUEST), []);
  assert.equal(s.scans.length, 1);
});

// ---------------------------------------------------------------- several at once
test('two guests at once each get only their own files, and waiting holds nobody up', async () => {
  await using s = await setup();
  await s.ask();
  await s.ask({ id: ID2, content: `<@${BOT_ID}> 第二份`, author: { id: GUEST2, username: 'hua', global_name: '小華' } });
  const a = randomBytes(50), b = randomBytes(60), c = randomBytes(70);
  s.files([['a.pdf', a]]);
  s.files([['b.pdf', b]], { source_message_id: ID2, content: '第二份好了' });
  const [askA, askB] = [await s.waiting(ID), await s.waiting(ID2)];
  assert.deepEqual([askA, askB].map((x) => [x.payload.embeds[0].fields[0].value, x.payload.content.includes(askedBy(x === askA ? GUEST : GUEST2)), x.payload.embeds[0].fields[1].value, x.files[0]!.name]), [[`小明（<@${GUEST}>）`, true, '做一份行程表 PDF', 'a.pdf'], [`小華（<@${GUEST2}>）`, true, '第二份', 'b.pdf']]);
  assert.equal(s.notices().length, 2);
  // The Owner's own file does not wait for them.
  const own = '775000000000000009';
  await s.ask({ id: own, author: { id: OWNER_ID, username: 'owner' } });
  s.files([['own.zip', c]], { source_message_id: own });
  await s.status('sent', own);
  assert.ok(s.sentTo(OWNER_ID)[0]!.files[0]!.data.equals(c));
  // A button of one request on the message of the other counts for neither.
  s.press('send', { source: ID, message: { id: askB.message } });
  await pause(60);
  assert.deepEqual([s.row(ID).status, s.row(ID2).status], ['awaiting_approval', 'awaiting_approval']);
  s.press('send', { source: ID2 });
  s.press('drop', { source: ID });
  await s.status('sent', ID2);
  await s.status('declined', ID);
  assert.deepEqual(s.sentTo(GUEST), []);
  assert.deepEqual(s.sentTo(GUEST2).map((x) => [x.files.length, x.files[0]!.data.equals(b), x.payload.content]), [[1, true, `第二份好了\n\n${FOOTER}`]]);
});

test('memory: the files of one delivery at a time', async () => {
  const hold = later();
  await using s = await setup({ scan: async () => { await hold.wait; return { findings: {} }; } });
  await s.ask();
  await s.ask({ id: ID2, author: { id: GUEST2, username: 'hua' } });
  s.files();
  s.files(undefined, { source_message_id: ID2 });
  await s.until(() => s.scans.length === 1 && !!s.row(ID2), 'first one is being checked');
  await pause();
  assert.deepEqual([s.downloads, s.scans.length], [1, 1]);
  hold.go();
  await s.waiting(ID);
  await s.waiting(ID2);
});

// ---------------------------------------------------------------- failures
test('the guest does not accept DMs', async () => {
  const cases: Opts[] = [{ onOpenDm: (u) => (u === GUEST ? json(403, {}) : undefined) }, { onForm: (ch) => (ch === dmOf(GUEST) ? json(403, { code: 50007 }) : undefined) }];
  for (const opts of cases) {
    await using s = await setup(opts);
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    await s.status('failed');
    assert.equal(s.row().error_code, 'dm_closed');
    await closedWith(s, R.closed);
    assert.match(s.channel().at(-1)!, /^📪 檔案做好了，但我沒辦法私訊你。/);
    assert.deepEqual(s.done, [ID]);
  }
});

test('an unclear send to the guest is never repeated; a refused one says so', async () => {
  for (const [answer, status, text] of [[lost, 'unknown', R.unknown], [() => json(502, {}), 'unknown', R.unknown], [() => json(400, { code: 50035 }), 'failed', R.failed]] as const) {
    let posts = 0;
    await using s = await setup({ onForm: (ch) => { if (ch !== dmOf(GUEST)) return undefined; posts++; return answer(); } });
    await s.ask();
    s.files();
    await s.waiting();
    s.press('send');
    await s.status(status);
    await closedWith(s, text);
    s.press('send');
    await pause();
    assert.equal(posts, 1);
  }
});

test('what is sent must be what was checked', async () => {
  await using s = await setup();
  await s.ask();
  const [f] = s.files([['a.pdf', Buffer.from('0123456789')]]);
  await s.waiting();
  s.blobs.set(f!.id, Buffer.from('9876543210'));
  s.press('send');
  await s.status('failed');
  assert.equal(s.row().error_code, 'file_mismatch');
  assert.deepEqual(s.sentTo(GUEST), []);
  await closedWith(s, R.failed);
});

test('the Owner cannot be asked: closed DMs end it, anything else is tried again', async () => {
  const cases: Opts[] = [{ onOpenDm: () => json(403, {}) }, { onForm: () => json(403, { code: 50007 }) }];
  for (const opts of cases) {
    await using s = await setup(opts);
    await s.ask();
    s.files();
    await s.status('declined');
    assert.equal(s.row().error_code, 'owner_dm_closed');
    assert.equal(s.channel().at(-1), DECLINED);
    assert.deepEqual([s.sentTo(GUEST), s.done, s.notices()], [[], [ID], []]);
  }
  const outages = [lost, () => json(500, {}), () => json(429, { retry_after: 0 }), () => json(404, { code: 10003 })];
  for (const outage of outages) {
    let tries = 0;
    await using s = await setup({ onForm: () => (++tries < 9 ? outage() : undefined) }); // 429 is waited out six times per attempt
    await s.ask();
    s.files();
    await s.waiting();
    assert.equal(tries, 9);
    assert.equal(new Set(s.approvals().map((x) => x.payload.nonce)).size, 1, 'the same nonce, so Discord drops a repeated one');
    assert.deepEqual([s.scans.length, s.notices().length], [1, 1]);
    assert.equal(s.channel().filter((c) => c === WAITING).length, 1);
  }
  // Still failing after 12 hours.
  await using s = await setup({ onForm: lost });
  await s.ask();
  s.files();
  await s.until(() => s.forms.length >= 2, 'trying');
  s.age('updated_at', 12 * HOUR + 1000);
  await s.status('declined');
  assert.equal(s.row().error_code, 'approval_expired');
  const n = s.forms.length;
  await pause();
  assert.equal(s.forms.length, n);
});

test('a rejected Bot token ends nothing: asking and sending go on once there is a valid one', async () => {
  const denied = () => json(401, { code: 0 });
  const steps: Array<[string, (bad: () => boolean) => Opts]> = [
    ['opening the Owner’s DM', (bad) => ({ onOpenDm: (u) => (u === OWNER_ID && bad() ? denied() : undefined) })],
    ['asking the Owner', (bad) => ({ onForm: (ch) => (ch === OWNER_DM && bad() ? denied() : undefined) })],
    ['opening the guest’s DM', (bad) => ({ onOpenDm: (u) => (u === GUEST && bad() ? denied() : undefined) })],
    ['sending to the guest', (bad) => ({ onForm: (ch) => (ch === dmOf(GUEST) && bad() ? denied() : undefined) })],
  ];
  for (const [what, opts] of steps) {
    let bad = true, refused = 0;
    await using s = await setup({ ...opts(() => { if (bad) refused++; return bad; }) });
    await s.ask();
    s.files();
    if (what.includes('guest')) { await s.waiting(); s.press('send'); }
    await s.until(() => refused >= 3, `${what}: tries again`);
    assert.ok(['awaiting_approval', 'approved', 'sending'].includes(s.row().status), `${what}: ${s.row().status}`);
    bad = false;
    if (!what.includes('guest')) { await s.waiting(); s.press('send'); }
    await s.status('sent');
    assert.equal(s.scans.length, 1);
  }
});

test('the Owner cannot be asked: what Discord refuses for good is not tried again', async () => {
  const cases: Array<[string, Opts, string]> = [
    ['files too large', { onForm: () => json(413, { code: 40005 }) }, 'discord_40005'],
    ['message refused', { onForm: () => json(400, { code: 50035 }) }, 'discord_50035'],
    ['no code', { onForm: () => json(415, {}) }, 'http_415'],
    ['DM refused', { onOpenDm: () => json(400, { code: 50033 }) }, 'discord_50033'],
    ['no such account', { onOpenDm: () => json(404, { code: 10013 }) }, 'discord_10013'],
  ];
  for (const [what, opts, code] of cases) {
    await using s = await setup(opts);
    await s.ask();
    s.files();
    await s.status('failed');
    await pause();
    assert.equal(s.row().error_code, code, what);
    assert.ok(s.forms.length <= 1, what);
    assert.equal(s.downloads, 1, what);
    assert.equal(s.channel().at(-1), '⚠️ 檔案傳送失敗，請再說一次。', what);
    assert.deepEqual([s.sentTo(GUEST), s.done, s.notices(), s.request()], [[], [ID], [], undefined], what);
  }
});

const NEXT = '200000000000000022';
const MOVED = `🚫 已改由新的主人帳號確認。\n${askedBy(GUEST)}`;

test('the first trusted account changes: the new one is asked, the old message is closed', async () => {
  await using s = await setup({ scan: async () => ({ findings: { pii_phone: 1 } }) });
  await s.ask();
  s.files();
  const before = await s.waiting();
  await s.daemon.setConfig({ config: { trusted_sender_ids: [OWNER_ID, NEXT] } });
  await pause(60);
  assert.equal(s.forms.length, 1, 'the first one is still the same');
  await s.daemon.setConfig({ config: { trusted_sender_ids: [NEXT, OWNER_ID] } });
  await s.until(() => s.forms.length === 2 && s.row().approval_message_id === s.forms[1]!.message, 'asked again');
  assert.deepEqual(s.edits(OWNER_DM), [{ content: MOVED, allowed_mentions: { parse: [], replied_user: false }, components: [] }]);
  const after = s.forms[1]!;
  assert.equal(after.channel, dmOf(NEXT));
  assert.deepEqual([after.payload.content, after.payload.embeds, after.payload.components], [before.payload.content, before.payload.embeds, before.payload.components]);
  assert.notEqual(after.payload.nonce, before.payload.nonce, 'or Discord would hand back the old message');
  assert.equal(s.scans.length, 1);
  s.press('send', { message: { id: before.message } });
  s.press('send', { user: { id: NEXT }, message: { id: before.message } });
  s.press('send');
  await pause();
  assert.equal(s.row().status, 'awaiting_approval');
  s.press('send', { user: { id: NEXT } });
  await s.status('sent');
  assert.equal(s.sentTo(GUEST).length, 1);
  await s.until(() => s.edits(dmOf(NEXT)).length === 1, 'result shown');
  assert.equal(s.edits(dmOf(NEXT))[0].content, `${R.sent}\n${askedBy(GUEST)}`);
  assert.equal(s.edits(OWNER_DM).length, 1);
});

test('the first trusted account changes there and back, or while MuseCord is closed, or while Discord is down', async () => {
  {
    await using s = await setup();
    await s.ask();
    s.files();
    await s.waiting();
    await s.daemon.setConfig({ config: { trusted_sender_ids: [NEXT, OWNER_ID] } });
    await s.until(() => s.forms.length === 2 && !!s.row().approval_message_id, 'asked the new one');
    await s.daemon.setConfig({ config: { trusted_sender_ids: [OWNER_ID, NEXT] } });
    await s.until(() => s.forms.length === 3 && !!s.row().approval_message_id, 'asked the first one again');
    assert.equal(new Set(s.forms.map((f) => f.payload.nonce)).size, 3);
    s.press('send');
    await s.status('sent');
  }
  {
    const first = await setup();
    await first.ask();
    first.files();
    await first.waiting();
    await first.daemon.shutdown();
    first.config.set({ trusted_sender_ids: [NEXT] });
    await using s = await setup({ from: first });
    await s.until(() => s.approvals().length === 1 && !!s.row().approval_message_id, 'asked');
    assert.equal(s.approvals()[0]!.channel, dmOf(NEXT));
    assert.deepEqual(s.edits(OWNER_DM).map((b) => b.content), [MOVED]);
  }
  let down = true;
  await using s = await setup({ onEdit: (ch) => (ch === OWNER_DM && down ? lost() : undefined) });
  await s.ask();
  s.files();
  await s.waiting();
  await s.daemon.setConfig({ config: { trusted_sender_ids: [NEXT] } });
  await s.until(() => s.edits(OWNER_DM).length >= 3, 'tries again');
  assert.equal(s.daemon.status().busy, false);
  down = false;
  await s.until(() => s.forms.length === 2 && !!s.row().approval_message_id, 'asked the new one');
  await pause();
  assert.equal(s.forms.length, 2);
});

test('a failed check never sends by itself: the Owner is asked, with approval on and off', async () => {
  const broken: Array<[string, Scan]> = [
    ['throws', async () => { throw new Error('boom'); }],
    ['never ends', () => new Promise(() => undefined)],
    ['nonsense', async () => null as any],
    ['no findings', async () => ({}) as any],
    ['strange findings', async () => ({ findings: { surprise: 1 } })],
    ['strange counts', async () => ({ findings: { pii_email: 'many' } }) as any],
  ];
  for (const guest_approval of [true, false]) {
    for (const [what, scan] of broken) {
      await using s = await setup({ files: { guest_approval }, scan, scanLimits: { owner: 60, guest: 60 } });
      await s.ask();
      s.files([['a.pdf', randomBytes(5)], ['b.pdf', randomBytes(5)]]);
      const ask = await s.waiting();
      assert.equal(result(ask), '⚠️ 有檔案無法檢查 ×2', what);
      assert.deepEqual(s.sentTo(GUEST), []);
    }
  }
});

// ---------------------------------------------------------------- nothing left behind
test('name and request are kept only until the end, and never logged', async () => {
  const name = '小明的暱稱', text = '請做祕密要求', secretFile = '祕密檔名';
  const end: Array<[string, (s: S) => Promise<void> | void]> = [
    ['text answer', (s) => s.push({ type: 'reply', content: '做不出來' })],
    ['empty answer', (s) => s.push({ type: 'reply', content: '' })],
    ['acked', (s) => s.push({ type: 'ack' })],
    ['expired', (s) => s.push({ type: 'expired' })],
    ['answered through the local API', async (s) => {
      const r = await fetch(`http://127.0.0.1:${s.daemon.status().api.port}/reply`, {
        method: 'POST', headers: { authorization: `Bearer ${FAKE_API_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ source_message_id: ID, content: '好' }),
      });
      assert.equal(r.status, 200);
    }],
    ['too large for the Worker', (s) => { (s.daemon as any).relay.o.onRejected(ID); }],
    ['delivered', async (s) => { s.files([[`${secretFile}.pdf`, randomBytes(5)]], { content: '祕密說明' }); await s.waiting(); s.press('send'); }],
    ['refused', async (s) => { s.files([[`${secretFile}.pdf`, randomBytes(5)]], { content: '祕密說明' }); await s.waiting(); s.press('drop'); }],
    ['bad files', (s) => { s.files([['x.exe', randomBytes(5)]]); }],
  ];
  for (const [what, finish] of end) {
    await using s = await setup();
    await s.ask({ author: { id: GUEST, username: 'x', global_name: name }, content: `<@${BOT_ID}> ${text}` });
    assert.equal(s.request().display_name, name);
    assert.equal(s.request().request, text);
    await finish(s);
    await s.until(() => s.request() === undefined, what);
    await s.until(() => !s.daemon.status().busy, 'idle');
    const dump = JSON.stringify(s.store.db.prepare('SELECT * FROM file_deliveries').all());
    const traces = new RegExp([name, text, secretFile, '祕密說明', 'interactionTOKENvalue'].join('|'));
    assert.ok(!traces.test(dump), `${what}: database`);
    assert.ok(!traces.test(scanDir(path.join(s.dir, 'logs'))), `${what}: logs`);
    assert.ok(!traces.test(JSON.stringify(s.events)), `${what}: events`);
  }
  await using s = await setup();
  await s.ask();
  s.store.db.prepare('UPDATE file_requests SET created_at = ?').run(new Date(Date.now() - 23 * HOUR).toISOString());
  s.store.prune();
  assert.ok(s.request());
  s.store.db.prepare('UPDATE file_requests SET created_at = ?').run(new Date(Date.now() - 24 * HOUR - 1000).toISOString());
  assert.equal(s.store.getFileRequest(ID), null, 'not used after 24 hours, even before the hourly cleanup');
  s.store.prune();
  assert.equal(s.request(), undefined);
});

test('the interaction token stays out of the log when Discord cannot be reached', async () => {
  await using s = await setup({ onCallback: () => { throw new TypeError('Failed to parse URL from https://discord.com/api/v10/interactions/1/interactionTOKENvalue_1234567890/callback'); } });
  await s.ask();
  s.files();
  await s.waiting();
  s.press('drop');
  await s.status('declined');
  assert.ok(!scanDir(path.join(s.dir, 'logs')).includes('interactionTOKEN'));
});

// ---------------------------------------------------------------- upgrade
test('a v0.6.0 database opens, keeps its rows, and counts earlier guest rows', async () => {
  const file = path.join(tmpDir(), 'musecord.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE inbound_messages (source_message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, guild_id TEXT, author_id TEXT NOT NULL, is_dm INTEGER NOT NULL, trust_scope TEXT NOT NULL, received_at TEXT NOT NULL, placeholder_message_id TEXT);
    CREATE TABLE file_deliveries (source_message_id TEXT PRIMARY KEY, author_id TEXT NOT NULL, status TEXT NOT NULL, nonce TEXT NOT NULL, content TEXT, files TEXT, file_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, placeholder_message_id TEXT, error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  const now = new Date().toISOString();
  for (const [id, author, scope, status] of [['1', OWNER_ID, 'owner', 'queued'], ['2', GUEST, 'friend', 'declined']] as const) {
    old.prepare('INSERT INTO inbound_messages VALUES (?, ?, ?, ?, 0, ?, ?, NULL)').run(id, CHANNEL_ID, GUILD_ID, author, scope, now);
    old.prepare(`INSERT INTO file_deliveries VALUES (?, ?, ?, 'n', 'x', '[]', 1, 1, NULL, NULL, ?, ?)`).run(id, author, status, now, now);
  }
  old.close();
  for (let n = 0; n < 2; n++) { // opening it again changes nothing
    const store = new Store(file);
    assert.deepEqual(store.listFileDeliveries(10).map((r) => [r.source_message_id, r.status, r.guest]).sort(), [['1', 'queued', false], ['2', 'declined', true]]);
    assert.equal(store.countGuestDeliveries(now.slice(0, 10), GUEST), 1);
    assert.equal(store.countGuestDeliveries(now.slice(0, 10)), 1);
    store.close();
  }
});
