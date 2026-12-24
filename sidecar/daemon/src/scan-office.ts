import { createHash } from 'node:crypto';
import { isBareMobile } from './scan-csv.ts';
import { scanMedia } from './scan-media.ts';
import { looseText, type Collected } from './scan-text.ts';
import { textParagraphs } from './scan-wrap.ts';
import { LINE_BREAK, xmlText, type XmlVisitor } from './scan-xml.ts';
import { readZip } from './scan-zip.ts';

const LIMITS = { maxEntries: 10_000, maxBytes: 50 * 1024 * 1024 };
const FOLDERS: Record<string, string> = { docx: 'word/', xlsx: 'xl/', pptx: 'ppt/' };
const PICTURES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'emf', 'wmf', 'svg', 'ico', 'wdp', 'jfif', 'heic']);
const RECORDINGS = new Set(['mp3', 'wav', 'mp4', 'm4a', 'm4v', 'mov', 'wma', 'wmv', 'avi', 'mpg', 'mpeg', 'aac', 'ogg']);
/** Preview pictures that python-docx and python-pptx put unchanged into every file they make. */
const TEMPLATE_THUMBNAILS = new Set([
  '96367138dc44ce09bf2c8f0f8e49348a1478d2c5c0af69bbc2bbc38b63cdcead',
  '116f9aa8ea038e39ef47ee99a23592ab569cf77feafecd0a30e222369e931d25',
]);

/** Excel functions that fetch or start something. Looked for in quoted text too: quotes can be built to hide them. */
const EXCEL_FETCHES = /\b(?:WEBSERVICE|IMAGE|RTD|CALL|REGISTER(?:\.ID)?|EXEC|CUBE\w+|STOCKHISTORY|PY)\s*\(/i;
/** Excel formulas that start a program or read from another file. Text in quotes is removed first, where it is clear what is quoted. */
const EXCEL_REACHES_OUT = new RegExp([
  "[\\w.]\\|(?:'[^'\\n]*'|[^\\s'\"|!]+)!", // DDE: program|topic!item
  '\\[[^\\[\\]\\n]*\\.(?:xl[a-z]{1,2}|csv|ods|mdb|accdb)\\]', // another workbook
  "'[^'\\n]*(?:\\\\\\\\|://)[^'\\n]*'!", // a path or address
].join('|'), 'i');
const INDIRECT_REACHES_OUT = /\bINDIRECT\s*\([^\n]*(?:\[|:\/\/|\\\\)/i;
const WORD_REACHES_OUT = /^\s*(?:INCLUDEPICTURE|INCLUDETEXT|INCLUDE|IMPORT|DDE|DDEAUTO|LINK|DATABASE|RD)\b/im;

function reachesOut(ext: string, code: string): boolean {
  if (ext !== 'xlsx') return WORD_REACHES_OUT.test(code);
  // A text over two lines, or a sheet name with a quotation mark, makes the pairs ambiguous.
  const unclear = /'[^'\n]*"[^'\n]*'!/.test(code) || code.split('\n').some((line) => line.split('"').length % 2 === 0);
  const formulas = unclear ? code : code.replace(/"(?:[^"\n]|"")*"/g, '""');
  return EXCEL_FETCHES.test(code) || EXCEL_REACHES_OUT.test(formulas) || INDIRECT_REACHES_OUT.test(code);
}

/** Queries, database connections, links to other files, and add-ins. */
const OUTSIDE_PARTS = /^xl\/(?:connections\.xml|querytables\/|externallinks\/)|\/webextensions\//;

/** Word, Excel and PowerPoint files: the text of every part, whether the reader shows it or not. */
export function scanOffice(ext: string, data: Uint8Array, out: Collected): void {
  let hasTypes = false;
  let hasFolder = false;
  for (const part of readZip(data, LIMITS)) {
    const name = part.name.toLowerCase();
    if (name.endsWith('/')) continue;
    const type = name.slice(name.lastIndexOf('.') + 1);
    hasTypes ||= name === '[content_types].xml';
    hasFolder ||= name.startsWith(FOLDERS[ext]);

    if (name.includes('/embeddings/') || name.includes('vbaproject') || OUTSIDE_PARTS.test(name)) {
      out.flags.add('unreadable');
    } else if (type === 'xml' || type === 'rels' || type === 'vml') {
      const found = xmlText(part.data, type === 'rels' ? linkVisitor(out) : ext === 'xlsx' ? cellVisitor(out) : {});
      if (reachesOut(ext, found.code)) out.flags.add('unreadable');
      out.text.push(found.text);
      out.attributes.push(found.attributes);
      for (const paragraph of found.text.split('\n')) if (paragraph.includes(LINE_BREAK)) out.wrapped.push(...textParagraphs(paragraph));
      if (name === '[content_types].xml' && /macroenabled|vbaproject|oleobject/i.test(found.attributes)) out.flags.add('unreadable');
    } else if (PICTURES.has(type)) {
      if (TEMPLATE_THUMBNAILS.has(createHash('sha256').update(part.data).digest('hex'))) continue;
      out.flags.add('images_inside');
      scanInner(type, part.data, out);
    } else if (RECORDINGS.has(type)) {
      out.flags.add('media');
      scanInner(type, part.data, out);
    } else if (name.includes('/printersettings/')) {
      out.attributes.push(looseText(part.data)); // printer and sometimes user names
    } else {
      out.flags.add('unreadable');
    }
    out.checkpoint();
  }
  if (!hasTypes || !hasFolder) throw new Error('office: not this kind of file');
}

/** Anything loaded from elsewhere, except plain links. */
function linkVisitor(out: Collected): XmlVisitor {
  return {
    open(name, attributes) {
      const external = name === 'Relationship' && attributes.get('TargetMode')?.toLowerCase() === 'external';
      if (external && !attributes.get('Type')?.endsWith('/hyperlink')) out.flags.add('unreadable');
    },
  };
}

/** Cells that hold nothing but a mobile number without its leading 0, and signs of outside data. */
function cellVisitor(out: Collected): XmlVisitor {
  let type = '';
  return {
    open(name, attributes) {
      if (name === 'c') type = attributes.get('t') ?? 'n';
      // Power Query, and pivot tables that ask a database.
      if (name === 'DataMashup' || (name === 'cacheSource' && attributes.get('type') === 'external')) out.flags.add('unreadable');
    },
    close(name, text) {
      // "si" is a shared text; a cell of type "s" only holds its number.
      if (name !== 'si' && (name !== 'c' || type === 's')) return;
      const value = text().trim();
      if (isBareMobile(name === 'c' && type === 'n' ? String(Number(value)) : value)) out.phones++;
    },
  };
}

/** Position and text in the picture's own metadata. A picture we cannot take apart is only a picture. */
function scanInner(type: string, data: Uint8Array, out: Collected): void {
  const inner: Collected = { ...out, flags: new Set() };
  try {
    scanMedia(type, data, inner);
  } catch { /* already reported as a picture or recording */ }
  if (inner.flags.has('gps')) out.flags.add('gps');
}
