import { EngineError } from './errors.ts';

/**
 * Hardened !play input policy (SPEC §6.3 / §8).
 *
 *  - Anything that looks like a URL / host / path is parsed strictly and must be an `https://`
 *    URL whose hostname is EXACTLY one of the YouTube hosts below.
 *  - Everything else (after rejecting empty input, leading "-" and control characters) is treated
 *    as a search keyword and later passed to yt-dlp as `ytsearch1:<keyword>`.
 *  - No network access happens here; this module is pure and deterministic.
 */

export const ALLOWED_YOUTUBE_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

/** Hosts where the path must point at actual content (a bare "/" or "/redirect" is rejected). */
const YOUTUBE_REDIRECT_PATHS = new Set(['/redirect', '/attribution_link']);

export const MAX_QUERY_LENGTH = 1024;

export type PlayQuery =
  | { kind: 'url'; url: string; hostname: string; ytdlp_target: string }
  | { kind: 'search'; keyword: string; ytdlp_target: string };

// `scheme:` followed by a non-space character (e.g. https://, file:/etc, javascript:alert(1), C:\x)
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]/;
// First whitespace-delimited token looks like a bare hostname with an optional port/path/query.
const HOSTNAME_TOKEN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#].*)?$/i;
const LOCALHOST_TOKEN = /^localhost(?::\d{1,5})?(?:[/?#].*)?$/i;
const IPV4_TOKEN = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#].*)?$/;
const IPV6_TOKEN = /^\[[0-9a-f:.]+\](?::\d{1,5})?(?:[/?#].*)?$/i;

// C0 controls except TAB/LF/CR, plus DEL.
const BAD_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// Whitespace or any C0/DEL character inside a URL candidate.
const URL_BAD_CHARS = /[\s\u0000-\u001f\u007f]/;

/** True when the trimmed input should be validated as a URL/host/path rather than searched. */
export function looksLikeUrlOrPath(input: string): boolean {
  if (!input) return false;
  if (input.includes('://')) return true;
  if (
    input.startsWith('//') ||
    input.startsWith('\\') ||
    input.startsWith('/') ||
    input.startsWith('./') ||
    input.startsWith('../') ||
    input.startsWith('~')
  ) {
    return true;
  }
  if (SCHEME_PREFIX.test(input)) return true;
  if (/^www\./i.test(input)) return true;

  const tokens = input.split(/\s+/);
  const first = tokens[0] ?? '';
  if (HOSTNAME_TOKEN.test(first) || LOCALHOST_TOKEN.test(first) || IPV4_TOKEN.test(first) || IPV6_TOKEN.test(first)) {
    return true;
  }
  // URL-ish tokens hidden behind a keyword (e.g. "lofi file:/etc/passwd" or "mix www.evil.com").
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (SCHEME_PREFIX.test(token)) return true;
    if (/^www\./i.test(token)) return true;
    if (/^youtu\.be\//i.test(token)) return true;
  }
  return false;
}

function invalidUrl(message: string): never {
  throw new EngineError('INVALID_URL', message);
}

/** Validate a full URL candidate. Throws EngineError with a user-facing Chinese message. */
export function validatePlayUrl(candidate: string): { url: string; hostname: string } {
  if (URL_BAD_CHARS.test(candidate)) {
    invalidUrl('連結不可包含空白或控制字元。');
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    invalidUrl('無效的連結，請提供完整的 https:// YouTube 網址。');
  }
  if (url.protocol === 'http:') {
    url.protocol = 'https:';
  } else if (url.protocol !== 'https:') {
    invalidUrl('僅接受 https:// 的 YouTube 連結，已拒絕其他連結類型。');
  }
  if (url.username !== '' || url.password !== '') {
    invalidUrl('連結不可包含帳號或密碼資訊。');
  }
  if (url.port !== '') {
    invalidUrl('僅接受標準連接埠（443）的 YouTube 連結。');
  }
  const hostname = url.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(hostname)) {
    throw new EngineError(
      'UNSUPPORTED_URL',
      '僅支援 YouTube 連結（youtube.com、www.youtube.com、m.youtube.com、music.youtube.com、youtu.be），已拒絕其他網址。',
    );
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '') {
    invalidUrl('連結缺少影片資訊，請提供完整的 YouTube 影片網址。');
  }
  const lowerPath = path.toLowerCase();
  if (lowerPath === '/playlist') {
    throw new EngineError('UNSUPPORTED_URL', '不支援播放清單網址，請提供單支影片的 YouTube 連結。');
  }
  if (YOUTUBE_REDIRECT_PATHS.has(lowerPath)) {
    throw new EngineError('UNSUPPORTED_URL', '不支援帶有轉址的 YouTube 連結，請提供影片網址。');
  }
  return { url: url.toString(), hostname };
}

/**
 * Classify a raw !play argument into a validated URL or a search keyword.
 * Throws EngineError for empty/invalid/unsupported input.
 */
export function classifyPlayQuery(rawInput: unknown): PlayQuery {
  if (typeof rawInput !== 'string') {
    throw new EngineError('EMPTY_QUERY', '請輸入要播放的歌曲名稱或 YouTube 連結。');
  }
  const trimmed = rawInput.trim();
  if (trimmed === '') {
    throw new EngineError('EMPTY_QUERY', '請輸入要播放的歌曲名稱或 YouTube 連結。');
  }
  if (trimmed.startsWith('-')) {
    throw new EngineError('INVALID_QUERY', '搜尋內容不可用「-」開頭，已拒絕可能的參數注入。');
  }
  if (BAD_CONTROLS.test(trimmed)) {
    throw new EngineError('INVALID_QUERY', '搜尋內容包含無效的控制字元。');
  }
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new EngineError('INVALID_QUERY', '搜尋內容過長，請縮短後再試。');
  }

  if (looksLikeUrlOrPath(trimmed)) {
    const { url, hostname } = validatePlayUrl(trimmed);
    return { kind: 'url', url, hostname, ytdlp_target: url };
  }

  const keyword = trimmed.replace(/\s+/g, ' ');
  return { kind: 'search', keyword, ytdlp_target: `ytsearch1:${keyword}` };
}
