import zlib from 'node:zlib';
import { jpegMetadata } from './scan-media.ts';
import type { Collected } from './scan-text.ts';
import { xmlText } from './scan-xml.ts';

const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;
const MAX_DICTIONARY_BYTES = 4096;

/**
 * What pdf.js does not hand out: the metadata of photos, and XMP of pages and pictures. Streams are
 * never nested in a PDF, so they can be found without following its structure. Damage is ignored
 * here, unlike too much data, because the page itself is read by pdf.js. `known` is XMP text that was already read.
 */
export function scanPdfStreams(data: Uint8Array, known: string, out: Collected): void {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let left = MAX_UNPACKED_BYTES;
  for (let at = buf.indexOf('stream'); at >= 0; at = buf.indexOf('stream', at + 6)) {
    if (buf.toString('latin1', at - 3, at) === 'end') continue;
    const before = buf.toString('latin1', Math.max(0, at - MAX_DICTIONARY_BYTES), at);
    const dictionary = before.slice(before.lastIndexOf(' obj') + 1);
    const isXmp = /\/Subtype\s*\/XML\b/.test(dictionary);
    if (!isXmp && !/\/DCT(?:Decode)?\b/.test(dictionary)) continue;

    const from = at + 6 + (buf[at + 6] === 0x0d ? 1 : 0) + (buf[at + 6] === 0x0a || buf[at + 7] === 0x0a ? 1 : 0);
    const end = buf.indexOf('endstream', from);
    try {
      let content = buf.subarray(from, end < 0 ? buf.length : end);
      const filters = /\/(?:Filter|F)\s*(\[[^\]]*\]|\/\w+)/.exec(dictionary)?.[1].match(/\w+/g) ?? [];
      for (const filter of filters) {
        if (filter.startsWith('DCT')) break;
        content = decode(filter, content, left);
        left -= content.length;
      }
      if (!isXmp) {
        jpegMetadata(content, out);
        continue;
      }
      const xmp = xmlText(content.toString('utf8').trim());
      if (xmp.text.trim() === known.trim()) continue;
      out.text.push(xmp.text);
      out.attributes.push(xmp.attributes);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') out.flags.add('unreadable');
    }
  }
}

function decode(filter: string, data: Buffer, limit: number): Buffer {
  if (filter === 'FlateDecode' || filter === 'Fl') {
    return zlib.inflateSync(data, { maxOutputLength: Math.max(1, limit), finishFlush: zlib.constants.Z_SYNC_FLUSH });
  }
  if (filter === 'ASCIIHexDecode' || filter === 'AHx') return Buffer.from(data.toString('latin1').replace(/[^0-9a-f]/gi, ''), 'hex');
  if (filter === 'ASCII85Decode' || filter === 'A85') return ascii85(data);
  throw new Error('pdf: other filter');
}

function ascii85(data: Buffer): Buffer {
  const out = Buffer.alloc(data.length * 4 + 4); // "z" stands for four bytes
  let length = 0;
  let value = 0;
  let digits = 0;
  for (const c of data) {
    if (c === 0x7e) break;
    if (c === 0x7a && digits === 0) {
      length += 4;
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    value = value * 85 + c - 0x21;
    if (++digits < 5) continue;
    length = out.writeUInt32BE(value % 0x100000000, length);
    value = digits = 0;
  }
  if (digits > 1) {
    for (let i = digits; i < 5; i++) value = value * 85 + 84;
    out.writeUInt32BE(value % 0x100000000, length);
    length += digits - 1;
  }
  return out.subarray(0, length);
}
