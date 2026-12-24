import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import sea from 'node:sea';
import type * as PdfJs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { layoutText, type Glyph, type LoadedFont, type Operators } from './scan-layout.ts';
import { scanPdfStreams } from './scan-pdf-streams.ts';
import type { Collected } from './scan-text.ts';
import { overPageEnd, textParagraphs } from './scan-wrap.ts';
import { xmlText } from './scan-xml.ts';

/** pdf.js carries on after these, but part of the text may be missing. */
const INCOMPLETE = new RegExp([
  'ignoring (?:XObject|errors|ToUnicode|sub-stream|ExtGState|textContent|annotation data|CIDToGIDMap)', 'Ignoring circular reference', 'Skipping invalid',
  'Indexing all PDF objects', 'invalid /Pages tree', 'Search depth limit', 'Invalid stream', 'Filter ".*" is ', 'Unable to (?:load|read document outline|read optional content)',
  'is not available', 'ensureStateFont', 'loadFont - ', 'fetching ".*" font file', 'Failed to (?:parse|compile) font', 'Unable to detect correct font', 'Error during font loading',
  '_parsedAnnotations: ', 'collectFieldObjects: ',
].join('|'));
const PICTURE_SKIPPED = 'Image exceeded maximum allowed size';
/** Letters of scripts we expect. Glyph numbers read as characters land in all the others as well. */
const EXPECTED = /^[\p{Script=Latin}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Hangul}\p{Script=Greek}\p{Script=Cyrillic}\p{P}\p{S}\p{N}\p{Z}\p{M}\p{Cf}\t\n\r]*$/u;
const NO_CHARACTER = /[\p{Co}\p{Cn}\ufffd]|(?![\t\n\r])\p{Cc}/u;
/** A few signs without a known character are bullets or logos; more than that is text. */
const MAX_UNKNOWN_GLYPHS = 3;

interface State {
  /** Pictures met so far. */
  pictures: number;
  /** A font used an encoding whose codes are Unicode themselves. */
  unicodeCodes: boolean;
  /** Strings of the annotations, which form fields repeat. */
  noted: Set<string>;
  /** Of the page before. */
  lastLine: string;
}

/** Character maps for Chinese, Japanese and Korean fonts that do not bring their own. */
function readMap(filename: string): Uint8Array {
  if (!/^[\w-]+\.bcmap$/.test(filename)) throw new Error('pdf: unknown map');
  if (sea.isSea()) return new Uint8Array(sea.getRawAsset(`cmaps/${filename}`)).slice();
  const root = path.dirname(createRequire(typeof __filename === 'string' ? __filename : import.meta.url).resolve('pdfjs-dist/package.json'));
  return new Uint8Array(fs.readFileSync(path.join(root, 'cmaps', filename)));
}

const UNICODE_MAP = /^Uni.*-(?:UCS2|UTF16)-/;

/** Every string in a pdf.js answer, whatever its shape. */
function strings(value: unknown, found = new Set<string>(), seen = new Set<unknown>()): Set<string> {
  if (typeof value === 'string') found.add(value);
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value) || seen.has(value)) return found;
  seen.add(value);
  const inner = value instanceof Map ? [...value.entries()].flat() : value instanceof Set ? [...value] : Object.values(value);
  for (const v of inner) strings(v, found, seen);
  return found;
}

/**
 * PDF text and everything around it: annotations, form fields, bookmarks, alternative text, document
 * information and XMP. Runs pdf.js on this thread; the caller's process is what limits it.
 */
export async function scanPdf(data: Uint8Array, out: Collected): Promise<void> {
  const tail = Buffer.from(data.subarray(-1024)).toString('latin1');
  if (Buffer.from(data.subarray(0, 5)).toString('latin1') !== '%PDF-' || !tail.includes('%%EOF')) throw new Error('pdf: damaged');

  const state: State = { pictures: 0, unicodeCodes: false, noted: new Set(), lastLine: '' };
  class MapReader {
    async fetch(request: { kind: string; filename: string }): Promise<Uint8Array> {
      if (request.kind !== 'cMapUrl') throw new Error('pdf: not bundled');
      state.unicodeCodes ||= UNICODE_MAP.test(request.filename);
      return readMap(request.filename);
    }
  }
  const original = console.warn;
  console.warn = (message: unknown) => {
    if (String(message).includes(PICTURE_SKIPPED)) state.pictures++;
    else if (INCOMPLETE.test(String(message))) out.flags.add('unreadable');
  };
  try {
    // Loaded only here: the daemon itself never needs it.
    // @ts-expect-error the minified build has no types
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
    // @ts-expect-error the minified build has no types
    const pdfjs: typeof PdfJs = await import('pdfjs-dist/legacy/build/pdf.min.mjs');
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(data), // pdf.js takes the buffer over
      BinaryDataFactory: MapReader,
      maxImageSize: 0, // pictures are noticed, not decoded
      fontExtraProperties: true,
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      useWasm: false,
      verbosity: pdfjs.VerbosityLevel.WARNINGS,
    } as Parameters<typeof pdfjs.getDocument>[0]).promise;
    if (doc.numPages < 1) out.flags.add('unreadable');
    const xmpText = await scanDocument(doc, out); // first, so that a broken page cannot hide it
    scanPdfStreams(data, xmpText, out);
    out.checkpoint();
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      await scanPage(pdfjs, page, state, out);
      page.cleanup();
      out.checkpoint();
    }
    out.attributes.push(...[...strings(await doc.getFieldObjects())].filter((s) => !state.noted.has(s)));
  } finally {
    if (state.pictures) out.flags.add('images_inside');
    console.warn = original;
  }
}

/** Returns the text of the document's XMP. */
async function scanDocument(doc: PdfJs.PDFDocumentProxy, out: Collected): Promise<string> {
  const { info, metadata } = await doc.getMetadata() as unknown as { info: Record<string, unknown>; metadata: { getRaw(): string } | null };
  if (info.EncryptFilterName || info.IsXFAPresent || info.IsCollectionPresent) out.flags.add('unreadable');
  const { Creator, Producer, ...rest } = info; // program names, see `Collected.attributes`
  out.attributes.push(...strings([Creator, Producer]));
  out.text.push(...strings(rest));
  const xmp = metadata ? xmlText(metadata.getRaw()) : { text: '', attributes: '' };
  out.text.push(xmp.text);
  out.attributes.push(xmp.attributes);
  if (await doc.getAttachments()) out.flags.add('unreadable');
  if (info.IsAcroFormPresent && !(await doc.getFieldObjects())) out.flags.add('unreadable'); // a form pdf.js cannot show us
  out.attributes.push(...strings([await doc.getJSActions(), await doc.getPageLabels()]));
  out.text.push(...strings(await doc.getOutline()));
  out.text.push(...[...(await doc.getOptionalContentConfig())].map(([, layer]) => String((layer as { name?: string }).name ?? '')));
  out.attributes.push(...destinationNames(await doc.getDestinations()));
  out.attributes.push(...strings(await doc.getOpenAction()));
  return xmp.text;
}

function destinationNames(destinations: unknown): string[] {
  if (destinations instanceof Map) return [...destinations.keys()].map(String);
  return Object.keys(destinations ?? {});
}

async function scanPage(pdfjs: typeof PdfJs, page: PdfJs.PDFPageProxy, state: State, out: Collected): Promise<void> {
  const picturesBefore = state.pictures;
  const texts: string[] = [];
  const { OPS } = pdfjs;
  const operators = await page.getOperatorList() as unknown as Operators;
  const { fnArray, argsArray } = operators;
  const drawnAnnotations = new Set(fnArray.flatMap((op, i) => (op === OPS.beginAnnotation ? [argsArray[i][0]] : [])));
  for (const annotation of await page.getAnnotations({ intent: 'any' })) { // hidden ones too
    if (annotation.subtype === 'FileAttachment') out.flags.add('unreadable');
    // What people wrote is text; the rest is addresses and format names.
    const { titleObj, contentsObj, richText, textContent, fieldValue, ...rest } = annotation;
    const written = strings([titleObj?.str, contentsObj?.str, richText, textContent, fieldValue]);
    written.delete('');
    const other = strings(rest);
    // Its text is read with the rest of the page below, unless pdf.js does not draw it.
    if (annotation.subtype !== 'Widget' && annotation.hasAppearance && !written.size && !drawnAnnotations.has(annotation.id)) out.flags.add('unreadable');
    texts.push(...written);
    out.attributes.push(...[...other].filter((s) => !written.has(s)));
    for (const s of [...written, ...other]) state.noted.add(s);
  }
  out.attributes.push(...strings([await page.getStructTree(), await page.getJSActions()]));

  const line: string[] = [];
  let height = 0;
  for (const item of (await page.getTextContent()).items) {
    if (!('str' in item)) continue;
    // A wide gap separates table columns: keep their numbers from reading as one.
    line.push(item.str === ' ' && item.width > height * 1.5 ? '\t' : item.str);
    if (item.hasEOL) line.push('\n');
    if (item.str.trim()) height = item.height;
  }
  const drawing = new Set<number>([
    OPS.constructPath, OPS.rawFillPath, OPS.shadingFill, OPS.showText, OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
    OPS.paintInlineImageXObjectGroup, OPS.paintImageMaskXObjectGroup, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask,
  ].filter((op) => op !== undefined));
  const drawn = fnArray.some((op) => drawing.has(op));

  const codes = new Map<string, Map<number, string>>();
  const fontOf = (name: string) => page.commonObjs.get(name) as LoadedFont;
  const { text: layout, paragraphs, first, last } = layoutText(OPS, operators, fontOf, (glyph, _font, name) => {
    let used = codes.get(name);
    if (!used) codes.set(name, used = new Map());
    used.set(glyph.originalCharCode, glyph.unicode);
    return glyph.unicode;
  });
  // Some files (reportlab's MSung-Light) name the wrong character collection, which garbles the
  // text; the codes are still right.
  const byCode = state.unicodeCodes ? layoutText(OPS, operators, fontOf, (glyph, font) => (font.composite ? codeText(glyph.originalCharCode) : glyph.unicode)).text : '';
  [[line.join(''), ...texts].join('\n'), layout, byCode].forEach((text, i) => (out.readings[i] ??= []).push(text));
  out.wrapped.push(...paragraphs, ...overPageEnd(state.lastLine, first));
  state.lastLine = last;
  for (const text of texts) if (/[\n\r]/.test(text)) out.wrapped.push(...textParagraphs(text)); // comments and form fields
  for (const [name, used] of codes) {
    if (unknownGlyphs(used, fontOf(name)) > MAX_UNKNOWN_GLYPHS) out.flags.add('unreadable');
  }
  // Scans and letters drawn as shapes: there is something to see but nothing to read.
  if (!layout.trim() && (drawn || state.pictures > picturesBefore)) out.flags.add('unreadable');
}

const codeText = (code: number) => (code > 0xffff ? String.fromCharCode(code >>> 16, code & 0xffff) : String.fromCharCode(code));

/**
 * How many different glyphs have no known character. For a font without any map pdf.js returns the
 * glyph numbers themselves; that shows when some of them make no sense as characters.
 */
function unknownGlyphs(used: Map<number, string>, font: LoadedFont): number {
  const numbers = font.composite && [...used].every(([code, unicode]) => unicode === String.fromCharCode(code));
  if (numbers && [...used.values()].some((u) => !EXPECTED.test(u))) return used.size;
  return [...used.values()].filter((u) => NO_CHARACTER.test(u)).length;
}
