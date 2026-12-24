import zlib from 'node:zlib';
import { latin1, looseText, type Collected } from './scan-text.ts';
import { xmlText } from './scan-xml.ts';

const MAX_TEXT_BYTES = 50 * 1024 * 1024;
const GPS_WORDS = /GPS(?:Dest)?L(?:atitude|ongitude)|location\.ISO6709/i;

const ALIASES: Record<string, string> = { jpeg: 'jpg', tiff: 'tif' };

/**
 * Pictures, sound and video. What they show or say cannot be checked, so they always count as
 * `media`; position data and text in their metadata are found. Throws when the file is damaged.
 */
export function scanMedia(ext: string, data: Uint8Array, out: Collected): void {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const type = mediaType(buf);
  if (type !== (ALIASES[ext] ?? ext)) throw new Error('media: not this kind of file');
  out.flags.add('media');
  SCANNERS[type](buf, out);
}

export function mediaType(buf: Buffer): string | null {
  const head = buf.toString('latin1', 0, 12);
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return 'tif';
  if (/^GIF8[79]a/.test(head)) return 'gif';
  if (/^RIFF[^]{4}WEBP/.test(head)) return 'webp';
  if (/^RIFF[^]{4}WAVE/.test(head)) return 'wav';
  if (/^[^]{4}ftyp/.test(head)) return 'mp4';
  if (head.startsWith('ID3') || (buf[0] === 0xff && (buf[1] & 0xe6) === 0xe2)) return 'mp3';
  return null;
}

const SCANNERS: Record<string, (buf: Buffer, out: Collected) => void> = { jpg, png, gif, webp, tif, wav, mp4, mp3 };

function metadata(block: Uint8Array, out: Collected): void {
  const text = looseText(block);
  if (GPS_WORDS.test(text)) out.flags.add('gps');
  out.text.push(text);
}

function xmp(block: Uint8Array, out: Collected): void {
  try {
    const found = xmlText(block);
    out.text.push(found.text);
    out.attributes.push(found.attributes);
    // Position names are tags or attributes, not their values.
    if (GPS_WORDS.test(latin1(block))) out.flags.add('gps');
  } catch {
    metadata(block, out); // padded or damaged: read it as it is
  }
}

interface Directory { tag: number; type: number; bytes: number; at: number }

/** Reads the directories of a TIFF block, which EXIF is too. */
function tiffReader(tiff: Buffer) {
  const little = tiff[0] === 0x49;
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const entries = (at: number): Directory[] => Array.from({ length: u16(at) }, (_, i) => {
    const entry = at + 2 + i * 12;
    const type = u16(entry + 2);
    return { tag: u16(entry), type, bytes: u32(entry + 4) * ([0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8][type] ?? 1), at: entry + 8 };
  });
  return { u16, u32, entries };
}

/** A position is any latitude or longitude; an empty GPS block is common and harmless. */
function hasPosition(tiff: Buffer): boolean {
  const { u32, entries } = tiffReader(tiff);
  return entries(u32(4)).some((e) => e.tag === 0x8825 && entries(u32(e.at)).some((g) => [2, 4, 20, 22].includes(g.tag)));
}

function exif(block: Buffer, out: Collected): void {
  const tiff = block.subarray(latin1(block.subarray(0, 6)) === 'Exif\0\0' ? 6 : 0);
  metadata(tiff, out);
  if (hasPosition(tiff)) out.flags.add('gps');
}

const MAX_TAG_BYTES = 1024 * 1024;

/** A whole TIFF picture: only the text values, since the rest are pixels. */
function tif(buf: Buffer, out: Collected): void {
  const { u16, u32, entries } = tiffReader(buf);
  let budget = 1000;
  for (let at = u32(4); at && budget-- > 0; at = u32(at + 2 + u16(at) * 12)) {
    const all = entries(at);
    for (const sub of all.filter((e) => e.tag === 0x8769)) all.push(...entries(u32(sub.at)));
    for (const e of all) {
      if (![1, 2, 6, 7].includes(e.type) || e.bytes <= 4 || e.bytes > MAX_TAG_BYTES) continue;
      metadata(buf.subarray(u32(e.at), u32(e.at) + e.bytes), out);
    }
  }
  if (hasPosition(buf)) out.flags.add('gps');
}

/** Metadata in front of the first pixels. Returns where they start. */
export function jpegMetadata(buf: Buffer, out: Collected): number {
  let at = 2;
  for (;;) {
    while (buf[at] === 0xff && buf[at + 1] === 0xff) at++;
    if (buf[at] !== 0xff) throw new Error('jpg: damaged');
    const marker = buf[at + 1];
    const size = buf.readUInt16BE(at + 2);
    const block = buf.subarray(at + 4, at + 2 + size);
    if (at + 2 + size > buf.length) throw new Error('jpg: damaged');
    if (marker === 0xda) return at;
    if (marker === 0xe1 && latin1(block.subarray(0, 6)) === 'Exif\0\0') exif(block, out);
    else if (marker === 0xe1) xmp(block.subarray(block.indexOf(0) + 1), out);
    else if (marker === 0xfe || (marker >= 0xe3 && marker <= 0xef)) metadata(block, out);
    at += 2 + size;
  }
}

function jpg(buf: Buffer, out: Collected): void {
  let at = jpegMetadata(buf, out);
  // Pixels escape every 0xff, so the next real marker ends them; progressive files have several rounds.
  while (buf[at + 1] !== 0xd9) {
    at = buf.indexOf(0xff, at + 2 + (buf[at + 1] === 0 || (buf[at + 1] >= 0xd0 && buf[at + 1] <= 0xd7) || buf[at + 1] === 0xff ? 0 : buf.readUInt16BE(at + 2)));
    if (at < 0 || at + 1 >= buf.length) throw new Error('jpg: damaged');
    if (buf[at + 1] === 0xff) at--; // fill byte
  }
  afterJpeg(buf.subarray(at + 2), out);
}

/** Phones append a short film or more pictures, each with its own position. */
function afterJpeg(rest: Buffer, out: Collected): void {
  const attempt = (read: () => void) => {
    try {
      read();
    } catch { /* not a picture or film after all */ }
  };
  const film = rest.indexOf('ftyp');
  if (film >= 4) attempt(() => mp4(rest.subarray(film - 4), out));
  let budget = 20;
  for (let at = rest.indexOf('\xff\xd8\xff', 0, 'latin1'); at >= 0 && budget-- > 0; at = rest.indexOf('\xff\xd8\xff', at + 3, 'latin1')) {
    const start = at;
    attempt(() => jpegMetadata(rest.subarray(start), out));
  }
}

function png(buf: Buffer, out: Collected): void {
  const inflate = (b: Buffer) => zlib.inflateSync(b, { maxOutputLength: MAX_TEXT_BYTES });
  for (let at = 8; ;) {
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const block = buf.subarray(at + 8, at + 8 + size);
    if (at + 12 + size > buf.length) throw new Error('png: damaged');
    if (type === 'IEND') return;
    if (type === 'eXIf') exif(block, out);
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const key = block.toString('latin1', 0, block.indexOf(0));
      let value = block.subarray(key.length + 1);
      if (type === 'zTXt') value = inflate(value.subarray(1));
      if (type === 'iTXt') {
        const packed = value[0] === 1;
        value = value.subarray(value.indexOf(0, value.indexOf(0, 2) + 1) + 1); // language, translated key
        if (packed) value = inflate(value);
      }
      metadata(block.subarray(0, key.length), out);
      if (key === 'XML:com.adobe.xmp') xmp(value, out);
      else if (key.startsWith('Raw profile type')) rawProfile(value, out);
      else metadata(value, out);
    }
    at += 12 + size;
  }
}

/** ImageMagick stores EXIF and XMP as text: name, length, then hexadecimal lines. */
function rawProfile(value: Buffer, out: Collected): void {
  const block = Buffer.from(value.toString('latin1').replace(/^\s*\S+\s+\d+\s/, '').replace(/\s+/g, ''), 'hex');
  if (latin1(block.subarray(0, 6)) === 'Exif\0\0') exif(block, out);
  else metadata(block, out);
}

function gif(buf: Buffer, out: Collected): void {
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let at = 13 + table(buf[10]);
  for (;;) {
    const kind = buf.readUInt8(at++);
    if (kind === 0x3b) return;
    if (kind === 0x2c) at += 9 + table(buf.readUInt8(at + 8)) + 1;
    else if (kind !== 0x21) throw new Error('gif: damaged');
    const label = kind === 0x21 ? buf.readUInt8(at++) : -1;
    const from = at;
    const parts: Buffer[] = [];
    for (let size = buf.readUInt8(at++); size; size = buf.readUInt8(at++)) {
      parts.push(buf.subarray(at, at + size));
      at += size;
    }
    if (label === 0xfe || label === 0x01) metadata(Buffer.concat(parts), out);
    // XMP is written without regard to the block structure, so read the bytes as they are.
    if (label === 0xff) metadata(buf.subarray(from, at), out);
  }
}

function riffChunks(buf: Buffer, visit: (type: string, block: Buffer) => void): void {
  const end = 8 + buf.readUInt32LE(4);
  if (end > buf.length) throw new Error('riff: damaged');
  for (let at = 12; at + 8 <= end;) {
    const size = buf.readUInt32LE(at + 4);
    if (at + 8 + size > end) throw new Error('riff: damaged');
    visit(buf.toString('latin1', at, at + 4), buf.subarray(at + 8, at + 8 + size));
    at += 8 + size + (size % 2);
  }
}

function webp(buf: Buffer, out: Collected): void {
  riffChunks(buf, (type, block) => {
    if (type === 'EXIF') exif(block, out);
    if (type === 'XMP ') xmp(block, out);
  });
}

function wav(buf: Buffer, out: Collected): void {
  riffChunks(buf, (type, block) => {
    if (type !== 'data' && type !== 'fmt ') metadata(block, out);
  });
}

function mp3(buf: Buffer, out: Collected): void {
  if (buf.toString('latin1', 0, 3) === 'ID3') {
    const end = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
    if (end > buf.length) throw new Error('mp3: damaged');
    const idSize = buf[3] === 2 ? 3 : 4;
    let first = 10;
    if (buf[5] & 0x40) {
      if (buf[3] === 2) throw new Error('mp3: compressed tags');
      first += buf[3] === 4 ? (buf[10] << 21) | (buf[11] << 14) | (buf[12] << 7) | buf[13] : 4 + buf.readUInt32BE(10);
    }
    for (let at = first; at + idSize * 2 < end && buf[at];) {
      const id = buf.toString('latin1', at, at + idSize);
      const size =
        buf[3] === 2 ? buf.readUIntBE(at + 3, 3)
          : buf[3] === 4 ? (buf[at + 4] << 21) | (buf[at + 5] << 14) | (buf[at + 6] << 7) | buf[at + 7]
            : buf.readUInt32BE(at + 4);
      const from = at + (buf[3] === 2 ? 6 : 10);
      if (from + size > end) throw new Error('mp3: damaged');
      if (id !== 'APIC' && id !== 'PIC') metadata(buf.subarray(from, from + size), out);
      at = from + size;
    }
  }
  const tail = buf.subarray(-128);
  if (tail.toString('latin1', 0, 3) === 'TAG') metadata(tail.subarray(3), out);
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'udta', 'meta', 'ilst']);
const POSITION_BOXES = new Set(['\xa9xyz', 'loci', 'gps ']);

function mp4(buf: Buffer, out: Collected): void {
  let hasMovie = false;
  const walk = (from: number, end: number, tags: boolean) => {
    for (let at = from; at + 8 <= end;) {
      let size = buf.readUInt32BE(at);
      const type = buf.toString('latin1', at + 4, at + 8);
      let head = 8;
      if (size === 1) {
        size = Number(buf.readBigUInt64BE(at + 8));
        head = 16;
      } else if (size === 0) {
        if (from === 0) size = end - at;
        else return; // QuickTime ends a list with a zero
      }
      if (size < head || at + size > end) throw new Error('mp4: damaged');
      hasMovie ||= type === 'moov';
      if (POSITION_BOXES.has(type)) out.flags.add('gps');
      let inner = at + head;
      if (CONTAINERS.has(type)) {
        // `meta` starts with four version bytes in MP4 files but not in QuickTime ones.
        if (type === 'meta' && buf.readUInt32BE(inner) === 0) inner += 4;
        walk(inner, at + size, tags || type === 'udta' || type === 'meta');
      } else if (type === 'uuid' || (tags && type !== 'covr')) {
        metadata(buf.subarray(inner, at + size), out);
      }
      at += size;
    }
  };
  walk(0, buf.length, false);
  if (!hasMovie) throw new Error('mp4: damaged');
}
