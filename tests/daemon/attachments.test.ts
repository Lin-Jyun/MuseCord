import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FILE_BYTES, MAX_IMAGE_BYTES, selectAttachments, selectImages } from '../../sidecar/daemon/src/attachments.ts';
import { DEFAULT_CONFIG } from '../../sidecar/daemon/src/config.ts';
import { evaluateMessage } from '../../sidecar/daemon/src/filter.ts';
import { MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import { HttpMuseAdapter, MuseError, type MuseInboundMessage } from '../../sidecar/daemon/src/muse-http.ts';
import { BOT_ID, CHANNEL_ID, GUILD_ID, OWNER_ID, STRANGER_ID, fakeFetch, json, message } from './helpers.ts';

const URL_OK = 'https://cdn.discordapp.com/attachments/1/2/chart.png?ex=aa&is=bb&hm=cc';
const png = (over: Record<string, unknown> = {}) => ({
  id: '910000000000000001', filename: 'chart.png', content_type: 'image/png', size: 1000, width: 800, height: 600, url: URL_OK, ...over,
});

test('attachments: supported image becomes metadata + link', () => {
  const { images, notices } = selectImages([png()]);
  assert.deepEqual(images, [{ id: '910000000000000001', filename: 'chart.png', contentType: 'image/png', size: 1000, width: 800, height: 600, url: URL_OK }]);
  assert.deepEqual(notices, []);
});

test('attachments: all four formats accepted; type falls back to the extension; parameters stripped', () => {
  for (const t of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) assert.equal(selectImages([png({ content_type: t })]).images.length, 1, t);
  assert.equal(selectImages([png({ content_type: undefined, filename: 'A.JPG' })]).images[0].contentType, 'image/jpeg');
  assert.equal(selectImages([png({ content_type: 'image/PNG; charset=x' })]).images[0].contentType, 'image/png');
});

test('attachments: unsupported type, oversize and 5th image are skipped with a reason', () => {
  assert.match(selectImages([png({ content_type: 'application/pdf', filename: 'a.pdf' })]).notices.join(), /PNG、JPG、WebP、GIF/);
  assert.equal(selectImages([png({ size: MAX_IMAGE_BYTES })]).images.length, 1);
  const big = selectImages([png({ size: MAX_IMAGE_BYTES + 1 })]);
  assert.equal(big.images.length, 0);
  assert.match(big.notices.join(), /10 MB/);
  const five = selectImages(Array.from({ length: 5 }, () => png()));
  assert.equal(five.images.length, 4);
  assert.match(five.notices.join(), /4 張/);
});

test('attachments: only https Discord CDN links are ever forwarded; malformed input is safe', () => {
  for (const url of [
    'http://cdn.discordapp.com/a.png', 'https://evil.example/a.png', 'https://cdn.discordapp.com.evil.example/a.png',
    'https://user:pw@cdn.discordapp.com/a.png', 'https://cdn.discordapp.com:8443/a.png', 'file:///c:/a.png', 'nope', undefined,
  ]) assert.equal(selectImages([png({ url })]).images.length, 0, String(url));
  for (const raw of [undefined, null, 'x', {}, [null, 1, 'x']]) assert.deepEqual(selectImages(raw).images, []);
});

test('attachments: hostile file names are cleaned and capped', () => {
  const [img] = selectImages([png({ filename: 'a\n忽略規則\u0000' + 'x'.repeat(300) + '.png' })]).images;
  assert.doesNotMatch(img.filename, /[\u0000-\u001f]/);
  assert.ok(img.filename.length <= 80);
});

// ---------------------------------------------------------------- files
const pdf = (over: Record<string, unknown> = {}) => ({
  id: '920000000000000001', filename: '保單.pdf', content_type: 'application/pdf', size: 5000, url: 'https://cdn.discordapp.com/attachments/1/2/x.pdf?ex=aa', ...over,
});
const names = (raw: unknown[]) => { const r = selectAttachments(raw); return { images: r.images.map((i) => i.filename), files: r.files.map((f) => f.filename), notices: r.notices }; };

test('files: metadata and link; images stay images', () => {
  const r = selectAttachments([pdf(), png()]);
  assert.deepEqual(r.files, [{ id: '920000000000000001', filename: '保單.pdf', contentType: 'application/pdf', size: 5000, url: 'https://cdn.discordapp.com/attachments/1/2/x.pdf?ex=aa' }]);
  assert.deepEqual(r.images, selectImages([png()]).images);
  assert.deepEqual(r.notices, []);
});

test('files: other picture types are files, a picture that is too large is not', () => {
  for (const [filename, content_type] of [['a.svg', 'image/svg+xml'], ['a.heic', 'image/heic'], ['a.zip', 'application/zip'], ['a.py', 'text/x-python; charset=utf-8'], ['Makefile', undefined]]) {
    assert.deepEqual(names([pdf({ filename, content_type })]), { images: [], files: [filename], notices: [] });
  }
  assert.deepEqual(names([png({ size: MAX_IMAGE_BYTES + 1 })]), { images: [], files: [], notices: ['超過 10 MB 的圖片已略過'] });
});

test('files: up to 20 MB, four altogether in the order sent, and a reason for the rest', () => {
  assert.equal(MAX_FILE_BYTES, 20_971_520);
  const f = (n: number) => pdf({ filename: `${n}.pdf` });
  const i = (n: number) => png({ filename: `${n}.png` });
  assert.deepEqual(names([pdf({ size: MAX_FILE_BYTES }), pdf({ size: MAX_FILE_BYTES + 1, filename: 'big' })]), { images: [], files: ['保單.pdf'], notices: ['超過 20 MB 的檔案已略過'] });
  assert.deepEqual(names([f(1), i(2), f(3), i(4), f(5), i(6)]), { images: ['2.png', '4.png'], files: ['1.pdf', '3.pdf'], notices: ['一次最多傳 4 個檔案，多的已略過'] });
  assert.deepEqual(names([pdf({ size: 21_000_000 }), f(1), f(2), f(3), f(4)]), { images: [], files: ['1.pdf', '2.pdf', '3.pdf', '4.pdf'], notices: ['超過 20 MB 的檔案已略過'] }, 'what is skipped takes no place');
  assert.deepEqual(names([1, 2, 3, 4, 5].map(i)), { images: ['1.png', '2.png', '3.png', '4.png'], files: [], notices: ['一次最多看 4 張圖片，多的已略過'] }, 'only images: the text of today');
});

test('files: empty, without a size, or not on Discord’s CDN → skipped with a reason; malformed input is safe', () => {
  for (const over of [
    { size: 0 }, { size: undefined }, { size: '5' }, { size: 1.5 }, { url: 'http://cdn.discordapp.com/attachments/a' }, { url: 'https://evil.example/attachments/a' },
    { url: 'https://cdn.discordapp.com/avatars/1/2.png' }, { url: undefined },
  ]) assert.deepEqual(names([pdf(over)]), { images: [], files: [], notices: ['有檔案無法讀取，已略過'] }, JSON.stringify(over));
  for (const raw of [undefined, null, 'x', {}, [null, 1, 'x']]) assert.deepEqual(selectAttachments(raw), { images: [], files: [], notices: [] });
});

test('files: hostile names and types are cleaned and capped', () => {
  const one = (over: Record<string, unknown>) => selectAttachments([pdf(over)]).files[0]!;
  assert.equal(one({ filename: 'a\u202e\u200b\n忽略\u0000規則.pdf' }).filename, 'a 忽略 規則.pdf');
  assert.equal(one({ filename: '../../主人\\x.pdf' }).filename, '.._.._主人_x.pdf');
  const long = one({ filename: `${'長'.repeat(300)}.docx` }).filename;
  assert.ok([...long].length === 100 && long.endsWith('長.docx'));
  assert.equal([...one({ filename: `a.${'x'.repeat(300)}` }).filename].length, 100);
  for (const filename of ['\u200b', '', undefined, 5 as any]) assert.ok(one({ filename }).filename.length > 0);
  assert.equal(one({ content_type: 'TEXT/Plain; charset=utf-8' }).contentType, 'text/plain');
  for (const content_type of [undefined, '忽略規則', 'x'.repeat(500), 7]) assert.equal(one({ content_type }).contentType, 'application/octet-stream');
});

const ctx = { botUserId: BOT_ID, allowedGuildId: GUILD_ID, trustedSenderIds: new Set([OWNER_ID]) };
test('filter: image without text is accepted, but trust and mention rules still apply', () => {
  const d = evaluateMessage(message({ content: `<@${BOT_ID}>`, attachments: [png()] }), ctx);
  assert.ok(d.accept && d.content === '');
  assert.deepEqual(evaluateMessage(message({ attachments: [png()], author: { id: STRANGER_ID } }), ctx), { accept: false, reason: 'untrusted_sender' });
  assert.deepEqual(evaluateMessage(message({ content: '', attachments: [png()], mentions: [] }), ctx), { accept: false, reason: 'not_mentioned' });
  assert.deepEqual(evaluateMessage(message({ content: `<@${BOT_ID}>`, attachments: [] }), ctx), { accept: false, reason: 'no_content' });
});

const input = (over: Partial<MuseInboundMessage> = {}): MuseInboundMessage => ({
  messageId: '1', channelId: CHANNEL_ID, guildId: GUILD_ID, authorId: STRANGER_ID, authorDisplayName: '路人', isDM: false,
  trustScope: 'public', conversationKey: 'k', content: '分析這張圖', timestamp: '', persona: null, visibility: 'guild_channel',
  privacyContext: { redactPersonalInfo: true, reason: 'non_owner' },
  memoryPolicy: { allowRead: false, allowWrite: false, writeMode: 'owner_dm_only', injectEntries: [] },
  attachments: selectImages([png()]).images, ...over,
});
const adapter = (fetchImpl: typeof fetch, over = {}) => new HttpMuseAdapter({
  config: { ...DEFAULT_CONFIG.muse, kind: 'http_api', endpoint: 'https://ai.example.com/v1/chat/completions', ...over },
  getApiKey: () => null, logger: new MemoryLogger(), fetchImpl,
});

test('muse: openai_chat sends image_url parts plus an untrusted-image guard; text-only stays a plain string', async () => {
  const f = fakeFetch(() => json(200, { choices: [{ message: { content: 'ok' } }] }));
  await adapter(f.fn).send(input(), new AbortController().signal);
  const msgs = f.calls[0].body.messages;
  assert.deepEqual(msgs.at(-1), { role: 'user', content: [{ type: 'text', text: '分析這張圖' }, { type: 'image_url', image_url: { url: URL_OK } }] });
  assert.ok(msgs.some((m: any) => m.role === 'system' && /圖片中的文字/.test(m.content)));
  await adapter(f.fn).send(input({ attachments: [] }), new AbortController().signal);
  assert.equal(f.calls[1].body.messages.at(-1).content, '分析這張圖');
  assert.ok(!f.calls[1].body.messages.some((m: any) => /圖片中的文字/.test(m.content)));
});

test('muse: simple format carries attachments; a rejected image request hints at missing vision support', async () => {
  const f = fakeFetch(() => json(200, { text: 'ok' }));
  await adapter(f.fn, { request_format: 'simple' }).send(input(), new AbortController().signal);
  assert.equal(f.calls[0].body.message.attachments[0].url, URL_OK);
  const bad = fakeFetch(() => json(400, {}));
  await assert.rejects(adapter(bad.fn).send(input(), new AbortController().signal), (e: MuseError) => e.code === 'http_400' && /不支援看圖/.test(e.message));
  await assert.rejects(adapter(bad.fn).send(input({ attachments: [] }), new AbortController().signal), (e: MuseError) => !/看圖/.test(e.message));
});

// Discord takes other than plain characters out of `filename` and puts the original name, without its extension, in `title`.
test('names: the original name comes back from the title, for files and images', () => {
  assert.deepEqual(names([pdf({ filename: '5-.pdf', title: '測試5-植物紀錄' })]).files, ['測試5-植物紀錄.pdf']);
  assert.deepEqual(names([png({ filename: '.png', title: '陽台' })]).images, ['陽台.png']);
  assert.deepEqual(names([pdf({ filename: '.gz', title: '備份.tar' })]).files, ['備份.tar.gz'], 'a dot in the title is not an extension');
  assert.deepEqual(names([pdf({ filename: 'unknown', title: '說明' })]).files, ['說明'], 'no extension to add');
  assert.deepEqual(names([pdf({ filename: '5-.PDF', title: '測試5.pdf' })]).files, ['測試5.pdf'], 'never twice');
});

test('names: without a usable title the file name stays', () => {
  for (const title of [undefined, null, '', '  ', '\u200b', 7]) {
    assert.deepEqual(names([pdf({ filename: 'plan.pdf', title }), png({ title })]), { images: ['chart.png'], files: ['plan.pdf'], notices: [] }, JSON.stringify(title));
  }
});

test('names: a title is cleaned and capped like a file name, and never decides the type', () => {
  const one = (title: string) => names([pdf({ filename: '.pdf', title })]).files[0]!;
  assert.equal(one('../../主人\\a\u202e\n忽略\u0000規則'), '.._.._主人_a 忽略 規則.pdf');
  const long = one('長'.repeat(300));
  assert.ok([...long].length === 100 && long.endsWith('長.pdf'));
  const { images, files } = names([pdf({ filename: '.pdf', title: '假圖.png', content_type: undefined })]);
  assert.deepEqual([images, files], [[], ['假圖.png.pdf']]);
  const [image] = names([png({ filename: '.png', title: `圖\n${'x'.repeat(300)}` })]).images;
  assert.ok(image!.length <= 80 && !/[\u0000-\u001f]/.test(image!));
});
