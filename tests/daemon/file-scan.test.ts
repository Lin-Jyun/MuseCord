import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { HARD_FINDINGS, scanFiles } from '../../sidecar/daemon/src/file-scan.ts';
import { countPrivacy } from '../../sidecar/daemon/src/privacy.ts';
import { runScanProcess } from '../../sidecar/daemon/src/scan-process.ts';
import { scanBytes } from '../../sidecar/daemon/src/scan-worker.ts';
import { tmpDir } from './helpers.ts';
import * as fx from './scan-fixtures.ts';

const { ALL_FOUND, KEYWORD, LINES, SECRETS, xmlEscape: xmlText } = fx;
const KEYWORDS = [KEYWORD];
const MAIN = fileURLToPath(new URL('../../sidecar/daemon/src/main.ts', import.meta.url));
const scan = (name: string, data: Uint8Array | string, keywords: readonly string[] = KEYWORDS) =>
  scanBytes(name, typeof data === 'string' ? Buffer.from(data) : data, keywords);
const childProcesses = () => process.getActiveResourcesInfo().filter((r) => r === 'ProcessWrap').length;
/** Node releases the handle of an ended process a moment after its last event. */
const allGone = async () => {
  for (let i = 0; i < 100 && childProcesses(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(childProcesses(), 0, 'no process left');
};

/** Latin lines plus one Chinese line in a page that uses two fonts. */
const chinesePdf = (encoding: string, hex: (s: string) => string) => fx.pdfPage(
  `${fx.showLines(LINES.slice(0, -1).map(fx.latinHex))} BT /F2 12 Tf 50 500 Td <${hex(SECRETS.custom_keyword)}> Tj ET`,
  { resources: `/XObject << >> /Font << /F1 5 0 R /F2 6 0 R >>`, extra: [fx.cidFont(encoding, 'CNS1')] },
);

// ---------------------------------------------------------------- matching

test('countPrivacy counts every kind and says nothing about clean text', () => {
  assert.deepEqual(countPrivacy(LINES.join('\n'), KEYWORDS), ALL_FOUND);
  assert.deepEqual(countPrivacy(`${LINES.join('\n')}\n${LINES.join('\n')}`, KEYWORDS).pii_email, 2);
  assert.deepEqual(countPrivacy('週末行程\n09:30 集合', KEYWORDS), {});
  // One secret that two patterns describe is still one.
  assert.deepEqual(countPrivacy(`api_key = ${SECRETS.pii_secret}`, []), { pii_secret: 1 });
});

test('keywords ignore whitespace and line ends, everything else stays within a line', () => {
  assert.deepEqual(countPrivacy('測 試敏\n感\u200b詞', KEYWORDS), { custom_keyword: 1 });
  assert.deepEqual(countPrivacy('0912\n345\n678', []), {});
  assert.deepEqual(countPrivacy('4111 1111\n1111 1111', []), {});
  assert.deepEqual(countPrivacy('someone@example\n.com', []), {});
  assert.deepEqual(countPrivacy('x', ['x', ' ']), {}, 'keywords below two characters are ignored, as in chat');
});

test('phone numbers: decimals and short format numbers are none', async () => {
  assert.deepEqual(countPrivacy('45000.912345678', []), {});
  const attrs = (value: string) => scan('a.docx', fx.docx([], { body: `<w:p><w:x w:val="${value}"/></w:p>` }));
  assert.deepEqual(await attrs('08070000'), {});
  assert.deepEqual(await attrs('960648375'), {});
  assert.deepEqual(countPrivacy('912345678\n912 345 678\n總計 987654321', []), {}, 'nine digits without the leading zero');
  assert.deepEqual(await attrs('0912345678'), { pii_phone: 1 });
  assert.deepEqual(await attrs('tel:0912345678'), { pii_phone: 1 });
});

test('phone numbers as people write them', () => {
  for (const phone of [
    '02-2345-6789', '(02)2345-6789', '(02) 2345-6789', '02 2345 6789', '0223456789', '+886-2-2345-6789', '+886 2 2345 6789', '+886 (0)2 2345 6789',
    '037-123456', '037-123-456', '(037) 123456', '(04)2345-6789', '04-2345678', '049-2345678', '089-123456', '082-123456', '0836-12345', '02.2345.6789',
    '0912-345-678', '0912 345 678', '0912345678', '0912-345678', '(0912)345-678', '0912.345.678', '0912–345–678', '０９１２－３４５－６７８',
    '+886912345678', '+886-912-345-678', '+886 (0)912 345 678', '886912345678', '電話02-2345-6789轉12',
    '+1 415-555-2671', '+1 (415) 555-2671', '+81 3-1234-5678', '+852 9123 4567', '+14155552671',
  ]) assert.deepEqual(countPrivacy(phone, []), { pii_phone: 1 }, phone);
  for (const other of [
    '2026-08-12 09:30', '08/12/2026', '03.12.2026', '0.0223456789', '1,022,345,678', '0800-123-456', '02-29', '05 12 2026', '+25.0330+121.5654', '+8 2026-12-24',
    '+08:00', '+100 200 300', '+12,500', '+1 234', '00223456789', '20260223456789', '192.168.02.123', '3.0912.345.678.9',
  ]) assert.deepEqual(countPrivacy(other, []), {}, other);
});

test('keys as services and people write them', () => {
  const body = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (const key of [
    '-----BEGIN PRIVATE KEY-----', '-----BEGIN RSA PRIVATE KEY-----', '-----BEGIN PGP PRIVATE KEY BLOCK-----', `AIzaSy${body.slice(0, 33)}`, `sk_live_${body}`, `rk_test_${body}`,
    'glpat-abcdefghij1234567890', `hf_${body.slice(0, 34)}`, `npm_${body}`, `ya29.a0${body}`, `https://discord.com/api/webhooks/123456789012345678/${body}${body}`,
    `https://hooks.slack.com/services/T0123ABCD/B0123ABCD/${body.slice(0, 24)}`, 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY', 'password=Hunter2Hunter2', 'Password: "Hunter2Hunter2"',
    '密碼：abcd1234efgh', 'WiFi密碼：hotel2026', '密碼是Hunter2Hunter2', '密碼為 Hunter2Hunter2', '帳號 abc 密碼 Hunter2Hunter2', 'password is Hunter2Hunter2', 'pwd=Hunter2Hunter2',
    `xai-${body}`, '"api_key": "abcdefghijklmnop1234"', "'client_secret' : 'abcdefghijklmnop1234'", 'MY_API_KEY=abcdefghijklmnop', 'secret_key: abcdefghijklmnop1234', 'postgres://user:Sup3rSecret@db:5432/x',
    'sk-ant-api03-Ab_cd-Efgh1jklmn_opqrstuv-wx', 'sk-proj-abcdefghijklmnopqrstuv', 'sk-test-museKEY1234567890abcdef', ['MTIzNDU2Nzg5MDEyMzQ1Njc4OTA', 'GabcDE', `${body}AB`].join('.'),
  ]) assert.deepEqual(countPrivacy(key, []), { pii_secret: 1 }, key);
  for (const other of [
    'https://travel.example/sk-high-tatras-hiking-guide', 'https://example.com/pk-lahore-food-tour-2026', 'https://www.example.com/hotels/sk-bratislava-old-town-hotel',
    'https://cdn.example.net/a-very-long-image-file-name-here.small.compressed-version-for-mobile-devices.jpg', 'node_modules/@scope/some-package-name-that-is-long.config.development-configuration-file',
    'pwd=/home/user1/project', 'pwd: C:\\\\work\\\\project1', '密碼 https://example.com/reset2026', '密碼: 8-12characters', '密碼是由 8 個字元組成', 'password is required', 'xai-tools-for-everyone',
    'password: 至少 8 個字，包含英文和數字 A1', '密碼：8碼以上英數字混合', 'password = config.get("db1pass")', '-----BEGIN PUBLIC KEY-----', 'hf_hub_download', 'npm_config_registry', 'forgot password? https://example.com/reset2026',
  ]) assert.deepEqual(countPrivacy(other, []), {}, other);
});

test('Taiwan IDs: resident numbers and a dash after the letter', () => {
  for (const id of ['A123456789', 'a123456789', 'A-123456789', 'A800000014', 'Ａ１２３４５６７８９']) assert.deepEqual(countPrivacy(id, []), { pii_tw_id: 1 }, id);
  for (const other of ['A123456788', 'A800000015', 'A-123456788', 'A700000018', 'AA123456789', 'A1234567890']) assert.deepEqual(countPrivacy(other, []), {}, other);
});

test('look-alike radicals are the characters they stand for, in text and keywords', () => {
  assert.deepEqual(countPrivacy('\u2ec4門町 集合，王\u2ed1\u2ea0', ['西門町', '王長民']), { custom_keyword: 2 });
  assert.deepEqual(countPrivacy('西門町，尢巳兀', ['\u2ec4門町', '\u2e90\u2e92\u2e8e']), { custom_keyword: 2 });
  assert.deepEqual(countPrivacy('\u2f8f程 \u2f00', ['行程']), { custom_keyword: 1 }, 'Kangxi block');
});

test('identifiers and hashes hold no phone or card numbers', async () => {
  const guid = '{1B42FBC8-0261-E913-E11B-0442240978BA}';
  assert.deepEqual(countPrivacy(`${guid}\n1b42fbc8-0261-4111-8111-111111111111\nda39a3ee5e6b4b0d3255bfef95601890afd80709 c0223456789abcdef0912345678abcdef0123456`, []), {});
  assert.deepEqual(await scan('a.pptx', fx.pptx(['行程'], { extra: [{ name: 'ppt/x.xml', data: `<a id="${guid}"/>` }] })), {});
  assert.deepEqual(countPrivacy(`api_key=${guid.slice(1, -1)}`, []), { pii_secret: 1 }, 'a key that is a GUID is still a key');
});

test('card numbers: real prefixes, usual grouping, one separator', () => {
  for (const card of [
    '4111111111111111', '4111-1111-1111-1111', '5555 5555 5555 4444', '2223003122003222', '3782 822463 10005', '378282246310005',
    '6011111111111117', '3530111333300000', '30569309025904', '3056 930902 5904', '6200000000000005', '４１１１１１１１１１１１１１１１',
    '4111–1111–1111–1111', 'VISA4111111111111111', '4111 1111 1111 1111 12/28', '4111 1111 1111 1111 123',
  ]) assert.deepEqual(countPrivacy(card, []), { pii_card: 1 }, card);
  for (const other of [
    '4111111111111112', '4111 1111-1111 1111', '41 1111 1111 1111 11', '4111  1111  1111  1111', '0.4111111111111111', '4111111111111111.5',
    '1111 4111 1111 1111 1111 1111', '94111111111111111', '7111111111111111',
  ]) assert.equal(countPrivacy(other, []).pii_card, undefined, other);
});

test('card numbers next to an expiry date, but not in rows of four-digit numbers', () => {
  const card = SECRETS.pii_card;
  for (const line of [
    `${card} 2028/12`, `${card} 2028-12 123`, `${card} 1228`, `${card} 12/28 123`, `12/2028 ${card}`, `2026 ${card}`, `${card.replaceAll(' ', '-')}-2028`, `${card} 2028`,
    `sk-abcd1234 ${card}`, `${card}，效期2028`,
  ]) assert.equal(countPrivacy(line, []).pii_card, 1, line);
  for (const line of [
    `${card} 5555`, `7200 ${card}`, `2025 ${card} 2027`, `2025 2026 ${card}`, `${card} 1328`, `${card} 1999`,
    `2025 ${card}\n2026 4500 5200 6100 7200`, `2024 4500 5200 6100 7200\n2025 ${card}\n`, `${card} 2027\n4500 5200 6100 7300 2028`,
  ]) assert.equal(countPrivacy(line, []).pii_card, undefined, line);
  assert.equal(countPrivacy(`${card} 2028\n5555 5555 5555 4444 2029`, []).pii_card, 2, 'two cards');
});

test('number-heavy text has no card numbers', () => {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const digits = (n: number) => Array.from({ length: n }, () => rnd(10)).join('');
  const checked = (s: string) => s + ((10 - ([...s].reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10);
  const rows: string[] = [];
  for (let i = 0; i < 4000; i++) {
    const day = `${2020 + rnd(8)}-${String(1 + rnd(12)).padStart(2, '0')}-${String(1 + rnd(28)).padStart(2, '0')}`;
    rows.push(
      `<@${2 + rnd(5)}${digits(17)}>`, `${3 + rnd(3)}${digits(16)}`, `${day} ${day.replace(/-/g, '')}${digits(6)}`, String(1.6e12 + rnd(2e9) * 100),
      `NT$ ${1 + rnd(9)},${digits(3)},${digits(3)} ${rnd(9999)}.${digits(2)}`, `0.${digits(16)}`, `24.${digits(13)}, 121.${digits(13)}`,
      `${2015 + rnd(9)} ${2015 + rnd(9)} ${2015 + rnd(9)} ${2015 + rnd(9)}`, `09${digits(2)} ${digits(3)} ${digits(3)} 02 ${digits(4)} ${digits(4)}`,
      checked(`978${digits(9)}`), `978-${rnd(10)}-${digits(4)}-${digits(4)}-${rnd(10)}`, checked(`471${digits(9)}`), `35${digits(13)}`, `+886 9${digits(2)} ${digits(3)} ${digits(3)}`,
    );
  }
  assert.equal(countPrivacy(rows.join('\n'), []).pii_card, undefined);
});

// ---------------------------------------------------------------- every readable type

const READABLE: Record<string, (lines: readonly string[], author?: string) => Buffer> = {
  txt: (l) => Buffer.from(l.join('\n')),
  md: (l) => Buffer.from(`# 行程\n${l.map((x) => `- ${x}`).join('\n')}`),
  csv: (l) => Buffer.from(`\ufeff項目,內容\r\n${l.map((x, i) => `${i},"${x}"`).join('\r\n')}`),
  docx: (l, author) => fx.docx(l, { author }),
  xlsx: (l, author) => fx.xlsx(l.map((x) => ['項目', x, '120']), { author }),
  pptx: (l, author) => fx.pptx(l, { author }),
  pdf: (l, author) => fx.pdfPage(fx.showLines(l.map((x) => fx.latinHex([...x].every((c) => c < '\x80') ? x : 'plan'))), {
    trailer: '/Info 6 0 R',
    extra: [`<< /Title ${fx.pdfText('週末行程')} /Author ${fx.pdfText(author ?? l.find((x) => x.includes(KEYWORD)) ?? '行程小幫手')} >>`],
  }),
};

test('every readable type: all kinds are found in the body', async () => {
  for (const [ext, make] of Object.entries(READABLE)) assert.deepEqual(await scan(`a.${ext}`, make(LINES)), ALL_FOUND, ext);
});

test('every readable type: a clean file gives no findings', async () => {
  for (const [ext, make] of Object.entries(READABLE)) assert.deepEqual(await scan(`a.${ext}`, make(['Weekend plan', '09:30 A1', '1490'])), {}, ext);
  assert.deepEqual(await scan('a.pdf', fx.fixture('scan-zh-chrome-clean.pdf')), {}, 'card digits in four table columns are not a card');
  // Short Latin keywords that also occur inside words of the libraries' printer settings.
  for (const name of ['scan-python-docx.docx', 'scan-python-pptx.pptx']) assert.deepEqual(await scan(name, fx.fixture(name), [KEYWORD, 'lin', 'ken']), {}, name);
});

test('the author field is checked', async () => {
  for (const ext of ['docx', 'xlsx', 'pptx', 'pdf']) {
    assert.deepEqual(await scan(`a.${ext}`, READABLE[ext](['plan'], `王${KEYWORD}`)), { custom_keyword: 1 }, ext);
  }
});

test('text encodings: UTF-8, UTF-16 with BOM, Big5; anything else is unreadable', async () => {
  const text = LINES.join('\r\n');
  const le = Buffer.from(`\ufeff${text}`, 'utf16le');
  assert.deepEqual(await scan('a.txt', le), ALL_FOUND);
  assert.deepEqual(await scan('a.txt', Buffer.from(le).swap16()), ALL_FOUND);
  assert.deepEqual(await scan('a.csv', fx.big5Bytes(text)), ALL_FOUND);
  assert.deepEqual(await scan('a.txt', Buffer.from('abc\0def')), { unreadable: 1 });
  assert.deepEqual(await scan('a.txt', Buffer.from([0x41, 0xff, 0xff, 0x41])), { unreadable: 1 });
  // Simplified Chinese in GB2312 also decodes as Big5, but into rare characters no keyword would match.
  assert.deepEqual(await scan('a.txt', Buffer.from('d6dcc4a9d0d0b3ccb0b2c5c5c7ebd7bccab1bcafbacf', 'hex')), { unreadable: 1 });
});

test('other types: text when it decodes, otherwise unreadable', async () => {
  assert.deepEqual(await scan('a.py', LINES.join('\n')), ALL_FOUND);
  assert.deepEqual(await scan('Makefile', 'all: build'), {});
  assert.deepEqual(await scan('a.zip', fx.zip([{ name: 'a.txt', data: 'x' }])), { unreadable: 1 });
  assert.deepEqual(await scan('a.exe', Buffer.from('MZ\x90\0\x03\0', 'latin1')), { unreadable: 1 });
  assert.deepEqual(await scan('a.docm', fx.docx(['x'])), { unreadable: 1 });
});

// ---------------------------------------------------------------- Office

const run = (t: string) => `<w:r><w:rPr><w:b></w:b></w:rPr>\n  <w:t>${t}</w:t></w:r>`;

test('docx: words split across runs are joined, cells and paragraphs are not', async () => {
  const split = `<w:p>${run('09')}<w:proofErr w:type="x"/>${run('12-345')}<w:hyperlink>${run('-678')}</w:hyperlink></w:p>` +
    `<w:p>${run('A1234')}${run('56789')}</w:p><w:p>${run('4111 1111 ')}${run('1111 1111')}</w:p><w:p>${run('測試')}${run('敏感詞')}</w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: split })), { pii_phone: 1, pii_tw_id: 1, pii_card: 1, custom_keyword: 1 });
  const cells = `<w:tbl><w:tr>${['4111', '1111', '1111', '1111'].map((c) => `<w:tc><w:p>${run(c)}</w:p></w:tc>`).join('')}</w:tr></w:tbl><w:p>${run('0912')}</w:p><w:p>${run('345678')}</w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: cells })), {});
});

test('docx: header, comment, note, deleted text, custom XML and attributes are checked', async () => {
  const part = (name: string, body: string) => fx.docx(['行程'], { extra: [{ name, data: fx.wordPart(body) }] });
  for (const name of ['word/header1.xml', 'word/comments.xml', 'word/footnotes.xml', 'customXml/item1.xml', 'docProps/custom.xml']) {
    assert.deepEqual(await scan('a.docx', part(name, fx.wordP(SECRETS.custom_keyword))), { custom_keyword: 1 }, name);
  }
  const deleted = `<w:p>${run('王')}<w:del><w:r><w:delText>${KEYWORD}</w:delText></w:r></w:del>${run('小')}</w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: deleted })), { custom_keyword: 1 });
  const around = `<w:p>${run('測試')}<w:del><w:r><w:delText>的</w:delText></w:r></w:del>${run('敏感詞')}</w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: around })), { custom_keyword: 1 });
  const attrs = `<w:p><w:comment w:author="${KEYWORD}"/><wp:docPr descr='&#x6E2C;試敏感詞'/><a:link Target="mailto:someone@example.com"/></w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: attrs })), { custom_keyword: 2, pii_email: 1 });
});

test('attributes: a short Latin keyword matches words, not parts of format names', async () => {
  const noise = '<w:p><w:pPr w:val="baseline"/><w:lsdException w:name="Line Number"/></w:p>';
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: noise }), ['Lin']), {});
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: '<w:p><w:comment w:author="Amy Lin"/></w:p>' }), ['lin', 'amylin']), { custom_keyword: 2 });
});

test('xlsx: shared strings, hidden sheets, sheet names, comments; numbers in separate cells stay apart', async () => {
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['x']], { shared: `<si><r><t>測試</t></r><r><rPr><b/></rPr><t>敏感詞</t></r></si><si><t>someone@</t></si><si><t>example.com</t></si>` })), { custom_keyword: 1 });
  const hidden = { sheets: '<sheet name="a" sheetId="1"/><sheet name="b" sheetId="2" state="veryHidden"/>', extra: [{ name: 'xl/worksheets/sheet2.xml', data: fx.sheetPart([[SECRETS.pii_secret]]) }] };
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['x']], hidden)), { pii_secret: 1 });
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['x']], { sheets: `<sheet name="${KEYWORD}" sheetId="1"/>` })), { custom_keyword: 1 });
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['x']], { extra: [{ name: 'xl/comments1.xml', data: `<comments><text><t>${KEYWORD}</t></text></comments>` }] })), { custom_keyword: 1 });
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['4111', '1111', '1111', '1111'], ['0.4111111111111111', '45000', '1490']])), {});
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['4111111111111111']])), { pii_card: 1 });
});

test('xlsx: a mobile number that lost its leading 0 counts when it is the whole cell', async () => {
  const cells = (xml: string, more: { shared?: string; extra?: fx.ZipEntry[] } = {}) => scan('a.xlsx', fx.xlsx([['x']], {
    ...more, extra: [...(more.extra ?? []), { name: 'xl/worksheets/sheet2.xml', data: `<x:worksheet><x:sheetData><x:row>${xml}</x:row></x:sheetData></x:worksheet>` }],
  }));
  const one = { pii_phone: 1 };
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['王小明', '912345678'], ['李小華', '987654321']])), { pii_phone: 2 });
  assert.deepEqual(await cells('<x:c s="3"><x:v>912345678.0</x:v></x:c>'), one, 'written as a decimal');
  assert.deepEqual(await cells('<x:c><x:v>9.12345678E8</x:v></x:c>'), one, 'written with an exponent');
  assert.deepEqual(await cells('<x:c t="inlineStr"><x:is><x:t> 912345678 </x:t></x:is></x:c>'), one, 'as text');
  assert.deepEqual(await cells('<x:c t="s"><x:v>0</x:v></x:c>', { shared: '<si><r><t>912</t></r><r><t>345678</t></r></si>' }), one, 'as shared text');
  for (const value of ['812345678', '91234567', '9123456789', '912345678.5', '-912345678', '1912345678']) assert.deepEqual(await cells(`<x:c><x:v>${value}</x:v></x:c>`), {}, value);
  assert.deepEqual(await cells('<x:c t="s"><x:v>912345678</x:v></x:c>'), {}, 'the number of a shared text');
  assert.deepEqual(await cells('<x:c t="inlineStr"><x:is><x:t>order 912345678</x:t></x:is></x:c>'), {}, 'part of a text');
  assert.deepEqual(await cells('<x:c t="inlineStr"><x:is><x:t>order\n912345678</x:t></x:is></x:c>'), {}, 'one line of a text');
  assert.deepEqual(await cells('', { extra: [{ name: 'xl/charts/chart1.xml', data: '<c:chart><c:pt><c:v>912345678</c:v></c:pt></c:chart>' }] }), {}, 'chart');
  assert.deepEqual(await cells('<x:c><x:v>912345678</x:v></x:c><x:c t="inlineStr"><x:is><x:t>0912-345-678</x:t></x:is></x:c>'), { pii_phone: 2 }, 'added to the others');
  assert.deepEqual(await scan('a.docx', fx.docx(['912345678'])), {});
  assert.deepEqual(await scan('a.pptx', fx.pptx(['912345678'])), {});
  assert.deepEqual(await scan('a.pdf', READABLE.pdf(['912345678'])), {});
  // It only asks: a keyword or key is never made up from the missing 0.
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['912345678']]), ['0912345678']), one);
});

test('csv: the same, but only below a header that names a phone', async () => {
  const table = (header: string, sep = ',') => `${['姓名', header, '訂單'].join(sep)}\r\n${['王小明', '912345678', '987654321'].join(sep)}\r\n${['李小華', '"923456789"', '976543210'].join(sep)}\r\n`;
  for (const header of ['電話', '手機', '手機號碼', '聯絡方式', '"電話\n（手機）"', 'Phone', 'telephone', 'MOBILE', 'Tel', 'Tel.', 'home_tel', 'ＴＥＬ']) {
    assert.deepEqual(await scan('a.csv', table(header)), { pii_phone: 2 }, header);
  }
  for (const header of ['訂單編號', 'Hotel', 'Intel', 'automobile', 'id']) assert.deepEqual(await scan('a.csv', table(header)), {}, header);
  for (const sep of [';', '\t', '|']) assert.deepEqual(await scan('a.csv', table('電話', sep)), { pii_phone: 2 }, sep);
  assert.deepEqual(await scan('a.csv', fx.big5Bytes(table('電話'))), { pii_phone: 2 }, 'Big5');
  assert.deepEqual(await scan('a.csv', `\ufeff${table('電話')}`), { pii_phone: 2 }, 'BOM');
  assert.deepEqual(await scan('a.csv', `活動通訊錄,,\n\n${table('電話')}`), { pii_phone: 2 }, 'title above the header');
  assert.deepEqual(await scan('a.csv', '電話\n912345678\n923456789.0\n'), { pii_phone: 2 }, 'one column');
  assert.deepEqual(await scan('a.csv', '備註,電話\n"a, ""b""\n912345678",912345678'), { pii_phone: 1 }, 'quoted text stays one cell');
  assert.deepEqual(await scan('a.csv', '編號,備註\n912345678,請打電話\n923456789,手機\n'), {}, 'a phone word below the header');
  assert.deepEqual(await scan('a.csv', '電話,x\n0912345678,1\n912345678 分機 2,1\n'), { pii_phone: 1 }, 'the usual pattern is not counted twice');
  assert.deepEqual(await scan('a.txt', table('電話')), {}, 'not in other text files');
});

/** All ways to break an item over two lines: `space` marks breaks where a space was. */
function breaks(item: string, where: RegExp): Array<[string, string]> {
  return [...item.matchAll(where)].map((m) => {
    const at = m.index + m[0].length;
    return [item.slice(0, at).trimEnd(), item.slice(at)];
  });
}
/** Each item with the places where programs break it: at a space, after a hyphen, or, when a word fills the line, anywhere. */
const WRAPPED: Array<[string, string, RegExp]> = [
  ['pii_card', '4111 1111 1111 1111', / /g], ['pii_card', '4111-1111-1111-1111', /-/g], ['pii_card', '4111111111111111', /\d(?!$)/g],
  ['pii_secret', 'sk-live-ABCDEFGH1234567890xyz', /.(?!$)/g], ['pii_secret', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', /[a-z\d](?=.{3})/g], ['pii_secret', 'password: Hunter2Hunter2', / /g],
  ['pii_phone', '0912-345-678', /-/g], ['pii_phone', '0912 345 678', / /g], ['pii_phone', '(02) 2345-6789', /[ -]/g], ['pii_phone', '+886 912 345 678', / /g],
  ['pii_email', 'some.one@example-company.com', /[-.@]/g], ['pii_tw_id', 'A123456789', /\d(?!$)/g], ['custom_keyword', KEYWORD, /.(?!$)/g],
];

/** Lines of one paragraph, `step` points apart; `x` moves single lines. */
const pdfLines = (lines: string[], step = 14, x: number[] = []) =>
  `BT /F1 10 Tf ${lines.map((l, i) => `1 0 0 1 ${50 + (x[i] ?? 0)} ${700 - i * step} Tm <${fx.latinHex(l)}> Tj`).join(' ')} ET`;

test('wrapped lines: an item broken anywhere in a paragraph is found once, in every format', async () => {
  for (const [kind, item, where] of WRAPPED) {
    for (const [head, tail] of breaks(item, where)) {
      const lines = [`please note this here ${head}`, `${tail} and nothing else`];
      const hard = lines.map((l) => `<w:r><w:t xml:space="preserve">${l}</w:t></w:r>`).join('<w:r><w:br/></w:r>');
      const files: Record<string, Buffer | string> = {
        'a.txt': lines.join('\n'), 'a.md': lines.join('  \r\n'), 'quote.md': `> ${lines.join('\n> ')}`, 'a.docx': fx.docx([], { body: `<w:p>${hard}</w:p>` }),
        'a.pptx': fx.pptx([], { extra: [{ name: 'ppt/slides/slide2.xml', data: `<p:sld><a:p><a:r><a:t>${lines[0]}</a:t></a:r><a:br/><a:r><a:t>${lines[1]}</a:t></a:r></a:p></p:sld>` }] }),
        'a.xlsx': fx.xlsx([[lines.join('\n')]]),
      };
      if (kind !== 'custom_keyword') files['a.pdf'] = fx.pdfPage(pdfLines(lines));
      for (const [name, data] of Object.entries(files)) assert.deepEqual(await scan(name, data), { [kind]: 1 }, `${name}: ${head} | ${tail}`);
    }
  }
});

test('wrapped lines: narrow columns, several breaks, short lines', async () => {
  const pdfOf = (lines: string[]) => scan('a.pdf', fx.pdfPage(pdfLines(lines)));
  for (const read of [pdfOf, (lines: string[]) => scan('a.txt', lines.join('\n'))]) {
    assert.deepEqual(await read(['key sk-live-', 'ABCDEFGH1234', '567890xyz end']), { pii_secret: 1 });
    assert.deepEqual(await read(['card 4111', '1111 1111', '1111 end']), { pii_card: 1 });
    assert.deepEqual(await read(['0912-345-', '678 A12345', '6789']), { pii_phone: 1, pii_tw_id: 1 });
    assert.deepEqual(await read(['4111-1111-', '1111-1111']), { pii_card: 1 });
    assert.deepEqual(await read(['4111 1111 1111', '1111']), { pii_card: 1 }, 'alone in its cell');
    assert.deepEqual(await read(['4111111111', '111111']), { pii_card: 1 }, 'alone and without spaces');
    assert.deepEqual(await read(['0912-345-6', '78']), { pii_phone: 1 });
    assert.deepEqual(await read(['sk-live-ab', 'cdefghijkl', 'mnop1234']), { pii_secret: 1 });
    assert.deepEqual(await read(['sk-abcdefgh', 'ijklmnopqr', 'stuvwxyzab']), { pii_secret: 1 }, 'without any digit');
    assert.deepEqual(await read(['use api_key:', 'abcdefghijklmnop1234 here']), { pii_secret: 1 });
    assert.deepEqual(await read(['-----BEGIN PRIVATE', 'KEY----- 1']), { pii_secret: 1 });
    assert.deepEqual(await read(['someone.lo', 'ngname@exa', 'mple-compa', 'ny.com']), { pii_email: 1 });
  }
});

test('wrapped lines: whole items are not counted again', async () => {
  const lines = ['call 0912-345-678', '0923-456-789 or', `write to ${SECRETS.pii_email}`, `x.${SECRETS.pii_email} key ${SECRETS.pii_secret}`, `and ${SECRETS.pii_card}`, '5555 5555 5555 4444'];
  const once = { pii_phone: 2, pii_email: 2, pii_secret: 1, pii_card: 2 };
  assert.deepEqual(await scan('a.txt', lines.join('\n')), once);
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(pdfLines(lines))), once);
});

test('wrapped lines: lists, tables, columns and separate paragraphs stay apart', async () => {
  const card = ['4111 1111', '1111 1111'];
  const pdfOf = (lines: string[], step?: number, x?: number[]) => scan('a.pdf', fx.pdfPage(pdfLines(lines, step, x)));
  assert.deepEqual(await pdfOf([`paid ${card[0]}`, `${card[1]} units`], 40), {}, 'two paragraphs');
  assert.deepEqual(await pdfOf([`paid ${card[0]}`, `${card[1]} units`], 14, [0, 300]), {}, 'two columns');
  assert.deepEqual(await pdfOf([`paid ${card[0]}`, `${card[1]} units`], -14), {}, 'upwards');
  assert.deepEqual(await pdfOf([...card, ...card]), {}, 'list of numbers');
  const cells = (rows: string[][]) => `BT /F1 10 Tf ${rows.flatMap((r, y) => r.map((v, x) => `1 0 0 1 ${50 + x * 120} ${700 - y * 14} Tm (${v}) Tj`)).join(' ')} ET`;
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(cells([['Tea', card[0]], [card[1], 'x']]))), {}, 'end of a row and start of the next');
  for (const text of [
    [...card, ...card].join('\n'), '4111\n1111\n1111\n1111', '41111111\n11111111', `paid ${card[0]}\n\n${card[1]} units`, `- item ${card[0]}\n- ${card[1]}`, `a\t${card[0]}\n${card[1]}\tb`,
    `item   ${card[0]}\n${card[1]}   b`, `| a | ${card[0]} |\n| ${card[1]} | b |`, 'api_key:\n  description: the value', 'the bearer\nrepresentative signs', 'order 0912\n- 345678',
    'api_key:\n  description: the 2nd value', 'access_token =\nauthentication 2026', 'the bearer\nrepresentative signs in 2026', 'password:\n  required: true, 8 characters',
    'see https://example.com/sk-high-tatras-\nhiking-guide-for-everyone', 'it costs a\n123456789 or so', 'in 2025\n2026 2027 2028',
  ]) assert.deepEqual(await scan('a.txt', text), {}, text);
  assert.deepEqual(await scan('a.docx', fx.docx([`paid ${card[0]}`, `${card[1]} units`])), {}, 'Word paragraphs');
  assert.deepEqual(await scan('a.csv', `a,${card[0]}\n${card[1]},b\n`), {}, 'csv');
});

test('wrapped lines: over the end of a page', async () => {
  const pages = (last: string, first: string) => fx.pdf([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', fx.stream(pdfLines(['a first line', last])), fx.HELVETICA,
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>', fx.stream(pdfLines([first, 'a last line'])),
  ]);
  assert.deepEqual(await scan('a.pdf', pages('paid with 4111 1111', '1111 1111 today')), { pii_card: 1 });
  assert.deepEqual(await scan('a.pdf', pages('call 0912-345-', '678 today')), { pii_phone: 1 });
  assert.deepEqual(await scan('a.pdf', pages('4111 1111', '1111 1111')), {}, 'numbers only: a table');
});

test('wrapped lines: random lists, tables and timetables give nothing new', async () => {
  let seed = 11;
  const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const digits = (n: number) => String(1 + rnd(9)) + Array.from({ length: n - 1 }, () => rnd(10)).join('');
  const time = () => `${String(rnd(24)).padStart(2, '0')}:${String(rnd(60)).padStart(2, '0')}`;
  const makers: Record<string, () => string> = {
    four: () => Array.from({ length: 1 + rnd(3) }, () => digits(4)).join(' '), eight: () => digits(8), six: () => `${digits(6)} ${digits(6)}`, mixed: () => digits(3 + rnd(10)),
    labelled: () => `item ${digits(4)} ${digits(4)}`, times: () => `${time()} ${time()} train ${digits(3)}`, dates: () => `2026-${String(1 + rnd(12)).padStart(2, '0')}-${String(1 + rnd(28)).padStart(2, '0')} ${digits(5)}`,
    hashes: () => Array.from({ length: 40 }, () => rnd(16).toString(16)).join(''), guids: () => [8, 4, 4, 4, 12].map((n) => Array.from({ length: n }, () => rnd(16).toString(16)).join('')).join('-'),
    prices: () => `${rnd(90)},${digits(3)} ${digits(4)}.50`, ids: () => digits(18), quarters: () => `${2015 + rnd(12)} ${digits(4)} ${digits(4)} ${digits(4)} ${digits(4)}`, trailing: () => `${digits(4)} sold, now ${digits(4)}`,
  };
  for (const [name, make] of Object.entries(makers)) {
    const lines = Array.from({ length: 3000 }, make);
    const own = countPrivacy(lines.join('\n'), []);
    assert.deepEqual(await scan('a.txt', lines.join('\n')), own, `${name}, txt`);
    assert.equal(own.pii_card, undefined, `${name}: rows with a year`);
    const page = lines.slice(0, 600).map((l, i) => `1 0 0 1 50 ${9000 - i * 14} Tm (${l}) Tj`).join(' ');
    assert.deepEqual(await scan('a.pdf', fx.pdfPage(`BT /F1 10 Tf ${page} ET`)), countPrivacy(lines.slice(0, 600).join('\n'), []), `${name}, pdf`);
  }
});

test('pptx: speaker notes are checked', async () => {
  const notes = [{ name: 'ppt/notesSlides/notesSlide1.xml', data: fx.slidePart([SECRETS.pii_phone]) }];
  assert.deepEqual(await scan('a.pptx', fx.pptx(['行程'], { extra: notes })), { pii_phone: 1 });
});

test('Office: pictures, sound, printer settings, macros and embedded files', async () => {
  const withPart = (name: string, data: Buffer | string) => fx.docx(['行程'], { extra: [{ name, data }] });
  assert.deepEqual(await scan('a.docx', withPart('word/media/image1.png', fx.png())), { images_inside: 1 });
  assert.deepEqual(await scan('a.docx', withPart('word/media/image1.jpeg', fx.jpeg({ exif: fx.exif({}, 'position') }))), { images_inside: 1, gps: 1 });
  const tif = fx.tiff(fx.exif({ 0x13b: KEYWORD }, 'position'), 1 << 20);
  assert.deepEqual(await scan('a.docx', withPart('word/media/image1.tif', tif)), { images_inside: 1, gps: 1, custom_keyword: 1 });
  assert.deepEqual(await scan('a.docx', withPart('word/media/media1.mp4', fx.mp4())), { media: 1 });
  assert.deepEqual(await scan('a.docx', withPart('word/printerSettings/printerSettings1.bin', Buffer.from('\0\0印表機', 'utf16le'))), {});
  assert.deepEqual(await scan('a.docx', withPart('word/printerSettings/printerSettings1.bin', Buffer.from(`\0\0${KEYWORD}`, 'utf16le'))), { custom_keyword: 1 });
  for (const name of ['word/vbaProject.bin', 'word/embeddings/oleObject1.bin', 'word/embeddings/Sheet1.xlsx', 'word/afchunk.mht', 'word/unknown.dat', 'word/embeddings/a.xml']) {
    assert.deepEqual(await scan('a.docx', withPart(name, 'x')), { unreadable: 1 }, name);
  }
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { contentTypes: '<Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/>' })), { unreadable: 1 });
  // What was readable still counts.
  assert.deepEqual(await scan('a.docx', fx.docx([SECRETS.pii_secret], { extra: [{ name: 'word/vbaProject.bin', data: 'x' }] })), { unreadable: 1, pii_secret: 1 });
});

test('Office: content from elsewhere is unreadable, plain links are not', async () => {
  const withRel = (type: string, target: string, mode?: string) => fx.docx(['行程'], { extra: [{ name: 'word/_rels/document.xml.rels', data: fx.rels(type, target, mode) }] });
  assert.deepEqual(await scan('a.docx', withRel('hyperlink', 'https://example.com/')), {});
  assert.deepEqual(await scan('a.docx', withRel('image', 'media/image1.png', 'Internal')), {});
  for (const type of ['attachedTemplate', 'image', 'oleObject', 'frame', 'externalLinkPath', 'video']) {
    assert.deepEqual(await scan('a.docx', withRel(type, 'https://example.com/x')), { unreadable: 1 }, type);
  }
  const formula = (f: string) => scan('a.xlsx', fx.xlsx([['x']], { extra: [{ name: 'xl/worksheets/sheet2.xml', data: `<worksheet><c><f>${f}</f><v>1</v></c></worksheet>` }] }));
  for (const f of ['_xlfn.WEBSERVICE("https://example.com/")', '1+_xlfn.IMAGE( "https://example.com/a.png")', 'RTD("a",,"b")', "cmd|'/c calc'!A1", "'https://example.com/[a.xlsx]S'!A1"]) {
    assert.deepEqual(await formula(f), { unreadable: 1 }, f);
  }
  for (const f of ['SUM(A1:A9)', 'HYPERLINK("https://example.com/","x")', 'VLOOKUP(A1,Table1[Name],2)']) assert.deepEqual(await formula(f), {}, f);
  assert.deepEqual(await scan('a.xlsx', fx.xlsx([['WEBSERVICE( is a function']])), {}, 'as text');
  // Quotation marks in a sheet name, or a text over two lines, must not hide what follows.
  for (const f of ['"a\nb"&_xlfn.WEBSERVICE("https://example.com/")', "'a\"b'!A1&_xlfn.WEBSERVICE(\"https://example.com/\")&'a\"b'!A1", '"a\nb"&cmd|\'/c calc\'!A1&"c"', "'a\"b'!A1&cmd|'/c calc'!A1&'a\"b'!A1"]) {
    assert.deepEqual(await formula(xmlText(f)), { unreadable: 1 }, f);
  }
  for (const f of ['A2&"|"&Sheet!B2', '"a|b"&\'My Sheet\'!B2', 'Database!A1', 'Import!A1*2', 'SUM(Table1[Unit.Price])+Sheet!B2', 'INDIRECT("Sheet1!A"&B1)', 'Link!B2']) assert.deepEqual(await formula(xmlText(f)), {}, f);
  for (const f of ['cmd|\'/c calc\'!A1', 'MSEXCEL|\'x\'!y', 'Excel|Sheet!R1C1', 'INDIRECT("\'https://example.com/[a.xlsx]S\'!A1")', "'[a.xls]S'!A1", "'\\\\\\\\host\\\\s\\\\a.xlsx'!Name"]) assert.deepEqual(await formula(xmlText(f)), { unreadable: 1 }, f);
  const withPart = (name: string, data: string) => scan('a.xlsx', fx.xlsx([['x']], { extra: [{ name, data }] }));
  assert.deepEqual(await withPart('xl/connections.xml', '<connections><connection id="1"><webPr url="https://example.com/"/></connection></connections>'), { unreadable: 1 });
  assert.deepEqual(await withPart('xl/queryTables/queryTable1.xml', '<queryTable connectionId="1"/>'), { unreadable: 1 });
  assert.deepEqual(await withPart('customXml/item1.xml', '<DataMashup xmlns="http://schemas.microsoft.com/DataMashup">AAAA</DataMashup>'), { unreadable: 1 }, 'Power Query');
  assert.deepEqual(await withPart('xl/pivotCache/pivotCacheDefinition1.xml', '<pivotCacheDefinition><cacheSource type="external" connectionId="1"/></pivotCacheDefinition>'), { unreadable: 1 });
  assert.deepEqual(await withPart('xl/pivotCache/pivotCacheDefinition1.xml', '<pivotCacheDefinition><cacheSource type="worksheet"/></pivotCacheDefinition>'), {});
  assert.deepEqual(await withPart('xl/externalLinks/externalLink1.xml', '<externalLink><ddeLink ddeService="a" ddeTopic="b"/></externalLink>'), { unreadable: 1 });
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/webextensions/webextension1.xml', data: '<we:webextension/>' }] })), { unreadable: 1 }, 'add-in');
  const field = (code: string) => scan('a.docx', fx.docx([], { body: `<w:p>${[code.slice(0, 8), code.slice(8)].map((c) => `<w:r><w:instrText>${c}</w:instrText></w:r>`).join('')}</w:p>` }));
  for (const f of [' INCLUDEPICTURE "https://example.com/a.png"', ' INCLUDETEXT "x"', ' DDEAUTO x y', ' LINK Excel.Sheet.12 "x"']) assert.deepEqual(await field(f), { unreadable: 1 }, f);
  for (const f of [' HYPERLINK "https://example.com/"', ' PAGE ', ' TOC \\o "1-3"']) assert.deepEqual(await field(f), {}, f);
});

test('docx: a text box after digits, and characters written as symbols', async () => {
  const box = `<w:p>${run('Tel 20')}<w:r><w:pict><v:textbox><w:txbxContent><w:p>${run('0912-345-678')}</w:p></w:txbxContent></v:textbox></w:pict></w:r></w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: box })), { pii_phone: 1 });
  const symbols = (font: string, text: string) => `<w:p>${[...text].map((ch) => `<w:r><w:sym w:font="${font}" w:char="${ch.charCodeAt(0).toString(16).padStart(4, '0')}"/></w:r>`).join('')}</w:p>`;
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: symbols('Arial', '0912-345-678') })), { pii_phone: 1 });
  assert.deepEqual(await scan('a.docx', fx.docx([], { body: `<w:p><w:r><w:sym w:font="Wingdings" w:char="006F"/></w:r>${run('A123456789')}</w:p>` })), { pii_tw_id: 1 }, 'a tick box is no letter');
});

test('Office: damaged, encrypted and hostile packages are unreadable', async () => {
  const good = fx.docx(['行程']);
  assert.deepEqual(await scan('a.docx', good.subarray(0, good.length - 30)), { unreadable: 1 }, 'truncated');
  assert.deepEqual(await scan('a.docx', Buffer.from('d0cf11e0a1b11ae1'.padEnd(1024, '0'), 'hex')), { unreadable: 1 }, 'password protected');
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/a.xml', data: '<a/>', flags: 1 }] })), { unreadable: 1 }, 'encrypted entry');
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/document.xml', data: '<a/>' }] })), { unreadable: 1 }, 'two parts with one name');
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/a.xml', data: '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>' }] })), { unreadable: 1 }, 'entities');
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/a.xml', data: '<a><b' }] })), { unreadable: 1 }, 'broken XML');
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/a.xml', data: Buffer.alloc(60 << 20, 32) }] })), { unreadable: 1 }, 'zip bomb');
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/a.xml', data: Buffer.alloc(60 << 20, 32), claimedSize: 10 }] })), { unreadable: 1 }, 'zip bomb that lies');
  const half = Buffer.alloc(30 << 20, 32);
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: [{ name: 'word/a.xml', data: half }, { name: 'word/b.xml', data: half }] })), { unreadable: 1 }, 'limit is per file');
  const many = Array.from({ length: 100_000 }, (_, i) => ({ name: `word/${i}.xml`, data: '', store: true }));
  assert.deepEqual(await scan('a.docx', fx.docx(['x'], { extra: many })), { unreadable: 1 }, '100 000 entries');
});

test('the content must fit the extension', async () => {
  const kinds: Record<string, Buffer> = {
    docx: fx.docx(['x']), xlsx: fx.xlsx([['x']]), pptx: fx.pptx(['x']), pdf: READABLE.pdf(['x']),
    png: fx.png(), jpg: fx.jpeg(), webp: fx.webp(), gif: fx.gif(), mp3: fx.mp3(), wav: fx.wav(), mp4: fx.mp4(), txt: Buffer.from('plain'),
  };
  for (const [ext, data] of Object.entries(kinds)) {
    const next = Object.keys(kinds)[(Object.keys(kinds).indexOf(ext) + 1) % 12];
    assert.deepEqual(await scan(`a.${next}`, data), { unreadable: 1 }, `${ext} named ${next}`);
  }
  assert.deepEqual(await scan('A.JPEG', kinds.jpg), { media: 1 });
  assert.deepEqual(await scan('a.pdf.txt', kinds.pdf), { unreadable: 1 });
});

// ---------------------------------------------------------------- PDF

test('Chinese PDFs from Chrome and MuPDF, and with predefined encodings only', async () => {
  assert.deepEqual(await scan('a.pdf', fx.fixture('scan-zh-chrome.pdf')), ALL_FOUND, 'Chrome');
  assert.deepEqual(await scan('a.pdf', fx.fixture('scan-zh-mupdf.pdf')), ALL_FOUND, 'MuPDF, no embedded map');
  assert.deepEqual(await scan('a.pdf', chinesePdf('ETen-B5-H', (s) => fx.big5Bytes(s).toString('hex'))), ALL_FOUND, 'Big5');
  assert.deepEqual(await scan('a.pdf', chinesePdf('Identity-H', fx.cns1Hex)), ALL_FOUND, 'character collection only');
});

test('PDF: Unicode codes with the wrong character collection, as reportlab writes MSung-Light', async () => {
  const hex = (s: string) => Buffer.from(s, 'utf16le').swap16().toString('hex');
  assert.deepEqual(await scan('a.pdf', chinesePdf('UniGB-UCS2-H', hex)), ALL_FOUND);
});

test('PDF: the name of the program that made it is no place for a short keyword to match', async () => {
  const made = (info: string) => fx.pdfPage('BT /F1 12 Tf 50 700 Td (plan) Tj ET', { trailer: '/Info 6 0 R', extra: [`<< ${info} >>`] });
  assert.deepEqual(await scan('a.pdf', made('/Producer (Matplotlib pdf backend v3)'), ['ken']), {});
  assert.deepEqual(await scan('a.pdf', made('/Author (kenneth)'), ['ken']), { custom_keyword: 1 });
});

test('PDF: fonts that do not say which characters they draw are unreadable', async () => {
  // Glyph numbers as TrueType fonts have them: space 3, digits from 19, capitals from 36.
  const glyphs = [...'CALL 0912'].map((c) => (c === ' ' ? 3 : c.charCodeAt(0) - 29).toString(16).padStart(4, '0')).join('');
  const page = (content: string) => fx.pdfPage(content, { resources: '/Font << /F1 5 0 R /F2 6 0 R >>', extra: [fx.cidFont('Identity-H', 'Identity')] });
  assert.deepEqual(await scan('a.pdf', page(`BT /F2 12 Tf 50 700 Td <${glyphs}> Tj ET`)), { unreadable: 1 });
  assert.deepEqual(await scan('a.pdf', page(`BT /F1 12 Tf 50 700 Td (A long readable paragraph) Tj /F2 12 Tf 0 -20 Td <${glyphs}> Tj ET`)), { unreadable: 1 });
  assert.deepEqual(await scan('a.pdf', page('BT /F1 12 Tf 50 700 Td (List) Tj /F2 12 Tf 0 -20 Td <0003> Tj <0003> Tj ET')), {}, 'one bullet sign is fine');
});

test('PDF: annotations, form fields, bookmarks, information and XMP are checked', async () => {
  const body = 'BT /F1 12 Tf 50 700 Td (plan) Tj ET';
  const at = '/Rect [10 10 100 30]';
  const kw = fx.pdfText(KEYWORD);
  const cases: Record<string, Buffer> = {
    note: fx.pdfPage(body, { page: `/Annots [<< /Type /Annot /Subtype /Text ${at} /Contents ${kw} >>]` }),
    link: fx.pdfPage(body, { page: `/Annots [<< /Type /Annot /Subtype /Link ${at} /A << /S /URI /URI (https://example.com/${encodeURIComponent('x')}?q=${KEYWORD.length}) >> /Contents ${kw} >>]` }),
    field: fx.pdfPage(body, { page: '/Annots [6 0 R]', catalog: '/AcroForm << /Fields [6 0 R] >>', extra: [`<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V ${kw} ${at} >>`] }),
    bookmark: fx.pdfPage(body, { catalog: '/Outlines 6 0 R', extra: ['<< /Type /Outlines /First 7 0 R /Last 7 0 R /Count 1 >>', `<< /Title ${kw} /Parent 6 0 R >>`] }),
    custom: fx.pdfPage(body, { trailer: '/Info 6 0 R', extra: [`<< /Company ${kw} >>`] }),
    xmp: fx.pdfPage(body, { catalog: '/Metadata 6 0 R', extra: [fx.stream(Buffer.from(fx.xmp(KEYWORD)), '/Type /Metadata /Subtype /XML')] }),
    xmpAttribute: fx.pdfPage(body, { catalog: '/Metadata 6 0 R', extra: [fx.stream(Buffer.from(fx.xmp('x', `pdf:Author="${KEYWORD}"`)), '/Type /Metadata /Subtype /XML')] }),
  };
  for (const [name, data] of Object.entries(cases)) {
    const found = await scan('a.pdf', data);
    assert.deepEqual(found, { custom_keyword: 1 }, name);
  }
  // Written by people, so a short Latin keyword counts inside a word too; the word "Link" is not theirs.
  const note = (text: string) => fx.pdfPage(body, { page: `/Annots [<< /Type /Annot /Subtype /Link ${at} /A << /S /URI /URI (https://example.com/) >> /Contents (${text}) >>]` });
  assert.deepEqual(await scan('a.pdf', note('linchen'), ['lin']), { custom_keyword: 1 });
  assert.deepEqual(await scan('a.pdf', note('plan'), ['lin']), {});
  const nowhere = fx.pdfPage(body, { catalog: '/AcroForm << /Fields [6 0 R] >>', extra: [`<< /FT /Tx /T (name) /V ${kw} >>`] });
  assert.deepEqual(await scan('a.pdf', nowhere), { unreadable: 1 }, 'a field that is on no page');
  const mail = fx.pdfPage(body, { page: `/Annots [<< /Type /Annot /Subtype /Link ${at} /A << /S /URI /URI (mailto:someone@example.com) >> >>]` });
  assert.ok((await scan('a.pdf', mail)).pii_email);
});

const image = (dict = '') => fx.stream(Buffer.alloc(3), `/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB ${dict}`);

test('PDF: pictures, scanned pages, embedded files', async () => {
  const text = 'BT /F1 12 Tf 50 700 Td (plan) Tj ET';
  const withImage = (content: string) => fx.pdfPage(content, { resources: '/XObject << /I 6 0 R >>', extra: [image()] });
  assert.deepEqual(await scan('a.pdf', withImage(`${text} q 100 0 0 100 0 0 cm /I Do Q`)), { images_inside: 1 });
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(`${text} q 9 0 0 9 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /RGB ID abc EI Q`)), { images_inside: 1 }, 'inline');
  assert.deepEqual(await scan('a.pdf', withImage('q 100 0 0 100 0 0 cm /I Do Q')), { images_inside: 1, unreadable: 1 }, 'scan');
  assert.deepEqual(await scan('a.pdf', fx.pdfPage('10 10 m 90 90 l 20 80 l f')), { unreadable: 1 }, 'letters drawn as shapes');
  assert.deepEqual(await scan('a.pdf', fx.pdfPage('')), {}, 'empty page');
  const twoPages = fx.pdf([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 /MediaBox [0 0 595 842] >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /I 6 0 R >> >> >>',
    fx.stream(`${text} q 9 0 0 9 0 0 cm /I Do Q`), fx.HELVETICA, image(), '<< /Type /Page /Parent 2 0 R >>',
  ]);
  assert.deepEqual(await scan('a.pdf', twoPages), { images_inside: 1 }, 'an empty page after one with a picture');
  const file = [fx.stream('secret', '/Type /EmbeddedFile'), '<< /Type /Filespec /F (a.txt) /EF << /F 6 0 R >> >>'];
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(text, { catalog: '/Names << /EmbeddedFiles << /Names [(a.txt) 7 0 R] >> >>', extra: file })), { unreadable: 1 });
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(text, { page: '/Annots [<< /Type /Annot /Subtype /FileAttachment /Rect [1 1 9 9] /FS 7 0 R >>]', extra: file })), { unreadable: 1 });
});

test('PDF: text outside the visible page is found, and text on it is not counted twice', async () => {
  const line = `BT /F1 12 Tf 50 700 Td (plan) Tj 0 -20 Td (${SECRETS.pii_secret}) Tj ET`;
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(line)), { pii_secret: 1 });
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(line, { page: '/CropBox [0 690 595 842]' })), { pii_secret: 1 }, 'cropped away');
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(line.replace('0 -20 Td', '900 0 Td'))), { pii_secret: 1 }, 'beside the page');
});

test('PDF: letter-spaced text and one digit per box are read as words', async () => {
  const lines = [SECRETS.pii_secret, SECRETS.pii_phone, SECRETS.pii_tw_id, SECRETS.pii_card];
  const found = { pii_secret: 1, pii_phone: 1, pii_tw_id: 1, pii_card: 1 };
  for (const spacing of [0, 0.5, 1, 1.25, 1.5, 2, 3, 5]) {
    const body = `BT /F1 10 Tf ${spacing} Tc 50 700 Td ${lines.map((l) => `(${l}) Tj 0 -20 Td`).join(' ')} ET`;
    assert.deepEqual(await scan('a.pdf', fx.pdfPage(body)), found, `character spacing ${spacing / 10} em`);
    const kerned = `BT /F1 10 Tf 50 700 Td ${lines.map((l) => `[${[...l].map((ch) => `(${ch}) ${-spacing * 100}`).join(' ')}] TJ 0 -20 Td`).join(' ')} ET`;
    assert.deepEqual(await scan('a.pdf', fx.pdfPage(kerned)), found, `adjusted by ${spacing / 10} em`);
  }
  for (const gap of [0.3, 0.8, 1.5, 2.5]) assert.deepEqual(await scan('a.pdf', fx.pdfPage(fx.boxes('0912345678', gap))), { pii_phone: 1 }, `boxes ${gap} em apart`);
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(fx.boxes('0912345678', 0.8).replace('BT', '0 1 -1 0 500 0 cm BT'))), { pii_phone: 1 }, 'turned');
});

test('PDF: numbers in table columns and lists stay apart', async () => {
  const row = (cells: string[], step: number, y: number) => cells.map((v, i) => `1 0 0 1 ${50 + i * step} ${y} Tm (${v}) Tj`).join(' ');
  const table = `BT /F1 10 Tf ${row(['4111', '1111', '1111', '1111'], 40, 700)} ${row(['09', '12', '34', '56', '78'], 30, 660)} ${row(['0', '9', '12', '3', '45', '6', '78'], 25, 640)} ET`;
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(table)), {});
  // Justified text has gaps as wide as those between columns; a phone number is worth asking about.
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(`BT /F1 10 Tf ${row(['0912', '345', '678'], 45, 680)} ET`)), { pii_phone: 1 });
  assert.deepEqual(await scan('a.pdf', fx.pdfPage('BT /F1 10 Tf 50 700 Td (09 12 34 56 78) Tj 0 -20 Td (1 2 3 4 5 6 7 8 9 10 11 12) Tj ET')), {});
});

test('PDF: a grid of single digits is no number, boxes of a form are', async () => {
  const grid = (rows: string[], step = 14) => `BT /F1 10 Tf ${rows.flatMap((r, y) => [...r].map((v, x) => `1 0 0 1 ${50 + x * step} ${700 - y * 14} Tm (${v}) Tj`)).join(' ')} ET`;
  for (const step of [8, 9, 14]) assert.deepEqual(await scan('a.pdf', fx.pdfPage(grid(Array.from({ length: 12 }, (_, i) => (i % 2 ? '4111111111111111' : '5555555555554444')), step))), {}, `cells of ${step / 10} em`);
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(grid(['4111111111111111'], 8))), { pii_card: 1 }, 'one spaced number');
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(grid(['0912345678', '0923456789', '0934567890']))), { pii_phone: 3 });
});

const form = (content: string, extra = '') => fx.stream(content, `/Type /XObject /Subtype /Form /BBox [0 0 300 50] /Resources << /Font << /F1 5 0 R >> ${extra} >>`);

test('PDF: text drawn by stamps, shapes, patterns and masks is found', async () => {
  const plan = 'BT /F1 12 Tf 50 700 Td (plan) Tj ET';
  const drawn = `BT /F1 12 Tf 5 5 Td (${SECRETS.pii_secret}) Tj ET`;
  const annotated = (subtype: string, content: string, more = '') => fx.pdfPage(plan, {
    page: '/Annots [6 0 R]', extra: [`<< /Type /Annot /Subtype /${subtype} /Rect [50 200 350 250] ${more || '/F 4'} /AP << /N 7 0 R >> >>`, form(content)],
  });
  for (const subtype of ['Stamp', 'Watermark', 'Square', 'FreeText', 'Foo']) {
    const found = await scan('a.pdf', annotated(subtype, drawn));
    assert.ok(found.pii_secret || found.unreadable, subtype);
  }
  assert.deepEqual(await scan('a.pdf', annotated('Stamp', drawn)), { pii_secret: 1 });
  assert.deepEqual(await scan('a.pdf', annotated('Highlight', '1 1 0 rg 0 0 300 50 re f', '/F 4 /QuadPoints [50 250 350 250 50 200 350 200]')), {}, 'only a colour');
  assert.deepEqual(await scan('a.pdf', annotated('Stamp', drawn, '/F 2')), { unreadable: 1 }, 'hidden, so pdf.js does not read it');
  const pattern = fx.stream(drawn, '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 300 50] /XStep 300 /YStep 50 /Resources << /Font << /F1 5 0 R >> >>');
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(`${plan} /Pattern cs /P1 scn 50 300 400 100 re f`, { resources: '/Pattern << /P1 6 0 R >>', extra: [pattern] })), { pii_secret: 1 });
});

test('PDF: errors pdf.js does not report are unreadable', async () => {
  const none = fx.pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 0 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>']);
  assert.deepEqual(await scan('a.pdf', none), { unreadable: 1 }, 'claims to have no pages');
  const font = '<< /Type /Font /Subtype /TrueType /BaseFont /Foo /FirstChar 32 /LastChar 33 /Widths [500 500] /FontDescriptor 6 0 R >>';
  const broken = fx.pdfPage('BT /F1 12 Tf 50 700 Td (plan) Tj ET', { font, extra: ['<< /Type /FontDescriptor /FontName /Foo /Flags 32 /FontFile2 7 0 R >>', fx.stream('garbage'.repeat(50))] });
  assert.equal((await scan('a.pdf', broken)).unreadable, 1, 'font that does not load');
});

test('PDF: what a form or comment holds is counted once although the page draws it too', async () => {
  const page = fx.pdfPage('BT /F1 12 Tf 50 700 Td (plan) Tj ET', {
    page: '/Annots [6 0 R]', catalog: '/AcroForm << /Fields [6 0 R] >>',
    extra: [`<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (${SECRETS.pii_phone}) /Rect [10 10 300 50] /F 4 /AP << /N 7 0 R >> >>`, form(`BT /F1 12 Tf 5 5 Td (${SECRETS.pii_phone}) Tj ET`)],
  });
  assert.deepEqual(await scan('a.pdf', page), { pii_phone: 1 });
});

test('PDF: metadata too large to read is reported', async () => {
  const xmp = zlib.deflateSync(Buffer.concat([Buffer.from('<a>'), Buffer.alloc(60 << 20, 0x78), Buffer.from('</a>')]));
  const page = fx.pdfPage('BT /F1 12 Tf 50 700 Td (plan) Tj ET', { page: '/Metadata 6 0 R', extra: [fx.stream(xmp, '/Type /Metadata /Subtype /XML /Filter /FlateDecode')] });
  assert.deepEqual(await scan('a.pdf', page), { unreadable: 1 });
});

test('PDF: position and text in the metadata of its photos', async () => {
  const photo = fx.jpeg({ exif: fx.exif({}, 'position') });
  const plan = 'BT /F1 12 Tf 50 700 Td (plan) Tj ET q 9 0 0 9 0 0 cm /I Do Q';
  const dict = (filter: string) => `/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter ${filter}`;
  const withPhoto = (data: Buffer | string, filter: string) => fx.pdfPage(plan, { resources: '/XObject << /I 6 0 R >>', extra: [fx.stream(data, dict(filter))] });
  const both = { images_inside: 1, gps: 1 };
  assert.deepEqual(await scan('a.pdf', withPhoto(photo, '/DCTDecode')), both);
  assert.deepEqual(await scan('a.pdf', withPhoto(zlib.deflateSync(photo), '[/FlateDecode /DCTDecode]')), both);
  assert.deepEqual(await scan('a.pdf', withPhoto(`${photo.toString('hex')}>`, '[/ASCIIHexDecode /DCTDecode]')), both);
  assert.deepEqual(await scan('a.pdf', withPhoto(ascii85(photo), '[ /ASCII85Decode /DCTDecode ]')), both, 'as reportlab writes it');
  assert.deepEqual(await scan('a.pdf', withPhoto(fx.jpeg(), '/DCTDecode')), { images_inside: 1 });
});

function ascii85(data: Buffer): string {
  let out = '';
  for (let i = 0; i < data.length; i += 4) {
    const part = data.subarray(i, i + 4);
    let n = Buffer.concat([part, Buffer.alloc(4)]).readUInt32BE(0);
    if (n === 0 && part.length === 4) { out += 'z'; continue; }
    const digits: string[] = [];
    for (let k = 0; k < 5; k++) { digits.unshift(String.fromCharCode(33 + (n % 85))); n = Math.floor(n / 85); }
    out += digits.join('').slice(0, part.length + 1);
  }
  return `${out}~>`;
}

test('PDF: layer names, destinations and the XMP of a page are checked', async () => {
  const body = 'BT /F1 12 Tf 50 700 Td (plan) Tj ET';
  const kw = fx.pdfText(KEYWORD);
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(body, { catalog: '/OCProperties << /OCGs [6 0 R] /D << /Order [6 0 R] >> >>', extra: [`<< /Type /OCG /Name ${kw} >>`] })), { custom_keyword: 1 });
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(body, { catalog: `/Names << /Dests << /Names [${kw} [3 0 R /Fit]] >> >>` })), { custom_keyword: 1 });
  assert.deepEqual(await scan('a.pdf', fx.pdfPage(body, { page: '/Metadata 6 0 R', extra: [fx.stream(Buffer.from(fx.xmp(KEYWORD)), '/Type /Metadata /Subtype /XML')] })), { custom_keyword: 1 });
});

test('PDF: damaged, encrypted and looping files are unreadable', async () => {
  const good = READABLE.pdf(['plan']);
  assert.deepEqual(await scan('a.pdf', good.subarray(0, good.length >> 1)), { unreadable: 1 }, 'truncated');
  assert.deepEqual(await scan('a.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(500, 1)])), { unreadable: 1 }, 'nonsense');
  const locked = fx.pdfPage('', { trailer: `/ID [<${'00'.repeat(16)}> <${'00'.repeat(16)}>] /Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> >>` });
  assert.deepEqual(await scan('a.pdf', locked), { unreadable: 1 }, 'encrypted');
  assert.deepEqual(await scan('a.pdf', fx.fixture('scan-owner-locked.pdf')), { unreadable: 1, pii_email: 1 }, 'encrypted, opens without a password');
  const loop = fx.pdfPage('/X Do', { resources: '/XObject << /X 6 0 R >>', extra: [fx.stream('/X Do', '/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /X 6 0 R >> >>')] });
  assert.deepEqual(await scan('a.pdf', loop), { unreadable: 1 }, 'form that draws itself');
  const tree = fx.pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [2 0 R] /Count 5 >>']);
  assert.deepEqual(await scan('a.pdf', tree), { unreadable: 1 }, 'page tree that contains itself');
});

// ---------------------------------------------------------------- pictures, sound, video

test('pictures: always media, with position and text metadata', async () => {
  const where = fx.exif({ 0x13b: KEYWORD }, 'position');
  const both = { media: 1, gps: 1, custom_keyword: 1 };
  assert.deepEqual(await scan('a.jpg', fx.jpeg({ exif: where })), both);
  assert.deepEqual(await scan('a.png', fx.png([['eXIf', where]])), both);
  assert.deepEqual(await scan('a.webp', fx.webp([['EXIF', where]])), both);
  const raw = `\nexif\n${where.length + 6}\n${Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), where]).toString('hex')}\n`;
  assert.deepEqual(await scan('a.png', fx.png([['zTXt', Buffer.concat([Buffer.from('Raw profile type exif\0\0', 'latin1'), zlib.deflateSync(raw)])]])), both, 'as ImageMagick stores it');
  assert.deepEqual(await scan('a.jpg', fx.jpeg({ exif: fx.exif({ 0x10f: 'Camera' }, 'version') })), { media: 1 }, 'an empty GPS block is no position');
  const place = fx.xmp(KEYWORD, 'exif:GPSLatitude="25,1.5N"');
  assert.deepEqual(await scan('a.jpg', fx.jpeg({ xmp: place })), both);
  assert.deepEqual(await scan('a.png', fx.png([['iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), Buffer.from(place)])]])), both);
  assert.deepEqual(await scan('a.webp', fx.webp([['XMP ', Buffer.from(place)]])), both);
  for (const [name, data] of [
    ['a.jpg', fx.jpeg({ comment: KEYWORD })], ['a.gif', fx.gif(KEYWORD)],
    ['a.png', fx.png([['tEXt', Buffer.from(`Author\0${KEYWORD}`)]])],
    ['a.png', fx.png([['iTXt', Buffer.concat([Buffer.from('Comment\0\x01\0\0\0', 'latin1'), zlib.deflateSync(Buffer.from(KEYWORD))])]])],
  ] as const) assert.deepEqual(await scan(name, data), { media: 1, custom_keyword: 1 }, name);
  for (const [name, data] of [['a.jpg', fx.jpeg()], ['a.png', fx.png()], ['a.webp', fx.webp()], ['a.gif', fx.gif()]] as const) {
    assert.deepEqual(await scan(name, data), { media: 1 }, name);
    assert.deepEqual(await scan(name, data.subarray(0, data.length - 4)), { media: 1, unreadable: 1 }, `${name} truncated`);
  }
});

test('pictures: position after the end of a JPEG, and TIFF', async () => {
  const where = fx.exif({}, 'position');
  const film = fx.mp4(fx.box('\xa9xyz', Buffer.from('\0\x12\x15\xc7+25.0330+121.5654/', 'latin1')));
  assert.deepEqual(await scan('a.jpg', Buffer.concat([fx.jpeg(), film])), { media: 1, gps: 1 }, 'motion photo');
  assert.deepEqual(await scan('a.jpg', Buffer.concat([fx.jpeg(), Buffer.alloc(9), fx.jpeg({ exif: where })])), { media: 1, gps: 1 }, 'second picture');
  assert.deepEqual(await scan('a.jpg', Buffer.concat([fx.jpeg(), Buffer.from('some camera data')])), { media: 1 });
  assert.deepEqual(await scan('a.tif', fx.tiff(where)), { media: 1, gps: 1 });
  assert.deepEqual(await scan('a.tiff', fx.tiff(fx.exif({ 0x13b: KEYWORD }))), { media: 1, custom_keyword: 1 });
});

test('sound and video: always media, with tags and position', async () => {
  const text = (s: string) => fx.box('data', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(s));
  const ilst = (s: string) => fx.box('meta', Buffer.alloc(4), fx.box('hdlr', Buffer.alloc(25)), fx.box('ilst', fx.box('\xa9ART', text(s))));
  const tagged = { media: 1, custom_keyword: 1 };
  assert.deepEqual(await scan('a.mp3', fx.mp3([['TPE1', fx.id3Text(KEYWORD)]])), tagged);
  assert.deepEqual(await scan('a.mp3', fx.mp3([['TPE1', fx.id3Text(KEYWORD)]], Buffer.from([0, 0, 0, 6, 0, 0, 0, 0, 0, 0]))), tagged, 'extended header');
  assert.deepEqual(await scan('a.mp3', Buffer.concat([fx.mp3(), Buffer.concat([Buffer.from(`TAG${KEYWORD}`), Buffer.alloc(128)]).subarray(0, 128)])), tagged, 'ID3v1');
  assert.deepEqual(await scan('a.wav', fx.wav([['LIST', Buffer.concat([Buffer.from('INFOIART\x10\0\0\0', 'latin1'), Buffer.from(KEYWORD)])]])), tagged);
  assert.deepEqual(await scan('a.mp4', fx.mp4(ilst(KEYWORD))), tagged);
  assert.deepEqual(await scan('a.mp4', fx.mp4(fx.box('\xa9xyz', Buffer.from('\0\x12\x15\xc7+25.0330+121.5654/', 'latin1')))), { media: 1, gps: 1 });
  assert.deepEqual(await scan('a.mp4', fx.mp4(fx.box('loci', Buffer.alloc(30)))), { media: 1, gps: 1 });
  assert.deepEqual(await scan('a.mp4', fx.mp4(fx.box('meta', fx.box('keys', Buffer.from('\0\0\0\0\0\0\0\x01mdtacom.apple.quicktime.location.ISO6709', 'latin1'))))), { media: 1, gps: 1 });
  for (const [name, data] of [['a.mp3', fx.mp3()], ['a.wav', fx.wav()], ['a.mp4', fx.mp4()]] as const) assert.deepEqual(await scan(name, data), { media: 1 }, name);
  assert.deepEqual(await scan('a.mp4', fx.mp4().subarray(0, 60)), { media: 1, unreadable: 1 }, 'truncated');
  assert.deepEqual(await scan('a.wav', fx.wav().subarray(0, 50)), { media: 1, unreadable: 1 }, 'truncated');
});

// ---------------------------------------------------------------- the separate process

test('scanFiles adds up the findings of all files', async () => {
  const files = [
    { name: 'a.txt', data: Buffer.from(LINES.join('\n')) }, { name: '行程.pdf', data: fx.fixture('scan-zh-mupdf.pdf') },
    { name: 'a.png', data: fx.png() }, { name: 'b.docx', data: Buffer.from('nope') }, { name: 'c.md', data: Buffer.from('行程') },
  ];
  assert.deepEqual(await scanFiles(files, KEYWORDS), {
    findings: { pii_secret: 2, pii_phone: 2, pii_email: 2, pii_tw_id: 2, pii_card: 2, custom_keyword: 2, media: 1, unreadable: 1 },
  });
  assert.deepEqual(await scanFiles([], KEYWORDS), { findings: {} });
  assert.deepEqual([...HARD_FINDINGS].sort(), ['custom_keyword', 'gps', 'pii_card', 'pii_secret', 'pii_tw_id']);
  await allGone();
});

test('the scan process prints counts and nothing else, and creates nothing', () => {
  const dir = tmpDir();
  const data = fx.fixture('scan-zh-chrome.pdf');
  const input = Buffer.concat([Buffer.from(`${JSON.stringify({ type: 'pdf', size: data.length, keywords: KEYWORDS })}\n`), data]);
  const r = spawnSync(process.execPath, [MAIN, '--scan-files', '--data-dir', path.join(dir, 'data')], { input, cwd: dir, env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: dir } });
  assert.equal(r.status, 0);
  const lines = r.stdout.toString().split('\n');
  assert.equal(lines.pop(), '', 'complete lines');
  assert.equal(lines.pop(), 'end');
  assert.deepEqual(JSON.parse(lines.at(-1)!), ALL_FOUND);
  for (const line of lines) assert.match(line, /^\{("[a-z_]+":\d+,?)*\}$/);
  assert.equal(r.stderr.toString(), '');
  assert.deepEqual(fs.readdirSync(dir), []);
  const short = spawnSync(process.execPath, [MAIN, '--scan-files'], { input: input.subarray(0, input.length - 9), env: { SystemRoot: process.env.SystemRoot } });
  assert.notEqual(short.status, 0, 'incomplete input is not scanned');
  assert.equal(`${short.stdout}${short.stderr}`, '');
});

/** Text on which one of the shared patterns takes practically forever. */
const stuck = () => Buffer.from('eyj-'.repeat(1 << 20));

test('a stuck scan is killed; finished files keep their findings', async () => {
  const started = Date.now();
  const r = await scanFiles([{ name: 'a.txt', data: Buffer.from(SECRETS.pii_secret) }, { name: 'b.txt', data: stuck() }, { name: 'c.txt', data: Buffer.from('x') }], [], { totalTimeoutMs: 3000 });
  assert.deepEqual(r, { findings: { pii_secret: 1, unreadable: 2 } });
  assert.ok(Date.now() - started < 6000);
  await allGone();
});

test('abort kills the scan, and a waiting call returns without waiting', async () => {
  const running = new AbortController();
  const waiting = new AbortController();
  const first = scanFiles([{ name: 'b.txt', data: stuck() }], [], { signal: running.signal });
  const second = scanFiles([{ name: 'a.txt', data: Buffer.from('x') }], [], { signal: waiting.signal });
  const third = scanFiles([{ name: 'a.txt', data: Buffer.from(SECRETS.pii_email) }], [], { totalTimeoutMs: 1500 });
  await new Promise((r) => setTimeout(r, 1800));
  assert.equal(childProcesses(), 1, 'one process at a time');
  waiting.abort();
  assert.deepEqual(await second, { findings: { unreadable: 1 } });
  running.abort();
  assert.deepEqual(await first, { findings: { unreadable: 1 } });
  assert.deepEqual(await third, { findings: { pii_email: 1 } }, 'waiting did not use up the time limit');
  assert.deepEqual(await scanFiles([{ name: 'a.txt', data: Buffer.from('x') }], [], { signal: AbortSignal.abort() }), { findings: { unreadable: 1 } });
  await allGone();
});

test('20 MB of text, digits or letters finish within the limits', async () => {
  const line = `${'週末行程安排，早上九點半在車站集合，中午吃飯。'.repeat(4)} 12,500 2026-12-24\n`;
  const text = Buffer.from(line.repeat(Math.floor((20 << 20) / Buffer.byteLength(line))));
  assert.deepEqual(await scanFiles([{ name: 'a.txt', data: text }], KEYWORDS), { findings: {} });
  assert.deepEqual(await scanFiles([{ name: 'a.txt', data: Buffer.alloc(20 << 20, '1234567890') }], KEYWORDS), { findings: {} });
  assert.deepEqual(await scanFiles([{ name: 'a.txt', data: Buffer.alloc(20 << 20, 'a') }], KEYWORDS), { findings: {} }, 'one endless word');
});

test('a PDF that unpacks to gigabytes is stopped by the memory limit', async () => {
  const layer = zlib.deflateSync(Buffer.alloc(200 << 20, 32), { level: 9 });
  const bomb = fx.pdf([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] /Contents [${'4 0 R '.repeat(50)}] >>`, fx.stream(layer, '/Filter /FlateDecode'),
  ]);
  assert.deepEqual(await scanFiles([{ name: 'a.pdf', data: bomb }], []), { findings: { unreadable: 1 } });
});

test('what was found before the process died survives', async () => {
  const layer = zlib.deflateSync(Buffer.alloc(200 << 20, 32), { level: 9 });
  const pages = fx.pdf([
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 /MediaBox [0 0 595 842] >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', fx.stream(`BT /F1 12 Tf 50 700 Td (${SECRETS.pii_secret}) Tj ET`), fx.HELVETICA,
    `<< /Type /Page /Parent 2 0 R /Contents [${'7 0 R '.repeat(50)}] >>`, fx.stream(layer, '/Filter /FlateDecode'),
  ]);
  assert.deepEqual(await scanFiles([{ name: 'a.pdf', data: pages }], []), { findings: { pii_secret: 1, unreadable: 1 } });
  const parts = fx.docx([SECRETS.pii_email], { extra: [{ name: 'word/a.xml', data: `<a>${stuck()}</a>` }] });
  assert.deepEqual(await scanFiles([{ name: 'a.docx', data: parts }], [], { totalTimeoutMs: 3000 }), { findings: { pii_email: 1, unreadable: 1 } });
});

test('whatever the process does, only valid counts are accepted', async () => {
  const run1 = (script: string, timeoutMs = 5000) => runScanProcess([process.execPath, '-e', script], Buffer.from('x'), timeoutMs);
  const print = (s: string) => `process.stdin.resume().on('end',()=>process.stdout.write(${JSON.stringify(s)}))`;
  const failed = { unreadable: 1 };
  assert.deepEqual(await run1(print('{"gps":2}\nend\n')), { gps: 2 });
  assert.deepEqual(await run1(print('{}\nend\n')), {});
  assert.deepEqual(await run1(print('{"gps":1}\n{"gps":1,"pii_card":2}\nend\n')), { gps: 1, pii_card: 2 }, 'the last line counts');
  for (const bad of ['', '\n', 'end\n', '{}\n', '{}\nend', '{}', '[]\n', 'null\n', '{"gps":"x"}\n', '{"gps":-1}\n', '{"gps":0.5}\n', '{"name":1}\n', '{"gps":1}{"gps":1}\n']) assert.deepEqual(await run1(print(bad)), failed, bad);
  assert.deepEqual(await run1(print('{"gps":1}\n')), { gps: 1, unreadable: 1 }, 'ended without saying so');
  assert.deepEqual(await run1(print('{"gps":1}\nend\n{}\n')), { gps: 1, unreadable: 1 }, 'more after the end');
  assert.deepEqual(await run1(print('{"gps":1}\nnonsense\n')), { gps: 1, unreadable: 1 }, 'nonsense after a valid line');
  assert.deepEqual(await run1(print('{"gps":1}\n{"pii_ca')), { gps: 1, unreadable: 1 }, 'half a line');
  assert.deepEqual(await run1(`${print('{"gps":1}\nend\n')};process.exitCode=3`), { gps: 1, unreadable: 1 }, 'exit code');
  assert.deepEqual(await run1(`require('fs').writeSync(1,'{"gps":1}\\n');process.kill(process.pid,'SIGKILL')`), { gps: 1, unreadable: 1 }, 'crash');
  assert.deepEqual(await runScanProcess([path.join(tmpDir(), 'missing.exe')], Buffer.from('x'), 5000), failed, 'cannot start');
  const started = Date.now();
  assert.deepEqual(await run1(`setInterval(()=>process.stdout.write('x'.repeat(70000)),1)`), failed, 'too much output');
  assert.deepEqual(await run1(`setInterval(()=>process.stdout.write('{"gps":1}\\n'.repeat(9000)),1)`), { gps: 1, unreadable: 1 }, 'too many lines');
  assert.ok(Date.now() - started < 4000);
  const pidFile = path.join(tmpDir(), 'pid').replaceAll('\\', '/');
  assert.deepEqual(await run1(`require('fs').writeFileSync('${pidFile}',String(process.pid));setInterval(()=>{},1000)`, 700), failed, 'timeout');
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), 'the process is gone');
});

test('the process does not inherit the environment', async () => {
  process.env.MUSECORD_TEST_SECRET = 'x';
  try {
    const script = `process.stdin.resume().on('end',()=>process.stdout.write(JSON.stringify(process.env.MUSECORD_TEST_SECRET||process.env.LOCALAPPDATA||process.env.APPDATA?{gps:1}:{})+'\\nend\\n'))`;
    assert.deepEqual(await runScanProcess([process.execPath, '-e', script], Buffer.from('x'), 5000), {});
  } finally {
    delete process.env.MUSECORD_TEST_SECRET;
  }
});
