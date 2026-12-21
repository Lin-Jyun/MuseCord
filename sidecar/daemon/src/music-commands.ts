export type MusicCommand =
  | { kind: 'play'; query: string }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'skip' }
  | { kind: 'stop' }
  | { kind: 'queue' }
  | { kind: 'volume'; volume: number | null; raw: string };

/** Parse a Discord music command. Returns null when the text is ordinary chat. */
export function parseMusicCommand(text: string): MusicCommand | null {
  const normalized = text.trim().replace(/^！/, '!');
  // ASCII aliases need a separator (`!pfoo` is not `!p foo`); CJK aliases are commonly typed
  // without a space (`!點歌コズミック…`), so the query may follow them directly.
  let m = /^!\s*(?:(?:play|p)(?:\s+([\s\S]*))?|(?:點歌|点歌)\s*([\s\S]*))$/i.exec(normalized);
  if (m) return { kind: 'play', query: (m[1] ?? m[2] ?? '').trim() };
  if (/^!\s*(?:pause|暫停|暂停)$/i.test(normalized)) return { kind: 'pause' };
  if (/^!\s*(?:resume|繼續|继续)$/i.test(normalized)) return { kind: 'resume' };
  if (/^!\s*(?:skip|下一首)$/i.test(normalized)) return { kind: 'skip' };
  if (/^!\s*(?:stop|停止)$/i.test(normalized)) return { kind: 'stop' };
  if (/^!\s*(?:queue|清單|清单)$/i.test(normalized)) return { kind: 'queue' };
  m = /^!\s*(?:volume(?:\s+([\s\S]*))?|音量\s*([\s\S]*))$/i.exec(normalized);
  if (m) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    const volume = /^\d{1,3}$/.test(raw) ? Number(raw) : null;
    return { kind: 'volume', volume: volume !== null && volume >= 0 && volume <= 100 ? volume : null, raw };
  }
  return null;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

export function formatMusicQueue(state: {
  status: string;
  current: { title: string; duration_seconds: number | null; position_seconds?: number } | null;
  queue: Array<{ title: string; duration_seconds: number | null; requester_name?: string | null }>;
}): string {
  if (!state.current) return '🎵 目前沒有播放中的歌曲，佇列是空的。';
  const paused = state.status === 'paused' ? '（已暫停）' : '';
  const lines = [
    `🎵 正在播放${paused}：${state.current.title}（${formatDuration(state.current.duration_seconds)}）`,
  ];
  if (state.queue.length === 0) {
    lines.push('佇列中沒有其他歌曲。');
  } else {
    lines.push(`待播佇列（前 ${Math.min(10, state.queue.length)} 首，共 ${state.queue.length} 首）：`);
    state.queue.slice(0, 10).forEach((q, i) => {
      const who = q.requester_name ? ` — ${q.requester_name}` : '';
      lines.push(`${i + 1}. ${q.title}（${formatDuration(q.duration_seconds)}）${who}`);
    });
    if (state.queue.length > 10) lines.push(`…其餘 ${state.queue.length - 10} 首`);
  }
  return lines.join('\n');
}

export const MUSIC_INVITE_PERMISSIONS = 3214336;

export function musicInviteUrl(botUserId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(botUserId)}&permissions=${MUSIC_INVITE_PERMISSIONS}&integration_type=0&scope=bot`;
}

export const ALLOWED_YOUTUBE_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

const YOUTUBE_REDIRECT_PATHS = new Set(['/redirect', '/attribution_link']);
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]/;
const HOSTNAME_TOKEN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#].*)?$/i;
const LOCALHOST_TOKEN = /^localhost(?::\d{1,5})?(?:[/?#].*)?$/i;
const IPV4_TOKEN = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#].*)?$/;
const IPV6_TOKEN = /^\[[0-9a-f:.]+\](?::\d{1,5})?(?:[/?#].*)?$/i;
const BAD_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const URL_BAD_CHARS = /[\s\u0000-\u001f\u007f]/;

function looksLikeUrlOrPath(input: string): boolean {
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
  if (SCHEME_PREFIX.test(input) || /^www\./i.test(input)) return true;
  const tokens = input.split(/\s+/);
  const first = tokens[0] ?? '';
  if (HOSTNAME_TOKEN.test(first) || LOCALHOST_TOKEN.test(first) || IPV4_TOKEN.test(first) || IPV6_TOKEN.test(first)) {
    return true;
  }
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (SCHEME_PREFIX.test(token) || /^www\./i.test(token) || /^youtu\.be\//i.test(token)) return true;
  }
  return false;
}

/**
 * Shared URL & query validator aligned with SPEC v3.2 §6.3 / §6.4 so Discord commands,
 * Muse tool_calls, App UI and Local API all enforce the exact same guardrails.
 */
export function validateMusicPlayQuery(raw: unknown): { ok: true; query: string } | { ok: false; detail: string } {
  if (typeof raw !== 'string') return { ok: false, detail: '請輸入歌名或 YouTube 網址' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, detail: '請輸入歌名或 YouTube 網址' };
  if (trimmed.length > 500) return { ok: false, detail: '點歌內容過長' };
  if (trimmed.startsWith('-')) return { ok: false, detail: '搜尋內容不可用「-」開頭，已拒絕可能的參數注入。' };
  if (BAD_CONTROLS.test(trimmed)) return { ok: false, detail: '搜尋內容包含無效的控制字元。' };

  if (!looksLikeUrlOrPath(trimmed)) {
    return { ok: true, query: trimmed.replace(/\s+/g, ' ') };
  }
  if (URL_BAD_CHARS.test(trimmed)) {
    return { ok: false, detail: '連結不可包含空白或控制字元。' };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, detail: '無效的連結，請提供完整的 https:// YouTube 網址。' };
  }
  if (url.protocol === 'http:') {
    url.protocol = 'https:';
  } else if (url.protocol !== 'https:') {
    return { ok: false, detail: '僅接受 https:// 的 YouTube 連結，已拒絕其他連結類型。' };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, detail: '連結不可包含帳號或密碼資訊。' };
  }
  if (url.port !== '') {
    return { ok: false, detail: '僅接受標準連接埠（443）的 YouTube 連結。' };
  }
  const hostname = url.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(hostname)) {
    return {
      ok: false,
      detail: '僅支援 YouTube 連結（youtube.com、www.youtube.com、m.youtube.com、music.youtube.com、youtu.be），已拒絕其他網址。',
    };
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname === '') {
    return { ok: false, detail: '連結缺少影片資訊，請提供完整的 YouTube 影片網址。' };
  }
  const lowerPath = pathname.toLowerCase();
  if (lowerPath === '/playlist') {
    return { ok: false, detail: '不支援播放清單網址，請提供單支影片的 YouTube 連結。' };
  }
  if (YOUTUBE_REDIRECT_PATHS.has(lowerPath)) {
    return { ok: false, detail: '不支援帶有轉址的 YouTube 連結，請提供影片網址。' };
  }
  return { ok: true, query: url.toString() };
}

/** Strict 0–100 integer validation shared by `!volume` and `music.volume` tool_calls (SPEC §6.4). */
export function parseStrictVolume(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 100 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,3}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
  }
  return null;
}
