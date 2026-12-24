// The Owner's attachments, the whole way: real daemon, relay router and hub. Discord's file host is faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { channelTexts, claim, type Harness, ID, post } from './files-e2e.ts';
import { friendHarness, RELAY_TEST_URL } from './friend-harness.ts';
import { BOT_ID, message, OWNER_ID, scanDir, STRANGER_ID } from './helpers.ts';

const OWNER_DM = '620000000000000006';
const ID2 = '776000000000000002';
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(200)]);
const SKIPPED = '目前只看得懂 PNG、JPG、WebP、GIF 圖片，其他檔案已略過';
const note = (text: string, why: string) => `${text}\n\n（MuseCord 註記：${why}。請在回覆中告訴對方。）`;

type Opts = NonNullable<Parameters<typeof friendHarness>[1]>;
/** Files on Discord's host, by name. */
class Host {
  readonly files = new Map<string, Buffer>();
  readonly asked: Array<{ url: string; init?: RequestInit }> = [];
  attach(filename: string, content_type: string | undefined, data: Buffer, over: Record<string, unknown> = {}) {
    const n = this.files.size;
    const url = `https://cdn.discordapp.com/attachments/1/${n}/x?ex=SIGNEDLINK${n}&hm=y`;
    this.files.set(url, data);
    return { id: String(920000000000000001n + BigInt(n)), filename, content_type, size: data.length, url, ...over };
  }
  readonly cdn = (url: string, init?: RequestInit) => {
    this.asked.push({ url, init });
    const data = this.files.get(url);
    return data ? new Response(data as BodyInit, { status: 200, headers: { 'content-length': String(data.length), 'content-type': 'image/png' } }) : new Response('gone', { status: 404 });
  };
}
const start = async (host: Host, o: { files?: object; fallback?: object } = {}, opts: Opts = {}) => {
  const s = await friendHarness({}, {
    cdn: host.cdn, placeholder: true, ...opts,
    config: {
      access: { friends: { enabled: true, user_ids: [STRANGER_ID] }, user_cooldown_seconds: 0 },
      relay: { url: RELAY_TEST_URL, poll_interval_ms: 1000, fallback: { enabled: false, ...o.fallback }, files: { receive: true, ...o.files } },
    },
  });
  await s.until(() => s.daemon.status().relay.files.receive !== null, 'Worker features known');
  return s;
};
const dm = (attachments: unknown[], over: Record<string, unknown> = {}) => message({ id: ID, guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '看看', attachments, ...over });
const inGuild = (attachments: unknown[], over: Record<string, unknown> = {}) => message({ id: ID, content: `<@${BOT_ID}> 看看`, attachments, ...over });
const download = async (s: Harness, p: string) => {
  const r = await s.muse('GET', p);
  return { status: r.status, type: r.headers.get('content-type'), body: Buffer.from(await r.arrayBuffer()) };
};

test('attachments e2e: several files and images, in a DM and in a server, arrive byte for byte', async () => {
  for (const build of [dm, inGuild]) {
    const host = new Host();
    const pdf = randomBytes(300_000), py = Buffer.from('print("嗨")\n'), svg = Buffer.from('<svg/>');
    await using s = await start(host);
    await s.send(build([host.attach('保單 🗾.pdf', 'application/pdf', pdf), host.attach('a.png', 'image/png', PNG), host.attach('main.py', 'text/x-python', py), host.attach('圖.svg', 'image/svg+xml', svg)]));
    const [got] = await claim(s);
    assert.equal(got.content, '看看');
    assert.deepEqual(got.fileAttachments.map(({ filePath: _p, id: _i, ...f }: any) => f), [
      { filename: '保單 🗾.pdf', contentType: 'application/pdf', size: pdf.length }, { filename: 'main.py', contentType: 'text/x-python', size: py.length }, { filename: '圖.svg', contentType: 'image/svg+xml', size: svg.length },
    ]);
    assert.deepEqual(got.attachments.map((a: any) => a.filename), ['a.png']);
    assert.ok(!/SIGNEDLINK|discordapp/.test(JSON.stringify(got)), 'no Discord link reaches Muse');
    for (const [i, data] of [pdf, py, svg].entries()) {
      assert.match(got.fileAttachments[i].filePath, /^\/muse\/attachment\?/);
      const r = await download(s, got.fileAttachments[i].filePath);
      assert.deepEqual([r.status, r.type], [200, 'application/octet-stream']);
      assert.ok(r.body.equals(data), `file ${i}`);
    }
    assert.ok((await download(s, got.attachments[0].imagePath)).body.equals(PNG));
    assert.ok(!JSON.stringify(host.asked.map((a) => a.init?.headers)).toLowerCase().includes('authorization'));
    assert.equal((await post(s, '/muse/reply', { source_message_id: ID, content: '看完了' })).status, 200);
    s.kick();
    await s.until(() => s.said().includes('看完了'), 'answer');
    assert.equal((await download(s, got.fileAttachments[0].filePath)).status, 410, 'over once answered');
    assert.ok(!/SIGNEDLINK|保單/.test(scanDir(path.join(s.dir, 'logs'))));
  }
});

test('attachments e2e: a file of exactly 20 MB', async () => {
  const host = new Host();
  const data = randomBytes(20_971_520);
  await using s = await start(host);
  await s.send(dm([host.attach('大.bin', undefined, data)]));
  const r = await download(s, (await claim(s))[0].fileAttachments[0].filePath);
  const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  assert.equal(hash(r.body), hash(data));
});

test('attachments e2e: more than four, 21 MB, and only files', async () => {
  const host = new Host();
  await using s = await start(host);
  const small = (n: number) => host.attach(`${n}.txt`, 'text/plain', Buffer.from(`檔案 ${n}`));
  const big = host.attach('big.zip', 'application/zip', Buffer.from('x'), { size: 22_020_096 });
  await s.send(dm([big, small(1), host.attach('2.png', 'image/png', PNG), small(3), small(4), small(5), small(6)], { content: '' }));
  const [got] = await claim(s);
  assert.equal(got.content, note('（對方只傳了檔案，沒有附文字）請看過檔案，簡短說明內容，並詢問要做什麼。', '超過 20 MB 的檔案已略過；一次最多傳 4 個檔案，多的已略過'));
  assert.deepEqual([got.attachments.length, got.fileAttachments.map((f: any) => f.filename)], [1, ['1.txt', '3.txt', '4.txt']]);
  for (const f of got.fileAttachments) assert.equal((await download(s, f.filePath)).body.toString(), `檔案 ${f.filename[0]}`);
  assert.equal((await download(s, `/muse/attachment?id=${ID}&n=3`)).status, 404);

  const n = s.inbox.length;
  await s.say(dm([big], { id: ID2, content: '' }));
  await s.until(() => s.said().includes('⚠️ 超過 20 MB 的檔案已略過。'), 'explained');
  assert.equal(s.inbox.length, n);
});

test('attachments e2e: a file Discord no longer has, or that has another length, is an error and not a file', async () => {
  const host = new Host();
  await using s = await start(host);
  const gone = host.attach('a.pdf', 'application/pdf', randomBytes(10));
  const longer = host.attach('b.pdf', 'application/pdf', randomBytes(10), { size: 9 });
  host.files.delete(gone.url);
  await s.send(dm([gone, longer]));
  const [got] = await claim(s);
  for (const f of got.fileAttachments) {
    const r = await download(s, f.filePath);
    assert.equal(r.status, 502);
    assert.ok(!r.body.toString().includes('SIGNEDLINK'));
  }
});

test('attachments e2e: a guest’s attachments and an old Worker behave as before', async () => {
  {
    const host = new Host();
    await using s = await start(host, { files: { enabled: true, allow_guests: true } });
    await s.send(inGuild([host.attach('a.pdf', 'application/pdf', randomBytes(9)), host.attach('a.png', 'image/png', PNG)], { author: { id: STRANGER_ID, username: 'x' } }));
    const [got] = await claim(s);
    assert.equal(got.trustScope, 'friend');
    assert.ok(!('fileAttachments' in got));
    assert.equal(got.content, note('看看', SKIPPED));
    assert.ok((await download(s, got.attachments[0].imagePath)).body.equals(PNG));
    assert.equal((await download(s, `/muse/attachment?id=${ID}&n=0`)).status, 404);
  }
  const host = new Host();
  await using s = await start(host, {}, { features: ['progress', 'image_proxy', 'friend_fallback', 'friend_collab', 'file_delivery'] });
  await s.send(dm([host.attach('a.pdf', 'application/pdf', randomBytes(9))]));
  const [got] = await claim(s);
  assert.ok(!('fileAttachments' in got));
  assert.equal(got.content, note('看看', '中繼的 Worker 版本太舊，還不能接收檔案，請重新部署'));
});

test('attachments e2e: the friend’s Muse never gets such a message, and `!協作` refuses attachments', async () => {
  const host = new Host();
  await using s = await start(host, { files: { enabled: true }, fallback: { enabled: true, allow_dm: true, friend_name: '小華' } });
  s.hub.friendWake();
  const pdf = () => host.attach('a.pdf', 'application/pdf', randomBytes(9));
  const offered = async () => ((await (await s.friend('POST', '/friend/claim', '{"max":5}')).json()) as any).messages.map((m: any) => m.messageId);
  await s.send(dm([pdf()]));
  await s.send(dm([], { id: ID2 }));
  s.tick(9 * 60_000);
  s.hub.friendWake();
  assert.deepEqual(await offered(), [ID2], 'only the one without a file');
  await s.say(inGuild([pdf()], { id: '776000000000000003', content: `<@${BOT_ID}> !協作 看看`, author: { id: OWNER_ID, username: 'o' } }));
  await s.until(() => channelTexts(s).some((t) => t.includes('`!協作` 目前只支援文字')), 'refused');
  assert.equal(s.inbox.length, 2);
  assert.equal(host.asked.length, 0);
});

test('attachments e2e: the Owner’s answer can be a file made from the attachment', async () => {
  const host = new Host();
  await using s = await start(host, { files: { enabled: true } });
  await s.send(dm([host.attach('原稿.txt', 'text/plain', Buffer.from('原稿內容'))]));
  const [got] = await claim(s);
  assert.ok(got.fileDelivery && got.fileAttachments);
  const source = (await download(s, got.fileAttachments[0].filePath)).body;
  assert.equal((await post(s, '/muse/progress', { source_message_id: ID, stage: 'making_file' })).status, 200);
  const up = (await (await s.muse('POST', `/muse/files?id=${ID}&name=out.txt`, source)).json()) as any;
  assert.equal((await post(s, '/muse/reply', { source_message_id: ID, files: [up.file_id] })).status, 200);
  s.kick();
  await s.until(() => s.store.getFileDelivery(ID)?.status === 'sent', 'delivered');
});
