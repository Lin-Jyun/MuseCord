// The Owner's attachments: what the daemon hands to the Worker. Downloading them is the Worker's part.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { friendHarness, RELAY_TEST_URL } from './friend-harness.ts';
import { BOT_ID, CHANNEL_ID, message, scanDir, STRANGER_ID } from './helpers.ts';

const ID = '778000000000000001';
const FEATURES = ['progress', 'friend_fallback', 'friend_collab', 'file_delivery', 'file_guests', 'file_receive'];
const SKIPPED = '目前只看得懂 PNG、JPG、WebP、GIF 圖片，其他檔案已略過';
const ONLY_FILES = '（對方只傳了檔案，沒有附文字）請看過檔案，簡短說明內容，並詢問要做什麼。';
const ONLY_IMAGES = '（對方只傳了圖片，沒有附文字）請看圖並回應。';
const link = (n: string) => `https://cdn.discordapp.com/attachments/1/2/${n}?ex=SIGNEDLINK`;
const pdf = { id: '920000000000000001', filename: '保單.pdf', content_type: 'application/pdf', size: 5000, url: link('a.pdf') };
const png = { id: '910000000000000001', filename: 'a.png', content_type: 'image/png', size: 1000, width: 8, height: 8, url: link('a.png') };
const sentPdf = { id: pdf.id, filename: pdf.filename, contentType: pdf.content_type, size: pdf.size, url: pdf.url };

type Harness = Awaited<ReturnType<typeof friendHarness>>;
const start = async (files: Record<string, unknown> = { receive: true }, opts: { features?: string[]; fallback?: Record<string, unknown>; config?: Record<string, unknown> } = {}) => {
  const fallback = { enabled: false, ...opts.fallback };
  const s = await friendHarness(fallback, {
    features: opts.features ?? FEATURES, config: { relay: { url: RELAY_TEST_URL, poll_interval_ms: 1000, fallback, files }, ...opts.config },
  });
  await s.until(() => s.daemon.status().relay.ok === true, 'first sync');
  if (files.receive) await s.until(() => s.daemon.status().relay.files.receive !== null, 'Worker features known');
  return s;
};
const dm = (over: Record<string, unknown> = {}) => message({ id: ID, guild_id: undefined, mentions: [], content: '這是什麼', attachments: [pdf], ...over });
const inGuild = (over: Record<string, unknown> = {}) => message({ id: ID, content: `<@${BOT_ID}> 這是什麼`, attachments: [pdf], ...over });
const sent = async (s: Harness, d: any) => { await s.send(d); return s.inbox.at(-1); };

test('receive: the Owner’s files go along, in a DM and in a server, also without file delivery', async () => {
  for (const msg of [dm(), inGuild()]) {
    await using s = await start({ receive: true, enabled: false });
    const got = await sent(s, msg);
    assert.deepEqual(got.fileAttachments, [sentPdf]);
    assert.equal(got.content, '這是什麼');
    assert.ok(!('attachments' in got) && !('fileDelivery' in got) && !('fallback' in got));
    assert.equal(s.daemon.status().relay.files.receive, true);
  }
});

test('receive: images and files together, the text for messages without any, and notices', async () => {
  const cases: Array<[string, unknown[], string, number, number]> = [
    ['', [pdf], ONLY_FILES, 0, 1],
    ['', [png], ONLY_IMAGES, 1, 0],
    ['', [png, pdf], ONLY_FILES, 1, 1],
    ['看看', [png, pdf], '看看', 1, 1],
    ['看看', [png, png, pdf, pdf, pdf, { ...pdf, size: 22_020_096 }], '看看\n\n（MuseCord 註記：一次最多傳 4 個檔案，多的已略過；超過 20 MB 的檔案已略過。請在回覆中告訴對方。）', 2, 2],
  ];
  for (const [content, attachments, text, images, files] of cases) {
    await using s = await start();
    const got = await sent(s, dm({ content, attachments }));
    assert.equal(got.content, text);
    assert.deepEqual([got.attachments?.length ?? 0, got.fileAttachments?.length ?? 0], [images, files]);
  }
  await using s = await start();
  await s.say(dm({ content: '', attachments: [{ ...pdf, size: 22_020_096 }] }));
  await s.until(() => s.said().includes('⚠️ 超過 20 MB 的檔案已略過。'), 'explained');
  assert.equal(s.inbox.length, 0);
});

test('receive: off, another AI mode, or not the Owner: as before', async () => {
  const skipped = `這是什麼\n\n（MuseCord 註記：${SKIPPED}。請在回覆中告訴對方。）`;
  {
    await using s = await start({ enabled: true, receive: false });
    const got = await sent(s, dm());
    assert.ok(!('fileAttachments' in got));
    assert.equal(got.content, skipped);
    await s.say(dm({ id: '778000000000000002', content: '' }));
    await s.until(() => s.said().includes(`⚠️ ${SKIPPED}。`), 'explained');
  }
  for (const access of [{ friends: { enabled: true, user_ids: [STRANGER_ID] } }, { public_channels: { enabled: true, channel_ids: [CHANNEL_ID] } }]) {
    await using s = await start({ enabled: true, allow_guests: true, receive: true }, { config: { access } });
    const got = await sent(s, inGuild({ author: { id: STRANGER_ID, username: 'x' }, attachments: [pdf, png] }));
    assert.ok(!('fileAttachments' in got));
    assert.equal(got.attachments.length, 1);
    assert.equal(got.content, skipped);
  }
  await using s = await start();
  await s.daemon.setConfig({ config: { muse: { kind: 'mock' } } });
  await s.say(dm());
  await s.until(() => s.said().some((t) => t.includes(SKIPPED)), 'mock answer repeats the notice');
});

test('receive: an old Worker is named as the reason', async () => {
  const old = '中繼的 Worker 版本太舊，還不能接收檔案，請重新部署';
  await using s = await start({ receive: true }, { features: FEATURES.filter((f) => f !== 'file_receive') });
  assert.equal(s.daemon.status().relay.files.receive, false);
  await s.say(dm({ content: '' }));
  await s.until(() => s.said().includes(`⚠️ ${old}。`), 'explained');
  const got = await sent(s, dm({ id: '778000000000000002', attachments: [pdf, png] }));
  assert.ok(!('fileAttachments' in got));
  assert.equal(got.attachments.length, 1);
  assert.equal(got.content, `這是什麼\n\n（MuseCord 註記：${old}。請在回覆中告訴對方。）`);
});

test('receive: `!協作` still takes text only, and files never go to the friend’s Muse', async () => {
  const fallback = { enabled: true, allow_dm: true };
  await using s = await start({ enabled: true, receive: true }, { fallback });
  await s.say(dm({ content: '!協作 這是什麼' }));
  await s.until(() => s.said().some((t) => /只支援文字/.test(t)), 'refused');
  assert.equal(s.inbox.length, 0);
  assert.ok(!('fallback' in (await sent(s, dm({ id: '778000000000000002' })))));
  const secret = await sent(s, dm({ id: '778000000000000003', content: '!私密 這是什麼' }));
  assert.deepEqual([secret.content, secret.fileAttachments, 'fallback' in secret], ['這是什麼', [sentPdf], false]);
  assert.ok((await sent(s, dm({ id: '778000000000000004', attachments: [] }))).fallback, 'plain text still may');
});

test('receive: links are not logged, and leave the database once the Worker has the message', async () => {
  await using s = await start();
  await s.send(dm({ attachments: [pdf, png, { ...pdf, size: 0 }] }));
  await s.until(() => s.store.relayPendingCount() === 0, 'queue empty');
  const tables = (s.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
  assert.ok(tables.includes('relay_queue'));
  for (const t of tables) assert.ok(!/SIGNEDLINK|保單/.test(JSON.stringify(s.store.db.prepare(`SELECT * FROM ${t}`).all())), t);
  assert.ok(!/SIGNEDLINK|保單/.test(scanDir(path.join(s.dir, 'logs'))));
  assert.ok(!/SIGNEDLINK|保單/.test(JSON.stringify(s.daemon.status())));
});
