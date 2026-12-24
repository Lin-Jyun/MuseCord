// Small generated files for the scanner tests. Everything in them is made up.
// Committed in fixtures/ because only the real programs produce these structures:
//   scan-zh-chrome*.pdf  Chrome 159 (Skia) print, Type 3 glyphs with character maps
//   scan-zh-mupdf.pdf    PyMuPDF, predefined UniCNS-UTF16-H encoding, no embedded font or map
//   scan-owner-locked.pdf  PyMuPDF, AES, opens without a password
//   scan-python-docx.docx, scan-python-pptx.pptx  the templates of these libraries: stock thumbnail,
//                        printer settings, and format numbers that look like phone numbers
import fs from 'node:fs';
import zlib from 'node:zlib';

export const KEYWORD = '測試敏感詞';
export const SECRETS = {
  pii_secret: 'sk-live-ABCDEFGH1234567890xyz',
  pii_phone: '0912-345-678',
  pii_email: 'someone@example.com',
  pii_tw_id: 'A123456789',
  pii_card: '4111 1111 1111 1111',
  custom_keyword: `聯絡人${KEYWORD}`,
} as const;
export const LINES = Object.values(SECRETS);
/** What LINES must yield, whatever the file type. */
export const ALL_FOUND = { pii_secret: 1, pii_phone: 1, pii_email: 1, pii_tw_id: 1, pii_card: 1, custom_keyword: 1 };

export const fixture = (name: string): Buffer => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

export const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- zip and Office

export interface ZipEntry { name: string; data: Buffer | string; store?: boolean; flags?: number; claimedSize?: number }

export function zip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    const packed = e.store ? raw : zlib.deflateRawSync(raw);
    const name = Buffer.from(e.name, 'utf8');
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800 | (e.flags ?? 0), 2);
    common.writeUInt16LE(e.store ? 0 : 8, 4);
    common.writeUInt32LE(zlib.crc32(raw), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(e.claimedSize ?? raw.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, name]));
    locals.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length & 0xffff, 8);
  end.writeUInt16LE(entries.length & 0xffff, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = {
  docx: 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
  xlsx: 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"',
  pptx: 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"',
};

export interface OfficeOptions { author?: string; body?: string; extra?: ZipEntry[]; contentTypes?: string }

function office(main: ZipEntry[], opts: OfficeOptions): Buffer {
  return zip([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${opts.contentTypes ?? '<Default Extension="xml" ContentType="application/xml"/>'}</Types>` },
    { name: '_rels/.rels', data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>` },
    { name: 'docProps/core.xml', data: `${XML}<cp:coreProperties xmlns:cp="urn:cp" xmlns:dc="urn:dc"><dc:title>週末行程</dc:title><dc:creator>${xmlEscape(opts.author ?? '行程小幫手')}</dc:creator><cp:lastModifiedBy>x</cp:lastModifiedBy></cp:coreProperties>` },
    ...main,
    ...(opts.extra ?? []),
  ]);
}

export const rels = (type: string, target: string, mode = 'External') =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}" TargetMode="${mode}"/></Relationships>`;

export const wordP = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
export const wordPart = (body: string) => `${XML}<w:document ${NS.docx}><w:body>${body}</w:body></w:document>`;
export const docx = (lines: readonly string[], opts: OfficeOptions = {}) =>
  office([{ name: 'word/document.xml', data: wordPart(opts.body ?? lines.map(wordP).join('')) }], opts);

export const sheetPart = (rows: string[][]) =>
  `${XML}<worksheet ${NS.xlsx}><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) =>
    /^-?\d+(\.\d+)?$/.test(v)
      ? `<c r="${String.fromCharCode(65 + c)}${i + 1}"><v>${v}</v></c>`
      : `<c r="${String.fromCharCode(65 + c)}${i + 1}" t="inlineStr"><is><t>${xmlEscape(v)}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;
export const xlsx = (rows: string[][], opts: OfficeOptions & { shared?: string; sheets?: string } = {}) =>
  office([
    { name: 'xl/workbook.xml', data: `${XML}<workbook ${NS.xlsx}><sheets>${opts.sheets ?? '<sheet name="行程" sheetId="1"/>'}</sheets></workbook>` },
    { name: 'xl/worksheets/sheet1.xml', data: sheetPart(rows) },
    ...(opts.shared ? [{ name: 'xl/sharedStrings.xml', data: `${XML}<sst ${NS.xlsx}>${opts.shared}</sst>` }] : []),
  ], opts);

export const slidePart = (lines: readonly string[]) =>
  `${XML}<p:sld ${NS.pptx}><p:txBody>${lines.map((l) => `<a:p><a:r><a:rPr lang="zh-TW"/><a:t>${xmlEscape(l)}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sld>`;
export const pptx = (lines: readonly string[], opts: OfficeOptions = {}) =>
  office([
    { name: 'ppt/presentation.xml', data: `${XML}<p:presentation ${NS.pptx}/>` },
    { name: 'ppt/slides/slide1.xml', data: slidePart(lines) },
  ], opts);

// ---------------------------------------------------------------- PDF

/** `objects[0]` becomes object 1 and must be the catalog. */
export function pdf(objects: Array<string | Buffer>, trailer = ''): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let at = parts[0].length;
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(at);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), typeof o === 'string' ? Buffer.from(o, 'latin1') : o, Buffer.from('\nendobj\n')]);
    parts.push(b);
    at += b.length;
  });
  parts.push(Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${at}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

export const stream = (data: string | Buffer, dict = ''): Buffer => {
  const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
  return Buffer.concat([Buffer.from(`<< /Length ${b.length} ${dict} >>\nstream\n`, 'latin1'), b, Buffer.from('\nendstream')]);
};
/** UTF-16BE hex string, as PDF writes text outside page content. */
export const pdfText = (s: string) => `<FEFF${Buffer.from(s, 'utf16le').swap16().toString('hex')}>`;
export const HELVETICA = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
export const showLines = (hex: string[]) => `BT /F1 12 Tf 50 750 Td ${hex.map((h) => `<${h}> Tj 0 -20 Td`).join(' ')} ET`;
export const latinHex = (s: string) => Buffer.from(s, 'latin1').toString('hex');

/** One page: objects 1-5 are catalog, page tree, page, content, font; `extra` starts at 6. */
export function pdfPage(content: string | Buffer, o: { font?: string; page?: string; resources?: string; catalog?: string; trailer?: string; extra?: Array<string | Buffer> } = {}): Buffer {
  return pdf([
    `<< /Type /Catalog /Pages 2 0 R ${o.catalog ?? ''} >>`,
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${o.resources ?? ''} >> ${o.page ?? ''} >>`,
    stream(content),
    o.font ?? HELVETICA,
    ...(o.extra ?? []),
  ], o.trailer);
}

/** Draws each character by itself, `gap` em apart from the end of the previous one (Helvetica digits are 0.556 em). */
export const boxes = (text: string, gap: number) =>
  `BT /F1 10 Tf ${[...text].map((ch, i) => `1 0 0 1 ${(50 + i * 10 * (0.556 + gap)).toFixed(2)} 300 Tm <${latinHex(ch)}> Tj`).join(' ')} ET`;

let big5: Map<string, number> | null = null;
export function big5Bytes(text: string): Buffer {
  if (!big5) {
    big5 = new Map();
    const dec = new TextDecoder('big5');
    for (let hi = 0xa1; hi <= 0xc6; hi++) {
      for (let lo = 0x40; lo <= 0xfe; lo++) {
        if (lo > 0x7e && lo < 0xa1) continue;
        const ch = dec.decode(Uint8Array.of(hi, lo));
        if (ch.length === 1 && ch !== '\ufffd' && !big5.has(ch)) big5.set(ch, (hi << 8) | lo);
      }
    }
  }
  return Buffer.concat([...text].map((c) => {
    if (c < '\x80') return Buffer.from(c, 'latin1');
    const code = big5!.get(c);
    if (!code) throw new Error(`not in Big5 level 1: ${c}`);
    return Buffer.from([code >> 8, code & 0xff]);
  }));
}
/** Adobe-CNS1 numbers the 5401 common Big5 characters in order from 595. */
export const cns1Hex = (text: string) => [...text].map((c) => {
  const [hi, lo] = big5Bytes(c);
  return (595 + (hi - 0xa4) * 157 + (lo < 0x80 ? lo - 0x40 : lo - 0xa1 + 63)).toString(16).padStart(4, '0');
}).join('');
export const cidFont = (encoding: string, ordering: string, extra = '') =>
  `<< /Type /Font /Subtype /Type0 /BaseFont /MingLiU /Encoding /${encoding} ${extra} /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MingLiU ` +
  `/CIDSystemInfo << /Registry (Adobe) /Ordering (${ordering}) /Supplement 0 >> /DW 1000 /FontDescriptor << /Type /FontDescriptor /FontName /MingLiU /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>`;

// ---------------------------------------------------------------- pictures, sound, video

/** A whole TIFF picture: the same block, plus `size` bytes that stand for the pixels. */
export const tiff = (block: Buffer, size = 64) => Buffer.concat([block, Buffer.alloc(size, 0x55)]);

/** Little-endian TIFF block with the given ASCII tags and, optionally, a position. */
export function exif(strings: Record<number, string>, gps: 'none' | 'version' | 'position' = 'none'): Buffer {
  const tags = Object.entries(strings).map(([t, s]) => ({ tag: Number(t), data: Buffer.from(`${s}\0`, 'utf8') }));
  const count = tags.length + (gps === 'none' ? 0 : 1);
  let dataAt = 8 + 2 + count * 12 + 4;
  const ifd = Buffer.alloc(2 + count * 12 + 4);
  ifd.writeUInt16LE(count, 0);
  const blobs: Buffer[] = [];
  tags.forEach((t, i) => {
    const e = 2 + i * 12;
    const data = t.data.length < 5 ? Buffer.concat([t.data, Buffer.alloc(5)]) : t.data;
    ifd.writeUInt16LE(t.tag, e);
    ifd.writeUInt16LE(2, e + 2);
    ifd.writeUInt32LE(data.length, e + 4);
    ifd.writeUInt32LE(dataAt, e + 8);
    blobs.push(data);
    dataAt += data.length;
  });
  if (gps !== 'none') {
    const e = 2 + tags.length * 12;
    ifd.writeUInt16LE(0x8825, e);
    ifd.writeUInt16LE(4, e + 2);
    ifd.writeUInt32LE(1, e + 4);
    ifd.writeUInt32LE(dataAt, e + 8);
    const n = gps === 'position' ? 2 : 1;
    const g = Buffer.alloc(2 + n * 12 + 4 + 24);
    g.writeUInt16LE(n, 0);
    g.writeUInt16LE(0, 2); // version
    g.writeUInt16LE(1, 4);
    g.writeUInt32LE(4, 6);
    if (n === 2) {
      g.writeUInt16LE(2, 14); // latitude
      g.writeUInt16LE(5, 16);
      g.writeUInt32LE(3, 18);
      g.writeUInt32LE(dataAt + 2 + n * 12 + 4, 22);
      [25, 1, 2, 1, 3, 1].forEach((v, i) => g.writeUInt32LE(v, 2 + n * 12 + 4 + i * 4));
    }
    blobs.push(g);
  }
  return Buffer.concat([Buffer.from('II*\0\x08\0\0\0', 'latin1'), ifd, ...blobs]);
}

export const xmp = (creator: string, attrs = '') =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="r"><rdf:Description ${attrs}><dc:creator><rdf:Seq><rdf:li>${xmlEscape(creator)}</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>`;

const segment = (marker: number, data: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
};
export function jpeg(o: { exif?: Buffer; xmp?: string; comment?: string } = {}): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    ...(o.exif ? [segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), o.exif]))] : []),
    ...(o.xmp ? [segment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${o.xmp}`))] : []),
    ...(o.comment ? [segment(0xfe, Buffer.from(o.comment))] : []),
    segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from([0x12, 0x34, 0xff, 0xd9]),
  ]);
}

export function png(chunks: Array<[string, Buffer]> = []): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
    ...chunks.map(([t, d]) => chunk(t, d)),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function riff(form: string, chunks: Array<[string, Buffer]>): Buffer {
  const body = Buffer.concat(chunks.map(([t, d]) => {
    const head = Buffer.alloc(8);
    head.write(t, 'latin1');
    head.writeUInt32LE(d.length, 4);
    return Buffer.concat([head, d, Buffer.alloc(d.length % 2)]);
  }));
  const head = Buffer.alloc(12);
  head.write('RIFF', 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write(form, 8, 'latin1');
  return Buffer.concat([head, body]);
}
export const webp = (chunks: Array<[string, Buffer]> = []) => riff('WEBP', [['VP8 ', Buffer.alloc(10)], ...chunks]);
export const wav = (chunks: Array<[string, Buffer]> = []) => riff('WAVE', [['fmt ', Buffer.alloc(16)], ...chunks, ['data', Buffer.alloc(20)]]);

export function gif(comment?: string): Buffer {
  const c = comment ? Buffer.from(comment) : null;
  return Buffer.concat([
    Buffer.from('GIF89a\x01\0\x01\0\0\0\0', 'latin1'),
    ...(c ? [Buffer.from([0x21, 0xfe, c.length]), c, Buffer.from([0])] : []),
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b]),
  ]);
}

export function mp3(frames: Array<[string, Buffer]> = [], extended?: Buffer): Buffer {
  const body = Buffer.concat([extended ?? Buffer.alloc(0), ...frames.map(([id, d]) => {
    const head = Buffer.alloc(10);
    head.write(id, 'latin1');
    head.writeUInt32BE(d.length, 4);
    return Buffer.concat([head, d]);
  })]);
  const n = body.length;
  const tag = Buffer.from([0x49, 0x44, 0x33, 3, 0, extended ? 0x40 : 0, (n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
  return Buffer.concat([...(frames.length ? [tag, body] : []), Buffer.from([0xff, 0xfb, 0x90, 0]), Buffer.alloc(413)]);
}
export const id3Text = (s: string) => Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(s, 'utf16le')]);

export function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
export const mp4 = (...udta: Buffer[]) => Buffer.concat([
  box('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1')),
  box('moov', box('mvhd', Buffer.alloc(100)), ...(udta.length ? [box('udta', ...udta)] : [])),
  box('mdat', Buffer.alloc(32)),
]);
