import type { Paragraph } from './scan-wrap.ts';

/** What a scanner has gathered from one file. */
export interface Collected {
  text: string[];
  /** Format attributes and program names, see `wholeWords` of `countPrivacy`. */
  attributes: string[];
  /** Different readings of the same pages. They repeat each other, so only the largest count matters. */
  readings: string[][];
  /** Lines that belong together. Only what reaches over a line end is counted here. */
  wrapped: Paragraph[];
  /** Phone numbers only their place gives away, see `isBareMobile`. Added to those in the text. */
  phones: number;
  flags: Set<'gps' | 'media' | 'images_inside' | 'unreadable'>;
  /** Called after each part of a file, so that its findings survive if a later part ends the process. */
  checkpoint(): void;
}

function decode(encoding: string, data: Uint8Array): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(data);
  } catch {
    return null;
  }
}

/** Text in another legacy encoding often decodes as Big5 too, but mostly into its rare characters. */
function decodeBig5(data: Uint8Array): string | null {
  let pairs = 0;
  let rare = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] < 0x80) continue;
    pairs++;
    if (data[i] >= 0xc7 || data[i] < 0xa1) rare++;
    i++;
  }
  return rare * 5 > pairs ? null : decode('big5', data);
}

/** The text of a file, or null when it is not text in an encoding we know. */
export function decodeText(data: Uint8Array): string | null {
  const text =
    data[0] === 0xff && data[1] === 0xfe ? decode('utf-16le', data)
      : data[0] === 0xfe && data[1] === 0xff ? decode('utf-16be', data)
        : decode('utf-8', data) ?? decodeBig5(data);
  return text === null || text.includes('\0') ? null : text;
}

/**
 * Every reading of a small binary block (tags, EXIF) that could contain text. The wrong readings are
 * noise that matches nothing, so the block's exact layout does not matter.
 */
export function looseText(data: Uint8Array): string {
  const readings = [decode('utf-8', data) ?? decodeBig5(data) ?? new TextDecoder('utf-8').decode(data)];
  for (const encoding of ['utf-16le', 'utf-16be']) {
    for (const from of [0, 1]) readings.push(new TextDecoder(encoding).decode(data.subarray(from)));
  }
  return readings.join('\n');
}

export const latin1 = (data: Uint8Array): string => Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1');
