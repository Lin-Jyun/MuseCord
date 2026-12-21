export const DISCORD_MAX = 2000;

/**
 * Split text into Discord-sized chunks, preferring paragraph, then line, then word boundaries.
 * Never splits a UTF-16 surrogate pair. Returns [] for blank input.
 */
export function splitMessage(text: string, max = DISCORD_MAX): string[] {
  const chunks: string[] = [];
  let rest = text.replace(/\r\n/g, '\n').trim();
  while (rest.length > 0) {
    if (rest.length <= max) {
      chunks.push(rest);
      break;
    }
    const window = rest.slice(0, max);
    let cut = -1;
    for (const sep of ['\n\n', '\n', ' ']) {
      const i = window.lastIndexOf(sep);
      if (i >= max * 0.3) {
        cut = i;
        break;
      }
    }
    if (cut <= 0) {
      cut = max;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // keep surrogate pair together
    }
    const head = rest.slice(0, cut).trimEnd();
    if (head.length > 0) chunks.push(head);
    rest = rest.slice(cut).trimStart();
  }
  return chunks;
}
