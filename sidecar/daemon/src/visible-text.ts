// Text from other people, reduced to what a reader can see.

/** Stacked accents can be drawn over the lines around them. */
const flatten = (text: string) => text.replace(/(\p{M}{2})\p{M}+/gu, '$1');

/** One line without control, text-direction or invisible characters. */
export function oneLine(text: string, max = Infinity): string {
  const chars = [...flatten(text
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, ''))
    .replace(/ {2,}/g, ' ')
    .trim()];
  return chars.slice(0, max).join('');
}

/** An emoji with everything that belongs to it, or a character nobody can see. (A string, as TypeScript knows no `v` flag here.) */
const EMOJI_OR_HIDDEN = new RegExp('(\\p{RGI_Emoji})|[[\\p{C}\\p{Default_Ignorable_Code_Point}\\u2800]--[\\n]]', 'gv');

/** The same for longer text: line breaks and emoji stay. */
export function visibleText(text: string): string {
  return flatten(text
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(EMOJI_OR_HIDDEN, (_all, emoji?: string) => emoji ?? ''));
}
