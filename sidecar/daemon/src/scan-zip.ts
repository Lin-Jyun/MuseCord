import zlib from 'node:zlib';

export interface ZipLimits { maxEntries: number; maxBytes: number }

/**
 * Read every file of a zip archive. Anything unusual throws: encryption, zip64, other compression
 * methods, two entries with one name, wrong sizes or checksums, or more output than allowed.
 */
export function* readZip(data: Uint8Array, limits: ZipLimits): Generator<{ name: string; data: Buffer }> {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const end = buf.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  if (end < 0 || end + 22 > buf.length) throw new Error('zip: no directory');
  const entries = buf.readUInt16LE(end + 10);
  const dirSize = buf.readUInt32LE(end + 12);
  let at = buf.readUInt32LE(end + 16);
  if (at + dirSize > end || entries > limits.maxEntries) throw new Error('zip: bad directory');

  const names = new Set<string>();
  const dirEnd = at + dirSize;
  let left = limits.maxBytes;
  while (at < dirEnd) {
    if (buf.readUInt32LE(at) !== 0x02014b50 || names.size >= limits.maxEntries) throw new Error('zip: bad entry');
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const packed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);

    if (flags & 0x2041 || (method !== 0 && method !== 8) || names.has(name.toLowerCase())) throw new Error('zip: unsupported entry');
    names.add(name.toLowerCase());
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: bad entry');
    const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (from + packed > buf.length || size > left) throw new Error('zip: bad size');
    const raw = buf.subarray(from, from + packed);
    // The size in the directory may be a lie, so the limit is enforced while unpacking.
    const out = method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, left) });
    if (out.length !== size || zlib.crc32(out) !== crc) throw new Error('zip: damaged entry');
    left -= out.length;
    if (!name.endsWith('/')) yield { name, data: out };
  }
  if (names.size !== entries) throw new Error('zip: bad directory');
}
