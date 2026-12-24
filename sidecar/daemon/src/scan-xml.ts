import { decodeText } from './scan-text.ts';

/** Elements that wrap text inside a paragraph or cell: their end does not end the text. */
const INLINE = new Set([
  't', 'r', 'delText', 'instrText', 'hyperlink', 'ins', 'del', 'moveFrom', 'moveTo', 'smartTag', 'sdt', 'sdtContent',
  'fldSimple', 'fld', 'customXml', 'dir', 'bdo', 'ruby', 'rubyBase', 'rt', 'span',
]);
/** Formulas and field codes, which can load content from elsewhere. */
const CODE = new Set(['instrText', 'f', 'formula', 'formula1', 'formula2', 'definedName', 'calculatedColumnFormula']);
const SPACE_COUNTS = new Set(['t', 'delText', 'instrText', 'span']);
/** Ends a line inside a paragraph, unlike "\n", which ends the paragraph. */
export const LINE_BREAK = '\u2028';
const SPACERS: Record<string, string> = { tab: '\t', ptab: '\t', br: LINE_BREAK, cr: LINE_BREAK, noBreakHyphen: '-' };
/** Fonts that show signs instead of the characters they are given. */
const SIGN_FONT = /symbol|dings/i;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function unescape(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

const TOKEN_RE = /<!--([\s\S]*?)-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([^\s<>\/=!?]+)((?:[^<>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gy;
const ATTRIBUTE_RE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export interface XmlVisitor {
  open?(name: string, attributes: Map<string, string>): void;
  /** `text` puts together what the element contained. */
  close?(name: string, text: () => string): void;
}

/**
 * All text and attribute values of an XML part. Text of one paragraph or cell is joined; each ends
 * with a line end. Throws on anything that is not plain well-formed markup, including DOCTYPE.
 */
export function xmlText(xml: string | Uint8Array, visitor: XmlVisitor = {}): { text: string; attributes: string; code: string } {
  const source = typeof xml === 'string' ? xml : decodeText(xml);
  if (source === null) throw new Error('xml: not text');
  const text: string[] = [];
  /** Text the reader does not see in place. Kept apart so that it cannot split the visible text. */
  const deleted: string[] = [];
  const code: string[] = [];
  const attributes: string[] = [];
  const open: string[] = [];
  /** How much text there was when the element was opened: one without text of its own ends nothing. */
  const openedAt: Array<[number, number, number]> = [];

  TOKEN_RE.lastIndex = 0;
  let at = 0;
  for (let m = TOKEN_RE.exec(source); m; m = TOKEN_RE.exec(source)) {
    at = TOKEN_RE.lastIndex;
    const [, comment, cdata, slash, tag, rest, chars] = m;
    if (tag !== undefined) {
      const name = tag.slice(tag.indexOf(':') + 1);
      if (slash) {
        if (open.pop() !== tag) throw new Error('xml: tags do not match');
        const [textBefore, deletedBefore, codeBefore] = openedAt.pop()!;
        visitor.close?.(name, () => text.slice(textBefore).join(''));
        if (INLINE.has(name)) continue;
        if (text.length > textBefore) text.push('\n');
        if (deleted.length > deletedBefore) deleted.push('\n');
        if (code.length > codeBefore) code.push('\n');
        continue;
      }
      const named = new Map<string, string>();
      for (const a of rest.matchAll(ATTRIBUTE_RE)) {
        const value = unescape(a[2] ?? a[3]);
        named.set(a[1].slice(a[1].indexOf(':') + 1), value);
        // Sizes and generated ids: too short for a phone number written out, but they look like one.
        if (!/^-?\d{1,9}$/.test(value)) attributes.push(value);
      }
      visitor.open?.(name, named);
      if (name === 'fldChar') code.push('\n'); // fields can be nested
      if (name === 'fldSimple') code.push(named.get('instr') ?? '', '\n');
      if (SPACERS[name]) text.push(SPACERS[name]);
      if (name === 'txbxContent') text.push('\n'); // a text box is anchored in the middle of other text
      const symbol = name === 'sym' ? parseInt(named.get('char') ?? '', 16) : 0;
      if (symbol >= 0x20 && symbol < 0xe000 && !SIGN_FONT.test(named.get('font') ?? '')) text.push(String.fromCharCode(symbol));
      if (!rest.endsWith('/')) {
        open.push(tag);
        openedAt.push([text.length, deleted.length, code.length]);
      }
    } else if (chars !== undefined || cdata !== undefined) {
      const parent = open.at(-1) ?? '';
      const name = parent.slice(parent.indexOf(':') + 1);
      // White space between elements is layout, except where the format says it is text.
      if (cdata === undefined && !SPACE_COUNTS.has(name) && !chars.trim()) continue;
      const value = (cdata ?? unescape(chars)).replace(/\r\n?|\n/g, name === 't' ? LINE_BREAK : '\n');
      if (CODE.has(name)) code.push(value);
      else (name === 'delText' ? deleted : text).push(value);
    } else if (comment !== undefined) {
      attributes.push(comment);
    }
  }
  if (at !== source.length || open.length) throw new Error('xml: broken markup');
  const codes = code.join('');
  return { text: `${text.join('')}\n${deleted.join('')}\n${codes}`, attributes: attributes.join('\n'), code: codes };
}
