import type * as PdfJs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { startsNewItem, type Paragraph } from './scan-wrap.ts';

export interface Glyph { originalCharCode: number; unicode: string; width: number; vmetric: number[] | null; isSpace: boolean }
export interface LoadedFont { composite?: boolean; vertical?: boolean; fontMatrix?: number[] }
export interface Operators { fnArray: number[]; argsArray: unknown[][] }

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (m: Matrix, n: ArrayLike<number>): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

/** Gaps, in units of the font size. */
const TOUCHING = 0.12;
const SAME_SPACING = 0.15;
const MAX_SPACING = 3;
const COLUMN = 1.2;

/** From this gap on, evenly spaced characters are boxes of a form or columns of a table. */
const BOXES = 0.6;
/** So many rows of single characters below each other are a table. */
const TABLE_ROWS = 8;

interface Point { x: number; y: number }
interface Place { from: Point; to: Point; dx: number; dy: number; size: number }

/** Characters drawn one after another on one baseline, with the gap in front of each. */
class Line {
  readonly chars: string[] = [];
  readonly gaps: number[] = [];
  readonly places: Place[] = [];
  /** Set for rows of a table: their single characters stay apart. */
  table = false;
  text = '';
  /** The columns of a line are separated by tabs: where its first one ends and its last one starts. */
  firstEnd = 0;
  lastStart = 0;

  add(text: string, gap: number, place: Place): void {
    this.chars.push(text);
    this.gaps.push(this.gaps.length ? gap : 0);
    this.places.push(place);
  }

  /** In rows of nothing but digits, narrow cells count as boxes too. */
  get boxGap(): number {
    return this.chars.some((c) => /\p{L}/u.test(c)) ? BOXES : TOUCHING;
  }

  get columns(): number {
    const { boxGap } = this;
    return this.gaps.filter((gap) => gap > boxGap).length;
  }

  /**
   * Letters belong together when they touch, or when the gap is about as wide as the ones next to
   * it: letter-spaced text and one digit per box. A wider gap ends a word, a very wide one a column.
   */
  read(): void {
    this.firstEnd = this.chars.length - 1;
    const { boxGap } = this;
    for (let i = 0; i < this.chars.length; i++) {
      const gap = this.gaps[i];
      const around = Math.max(0, Math.min(i > 1 ? this.gaps[i - 1] : Infinity, this.gaps[i + 1] ?? Infinity));
      const usual = around === Infinity || (this.table && around > boxGap) ? 0 : around;
      if (i > 0 && gap > TOUCHING && (gap > usual + SAME_SPACING || gap > MAX_SPACING)) {
        if (gap - usual > COLUMN) {
          this.text += '\t';
          this.firstEnd = Math.min(this.firstEnd, i - 1);
          this.lastStart = i;
        } else {
          this.text += ' ';
        }
      }
      this.text += this.chars[i];
    }
  }
}

function markTables(lines: readonly Line[]): void {
  const sameRow = (a: Line, b: Line) => {
    const [p, q] = [a.places.at(-1)!, b.places.at(-1)!];
    return a.columns === b.columns && Math.abs((q.from.x - p.from.x) * p.dx + (q.from.y - p.from.y) * p.dy) < p.size;
  };
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    if (lines[i].columns >= 7) while (end < lines.length && sameRow(lines[i], lines[end])) end++;
    if (end - i >= TABLE_ROWS) for (const line of lines.slice(i, end)) line.table = true;
    i = end;
  }
}

/** The next line of the same column: right below, in the same size, not just somewhere on the page. */
function continues(above: Line, below: Line): boolean {
  const start = above.places[above.lastStart];
  const end = above.places.at(-1)!;
  const next = below.places[0];
  const { dx, dy, size } = end;
  if (dx * next.dx + dy * next.dy < 0.9 || Math.max(size, next.size) > 1.25 * Math.min(size, next.size)) return false;
  const along = (p: Point) => p.x * dx + p.y * dy;
  const down = (next.from.x - start.from.x) * dy - (next.from.y - start.from.y) * dx;
  const overlap = Math.min(along(end.to), along(below.places[below.firstEnd].to)) - Math.max(along(start.from), along(next.from));
  return down > 0.7 * size && down < 2.2 * size && overlap > 0 && !startsNewItem(below.text);
}

function paragraphsOf(lines: readonly Line[]): Paragraph[] {
  const found: Paragraph[] = [];
  let open: Paragraph = [];
  lines.forEach((line, i) => {
    const columns = line.text.split('\t');
    if (i && continues(lines[i - 1], line)) open.push(columns[0]);
    else open = [columns[0]];
    if (columns.length > 1) {
      if (open.length > 1) found.push(open);
      open = [columns.at(-1)!];
    }
    if (open.length > 1 && !(lines[i + 1] && continues(line, lines[i + 1]))) found.push(open);
  });
  return found;
}

/**
 * The text of a page, put together from the position of every character that is drawn: also where
 * pdf.js leaves it out (beside the visible page, in stamps, patterns and masks) or tears it apart
 * (letter spacing). `read` turns a glyph into text. `paragraphs` are the lines that follow each other,
 * `first` and `last` the first column of the first line and the last column of the last.
 */
export function layoutText(OPS: typeof PdfJs.OPS, operators: Operators, fontOf: (name: string) => LoadedFont, read: (glyph: Glyph, font: LoadedFont, fontName: string) => string): { text: string; paragraphs: Paragraph[]; first: string; last: string } {
  const lines: Line[] = [];
  let line = new Line();
  /** Where the last character ended, which way it ran, and its size. */
  let last: { x: number; y: number; dx: number; dy: number; size: number } | null = null;
  const endLine = () => {
    if (line.chars.length) lines.push(line);
    line = new Line();
    last = null;
  };

  const run = ({ fnArray, argsArray }: Operators) => {
    let state = { ctm: IDENTITY, fontName: '', size: 0, charSpace: 0, wordSpace: 0, stretch: 1, leading: 0, rise: 0 };
    const stack: Array<typeof state> = [];
    let matrix = IDENTITY;
    let x = 0;
    let y = 0;
    let lineX = 0;
    let lineY = 0;
    const move = (dx: number, dy: number) => {
      x = lineX += dx;
      y = lineY += dy;
    };
    const setFont = (name: string, size: number) => {
      state.fontName = name;
      state.size = size;
    };

    const show = (glyphs: Array<Glyph | number | null>) => {
      const font = fontOf(state.fontName);
      const unit = (font.fontMatrix?.[0] ?? 0.001) * state.size;
      const all = multiply(state.ctm, matrix);
      const at = (px: number, py: number) => ({ x: all[0] * px + all[2] * py + all[4], y: all[1] * px + all[3] * py + all[5] });
      const advance = (d: number) => {
        if (font.vertical) y += d;
        else x += d * state.stretch;
      };
      for (const glyph of glyphs) {
        if (typeof glyph === 'number') {
          advance((-glyph * state.size) / 1000);
          continue;
        }
        if (!glyph) continue;
        const from = at(x, y + state.rise);
        advance((font.vertical ? glyph.vmetric?.[0] ?? -1000 : glyph.width) * unit);
        const to = at(x, y + state.rise);
        advance((state.charSpace + (glyph.isSpace ? state.wordSpace : 0)) * (font.vertical ? -1 : 1));

        const text = read(glyph, font, state.fontName);
        if (!text.trim()) continue; // a space only leaves a gap
        const width = Math.hypot(to.x - from.x, to.y - from.y);
        const size = Math.abs(state.size) * (font.vertical ? Math.hypot(all[2], all[3]) : Math.hypot(all[0], all[1])) || width;
        const dx = width ? (to.x - from.x) / width : last?.dx ?? 1;
        const dy = width ? (to.y - from.y) / width : last?.dy ?? 0;
        let gap = 0;
        if (last) {
          const unitSize = Math.max(size, last.size) || 1;
          const along = ((from.x - last.x) * last.dx + (from.y - last.y) * last.dy) / unitSize;
          const across = Math.abs((from.x - last.x) * last.dy - (from.y - last.y) * last.dx) / unitSize;
          if (across > 0.5 || along < -0.5 || dx * last.dx + dy * last.dy < 0.9) endLine();
          else gap = along;
        }
        line.add(text, gap, { from, to, dx, dy, size });
        last = { ...to, dx, dy, size };
      }
    };

    fnArray.forEach((op, i) => {
      const args = argsArray[i] as never[];
      switch (op) {
        case OPS.save:
          stack.push({ ...state });
          break;
        case OPS.restore:
        case OPS.paintFormXObjectEnd:
        case OPS.endAnnotation:
          state = stack.pop() ?? state;
          break;
        case OPS.transform:
          state.ctm = multiply(state.ctm, args);
          break;
        case OPS.paintFormXObjectBegin:
          stack.push({ ...state });
          if (args[0]) state.ctm = multiply(state.ctm, args[0]);
          break;
        case OPS.beginAnnotation:
          endLine();
          stack.push({ ...state });
          for (const m of [args[2], args[3]]) if (m) state.ctm = multiply(state.ctm, m);
          break;
        case OPS.beginText:
          matrix = IDENTITY;
          x = y = lineX = lineY = 0;
          break;
        case OPS.setTextMatrix:
          matrix = [...(args.length === 1 ? (args[0] as ArrayLike<number> & Iterable<number>) : args)] as Matrix;
          x = y = lineX = lineY = 0;
          break;
        case OPS.moveText:
          move(args[0], args[1]);
          break;
        case OPS.setLeadingMoveText:
          state.leading = args[1];
          move(args[0], args[1]);
          break;
        case OPS.setLeading:
          state.leading = -args[0];
          break;
        case OPS.nextLine:
          move(0, state.leading);
          break;
        case OPS.setFont:
          setFont(args[0], args[1]);
          break;
        case OPS.setGState:
          for (const [key, value] of args[0] as Array<[string, [string, number]]>) if (key === 'Font') setFont(value[0], value[1]);
          break;
        case OPS.setCharSpacing:
          state.charSpace = args[0];
          break;
        case OPS.setWordSpacing:
          state.wordSpace = args[0];
          break;
        case OPS.setHScale:
          state.stretch = args[0] / 100;
          break;
        case OPS.setTextRise:
          state.rise = args[0];
          break;
        case OPS.showText:
          show(args[0]);
          break;
        case OPS.setFillColorN:
        case OPS.setStrokeColorN:
          // A pattern brings its own list of operators.
          for (const inner of args as unknown as Array<Partial<Operators> | null>) {
            if (!inner?.fnArray || !inner.argsArray) continue;
            endLine();
            run(inner as Operators);
            endLine();
          }
          break;
      }
    });
  };
  run(operators);
  endLine();
  markTables(lines);
  for (const each of lines) each.read();
  const seen = lines.filter((each, i) => each.text !== lines[i - 1]?.text); // bold and shadows are often drawn as copies
  return { text: seen.map((each) => each.text).join('\n'), paragraphs: paragraphsOf(seen), first: seen[0]?.text.split('\t')[0] ?? '', last: seen.at(-1)?.text.split('\t').at(-1) ?? '' };
}
