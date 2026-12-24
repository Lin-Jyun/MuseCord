/** A mobile number that a spreadsheet stored as a number, which drops the leading 0. */
export const isBareMobile = (cell: string): boolean => /^9\d{8}(?:\.0*)?$/.test(cell.trim());

const PHONE_HEADER = /電話|手機|聯絡|phone|(?<!auto)mobile|(?<![a-z])tel(?![a-z])/i;

/** Rows of a CSV file. Quoted cells may contain separators and line ends. */
function* csvRows(text: string): Generator<string[]> {
  const start = text.slice(0, 4096);
  const separator = [',', ';', '\t', '|'].reduce((best, s) => (start.split(s).length > start.split(best).length ? s : best));
  let row: string[] = [];
  for (let at = 0; at < text.length;) {
    let cell = '';
    if (text[at] === '"') {
      const from = at + 1;
      do at = text.indexOf('"', at + 1) + 1 || text.length + 1; while (text[at] === '"');
      cell = text.slice(from, at - 1);
    }
    let end = at;
    while (end < text.length && text[end] !== separator && text[end] !== '\n' && text[end] !== '\r') end++;
    row.push(cell + text.slice(at, end));
    at = end + 1;
    if (text[end] === separator && at < text.length) continue;
    yield row;
    row = [];
  }
}

/** Mobile numbers without their leading 0, in the columns whose header names a phone. */
export function countBareMobiles(csv: string): number {
  let columns: number[] | null = null;
  let single: number[] | null = null;
  let count = 0;
  let countSingle = 0;
  for (const row of csvRows(csv)) {
    const filled = row.filter((cell) => cell.trim()).length;
    if (!filled) continue;
    const named = () => row.flatMap((cell, i) => (PHONE_HEADER.test(cell.normalize('NFKC')) ? [i] : []));
    // The header is the first row with several cells: a title may stand above it.
    if (columns) count += columns.filter((i) => isBareMobile(row[i] ?? '')).length;
    else if (filled > 1) columns = named();
    else if (single) countSingle += single.filter((i) => isBareMobile(row[i] ?? '')).length;
    else single = named();
    if (columns?.length === 0) return 0;
  }
  return columns ? count : countSingle;
}
