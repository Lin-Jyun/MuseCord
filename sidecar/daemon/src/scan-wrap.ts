import { FILE_PATTERNS, findAll, maskIdentifiers, normalizeForFile, type PatternKind, type PrivacyCounts, type Span } from './privacy.ts';

/** Lines of one paragraph, in reading order. */
export type Paragraph = string[];

/** A list entry, heading, table row or code fence starts something new. */
const NEW_ITEM = /^\s*(?:[-*+•·▪]\s|\d{1,3}[.)、]\s|#|\||```)/;
export const startsNewItem = (line: string): boolean => NEW_ITEM.test(line);
/** Tabs and wide gaps separate columns. */
const COLUMNS = /\t| {3}/;

/** Paragraphs of a text file whose lines end where the writer or an editor broke them. */
export function textParagraphs(text: string): Paragraph[] {
  const found: Paragraph[] = [];
  let open: Paragraph = [];
  for (const line of text.split(/\r\n|[\n\v\f\r\x85\u2028\u2029]/)) {
    const columns = COLUMNS.test(line.trim());
    if (!line.trim() || columns || startsNewItem(line)) {
      if (open.length > 1) found.push(open);
      open = [];
    }
    if (line.trim() && !columns) open.push(line);
  }
  if (open.length > 1) found.push(open);
  return found;
}

/** The first match has to reach over the line end, so both sides must look like parts of one. */
const TAIL = /(?:[a-z0-9_@:=+/()~%.-]|密碼(?:是|為)?)$/i;
const HEAD = /^[a-z0-9_@+/(~.-]/i;
const NEAR = 60;
/** Everything we look for has a digit, an @, or the start of a key nearby; most line ends have none. */
const WORTH_JOINING = /[\d@]|(?<![a-z])(?:sk|pk|rk|gh[opsur]|hf|npm|xai|glpat|xox[a-z])[-_]/i;

const hasLetter = (line: string): boolean => /\p{L}/u.test(line);
/** The last line of a page and the first of the next, unless they only hold numbers, as tables do. */
export const overPageEnd = (last: string, first: string): Paragraph[] =>
  ((hasLetter(last) || hasLetter(first)) && !startsNewItem(first) ? [[last, first]] : []);

/** "api_key:" or "bearer" and an ordinary word in the next line are a label and its text. */
function isLabelOnly(match: string): boolean {
  const value = match.split(/[\s:=]+/).at(-1)!;
  return value !== match && !match.startsWith('-----') && !(/\d/.test(value) && hasLetter(value));
}

type Join = 'none' | 'spaced' | 'both';

/** Lists of numbers are no paragraphs. One number alone in a narrow cell may still have two lines. */
function joinOf(lines: readonly string[], numeric: readonly boolean[], i: number): Join {
  const tail = lines[i - 1];
  const head = lines[i];
  if (!TAIL.test(tail) || !HEAD.test(head)) return 'none';
  let before = '';
  for (let k = i - 1; k >= 0 && before.length < NEAR; k--) before = lines[k] + before;
  let after = '';
  for (let k = i; k < lines.length && after.length < NEAR; k++) after += lines[k];
  if (!WORTH_JOINING.test(before.slice(-NEAR) + after.slice(0, NEAR))) return 'none';
  if (!numeric[i - 1] || !numeric[i] || /\d-$/.test(tail)) return 'both';
  if (numeric[i - 2] || numeric[i + 1]) return 'none';
  return tail.length > head.length ? 'both' : 'spaced'; // a broken number fills its first line
}

/**
 * Count what only appears when the lines of a paragraph are put together again. Whatever a single
 * line already contains is left out, since it is counted there. Keywords need none of this: they
 * ignore line ends anyway.
 */
export function countWrapped(paragraphs: readonly Paragraph[]): PrivacyCounts {
  /** Where each line starts in each text. */
  const starts = { apart: [] as number[], direct: [] as number[], spaced: [] as number[] };
  const pieces = { apart: [] as string[], direct: [] as string[], spaced: [] as string[] };
  /** The same without identifiers, which only show in whole lines. */
  const masked = { apart: [] as string[], direct: [] as string[], spaced: [] as string[] };
  const length = { apart: 0, direct: 0, spaced: 0 };
  const add = (key: 'apart' | 'direct' | 'spaced', between: string, line: string, maskedLine: string) => {
    pieces[key].push(between, line);
    masked[key].push(between, maskedLine);
    starts[key].push(length[key] + between.length);
    length[key] += between.length + line.length;
  };
  for (const paragraph of paragraphs) {
    const lines = paragraph.map((l) => normalizeForFile(l).trim());
    const numeric = lines.map((l) => l !== '' && !hasLetter(l));
    const joins = lines.map((_, i) => (i ? joinOf(lines, numeric, i) : 'none'));
    lines.forEach((line, i) => {
      if (joins[i] === 'none' && (joins[i + 1] ?? 'none') === 'none') return; // joined to nothing
      const maskedLine = maskIdentifiers(line);
      add('apart', '\0', line, maskedLine);
      add('direct', joins[i] === 'both' ? '' : '\0', line, maskedLine);
      add('spaced', joins[i] === 'none' ? '\0' : ' ', line, maskedLine);
    });
  }
  if (!starts.apart.length) return {};

  const lineAt = (list: readonly number[], at: number) => {
    let low = 0;
    let high = list.length;
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (list[middle] <= at) low = middle;
      else high = middle;
    }
    return low;
  };
  const counts: PrivacyCounts = {};
  for (const [kind, { patterns, numbers }] of Object.entries(FILE_PATTERNS) as Array<[PatternKind, (typeof FILE_PATTERNS)[PatternKind]]>) {
    const textOf = (key: 'apart' | 'direct' | 'spaced') => (numbers ? maskIdentifiers(masked[key].join('')) : pieces[key].join(''));
    /** Matches within one line, as line and offsets. */
    const own = new Map<number, Span[]>();
    for (const [from, to] of findAll(textOf('apart'), patterns)) {
      const line = lineAt(starts.apart, from);
      const list = own.get(line) ?? [];
      if (!list.length) own.set(line, list);
      list.push([from - starts.apart[line], to - starts.apart[line]]);
    }
    const crossed = new Set<number>();
    for (const key of ['direct', 'spaced'] as const) {
      const text = textOf(key);
      for (const [from, to] of findAll(text, patterns)) {
        const first = lineAt(starts[key], from);
        const last = lineAt(starts[key], to - 1);
        if (first === last || crossed.has(first)) continue;
        // One letter at a line end is a word, not the start of an ID.
        if (kind === 'pii_tw_id' && starts[key][first + 1] - from < 2) continue;
        if (kind === 'pii_secret' && isLabelOnly(text.slice(from, to))) continue;
        let known = false;
        for (let line = first; line <= last && !known; line++) {
          const base = starts[key][line];
          known = (own.get(line) ?? []).some(([a, b]) => base + a < to && base + b > from);
        }
        if (!known) crossed.add(first);
      }
    }
    if (crossed.size) counts[kind] = crossed.size;
  }
  return counts;
}
