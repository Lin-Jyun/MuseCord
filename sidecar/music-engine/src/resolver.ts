import { EngineError } from './errors.ts';
import { cleanThumbnailUrl, cleanTitle, sanitizeToolError } from './commands.ts';
import { pipedStdio } from './process.ts';
import type { ChildProcessLike, ProcessRunner } from './process.ts';

export interface ResolvedTrack {
  title: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  /** Direct http(s) audio stream URL from yt-dlp metadata. Never exposed in MusicState. */
  audio_url: string;
  /** Silent-video companion for the optional theater view; null when YouTube offers none. Never in MusicState. */
  video: VideoSources | null;
}

export interface VideoSource {
  url: string;
  user_agent: string | null;
}

export type VideoFormat = 'mp4' | 'webm';
/** At least one is set. Discord's desktop app fails to decode H.264 on some PCs, hence the VP9 twin. */
export type VideoSources = Record<VideoFormat, VideoSource | null>;

export interface ResolveOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** True only for `ytsearch1:` keyword searches where a 1-entry playlist wrapper is expected. */
  isSearch?: boolean;
}

export interface ParseOutputOptions {
  isSearch?: boolean;
}

export const DEFAULT_RESOLVE_TIMEOUT_MS = 25_000;
const MAX_STDOUT_CHARS = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 8192;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const MAX_VIDEO_EDGE = 480;

/** H.264 MP4 and VP9 WebM up to 480p from the formats yt-dlp already listed (no second lookup). */
export function pickVideoSources(formats: unknown): VideoSources | null {
  const mp4 = pickVideoSource(formats, 'mp4');
  const webm = pickVideoSource(formats, 'webm');
  return mp4 || webm ? { mp4, webm } : null;
}

/** Only plain https googlevideo URLs qualify: the daemon fetches them on behalf of viewers. */
function pickVideoSource(formats: unknown, format: VideoFormat): VideoSource | null {
  if (!Array.isArray(formats)) return null;
  const codec = format === 'mp4' ? /^avc1/ : /^vp0?9(\.0|$)/; // vp9.2 is HDR
  let best: { source: VideoSource; edge: number; silent: boolean } | null = null;
  for (const f of formats) {
    if (!isObject(f) || f.ext !== format || f.protocol !== 'https') continue;
    if (typeof f.vcodec !== 'string' || !codec.test(f.vcodec)) continue;
    if (typeof f.width !== 'number' || typeof f.height !== 'number' || typeof f.url !== 'string' || f.url.length > 8192) continue;
    const edge = Math.min(f.width, f.height); // vertical videos are limited by their width
    if (!(edge > 0 && edge <= MAX_VIDEO_EDGE)) continue;
    let url: URL;
    try {
      url = new URL(f.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.googlevideo.com') || url.port || url.username || url.password) continue;
    const silent = f.acodec === 'none';
    if (best && (edge < best.edge || (edge === best.edge && (best.silent || !silent)))) continue;
    const ua = isObject(f.http_headers) ? f.http_headers['User-Agent'] : null;
    best = { source: { url: f.url, user_agent: typeof ua === 'string' && /^[\x20-\x7e]{1,500}$/.test(ua) ? ua : null }, edge, silent };
  }
  return best?.source ?? null;
}

/**
 * Parse yt-dlp `--dump-single-json` stdout into a playable track. Handles both a plain video
 * object and search/playlist containers whose first entry is the matched video.
 */
export function parseYtDlpOutput(stdout: string, options: ParseOutputOptions = {}): ResolvedTrack {
  const trimmed = typeof stdout === 'string' ? stdout.trim() : '';
  if (trimmed === '') {
    throw new EngineError('RESOLVE_FAILED', 'yt-dlp 沒有回傳歌曲資訊，請稍後再試。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Tolerate stray log lines around the JSON document.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) {
      throw new EngineError('RESOLVE_FAILED', '無法解析歌曲資訊，請稍後再試。');
    }
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      throw new EngineError('RESOLVE_FAILED', '無法解析歌曲資訊，請稍後再試。');
    }
  }
  return extractTrackFromInfo(parsed, options);
}

export function extractTrackFromInfo(root: unknown, options: ParseOutputOptions = {}): ResolvedTrack {
  let info: unknown = root;
  if (Array.isArray(info)) {
    if (info.length > 1) {
      throw new EngineError('PLAYLIST_NOT_SUPPORTED', '不支援播放清單，請提供單首歌曲或單支影片連結。');
    }
    info = info[0];
  }
  // Unwrap single-entry search containers (`ytsearch1:` returns { _type: 'playlist', entries: [video] }).
  // Reject real playlists (non-search playlist containers or multi-entry playlists).
  for (let depth = 0; depth < 3 && isObject(info) && (info._type === 'playlist' || info._type === 'multi_video' || Array.isArray(info.entries)); depth++) {
    if (options.isSearch === false) {
      throw new EngineError('PLAYLIST_NOT_SUPPORTED', '不支援播放清單，請提供單支影片連結。');
    }
    if (!Array.isArray(info.entries)) {
      throw new EngineError('PLAYLIST_NOT_SUPPORTED', '不支援播放清單，請提供單支影片連結。');
    }
    const entries = (info.entries as unknown[]).filter((entry) => isObject(entry));
    if (entries.length === 0) {
      throw new EngineError('RESOLVE_FAILED', '找不到符合的歌曲，請換個關鍵字試試。');
    }
    if (entries.length > 1) {
      throw new EngineError('PLAYLIST_NOT_SUPPORTED', '不支援播放清單，請提供單首歌曲或單支影片連結。');
    }
    info = entries[0];
  }
  if (!isObject(info)) {
    throw new EngineError('RESOLVE_FAILED', '無法解析歌曲資訊，請稍後再試。');
  }
  const record = info;

  if (record.is_live === true || record.live_status === 'is_live') {
    throw new EngineError('LIVE_NOT_SUPPORTED', '不支援播放直播串流，請選擇一般影片。');
  }

  const rawTitle = typeof record.title === 'string' && record.title.trim() !== '' ? record.title : record.fulltitle;
  const title = cleanTitle(rawTitle);

  if (typeof record.duration !== 'number' || !Number.isFinite(record.duration) || record.duration <= 0) {
    throw new EngineError('INVALID_DURATION', '無法確認歌曲長度（可能為直播或無效音訊），已拒絕播放。');
  }
  const duration = Math.max(1, Math.round(record.duration));

  let audioUrl: string | null = null;
  const candidates: unknown[] = [record.url];
  if (Array.isArray(record.requested_downloads) && isObject(record.requested_downloads[0])) {
    candidates.push(record.requested_downloads[0].url);
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length <= 8192 && /^https?:\/\/[^\s]+$/i.test(candidate) && !/[\u0000-\u001f]/.test(candidate)) {
      audioUrl = candidate;
      break;
    }
  }
  if (!audioUrl && typeof record.webpage_url === 'string') {
    // No direct stream URL: fall back to the canonical video page? Never — a second yt-dlp pass
    // would be needed and silently re-fetching is surprising. Report a clear failure instead.
    audioUrl = null;
  }
  if (!audioUrl) {
    throw new EngineError('RESOLVE_FAILED', '無法取得這首歌的音訊來源，請換一首歌試試。');
  }

  let thumbnail: string | null = cleanThumbnailUrl(record.thumbnail);
  if (!thumbnail && Array.isArray(record.thumbnails)) {
    for (let i = record.thumbnails.length - 1; i >= 0; i--) {
      const entry = record.thumbnails[i];
      if (isObject(entry)) {
        thumbnail = cleanThumbnailUrl(entry.url);
        if (thumbnail) break;
      }
    }
  }

  return { title, duration_seconds: duration, thumbnail_url: thumbnail, audio_url: audioUrl, video: pickVideoSources(record.formats) };
}

function resolvedErrorFromStderr(stderr: string): string {
  const detail = sanitizeToolError(stderr.replace(/\r?\n/g, '\n'));
  if (detail) return `無法解析這首歌：${detail}`;
  return '無法解析這首歌，請確認連結是否有效或稍後再試。';
}

/**
 * Spawns yt-dlp for a single resolve request, enforces timeout/cancel and guarantees that the
 * child (and its process tree) is killed on timeout, abort, error or completion.
 */
export class TrackResolver {
  private readonly runner: ProcessRunner;
  private active: ChildProcessLike | null = null;

  constructor(runner: ProcessRunner) {
    this.runner = runner;
  }

  /** Kill the currently resolving yt-dlp process, if any (used by stop/shutdown). */
  killActive(): void {
    const child = this.active;
    this.active = null;
    if (child) this.runner.killTree(child);
  }

  get hasActive(): boolean {
    return this.active !== null;
  }

  resolve(ytdlpPath: string, args: readonly string[], options: ResolveOptions = {}): Promise<ResolvedTrack> {
    return new Promise<ResolvedTrack>((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted) {
        rejectPromise(new EngineError('CANCELLED', '點歌已取消。'));
        return;
      }
      let child: ChildProcessLike;
      try {
        child = this.runner.spawn(ytdlpPath, args, pipedStdio());
      } catch {
        rejectPromise(new EngineError('RESOLVE_FAILED', '無法啟動 yt-dlp，請確認音樂元件已正確安裝。'));
        return;
      }
      this.active = child;

      let stdout = '';
      let stderr = '';
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const signal = options.signal;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        child.stdout?.removeListener('data', onStdout);
        child.stderr?.removeListener('data', onStderr);
        if (this.active === child) this.active = null;
      };
      const fail = (code: string, message: string): void => {
        if (done) return;
        done = true;
        cleanup();
        this.runner.killTree(child);
        rejectPromise(new EngineError(code, message));
      };
      const succeed = (track: ResolvedTrack): void => {
        if (done) return;
        done = true;
        cleanup();
        resolvePromise(track);
      };
      function onAbort(): void {
        fail('CANCELLED', '點歌已取消。');
      }
      function onStdout(chunk: Buffer | string): void {
        if (done) return;
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stdout.length > MAX_STDOUT_CHARS) {
          fail('RESOLVE_FAILED', '歌曲資訊過大，無法解析。');
        }
      }
      function onStderr(chunk: Buffer | string): void {
        if (done) return;
        stderr = (stderr + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).slice(-MAX_STDERR_CHARS);
      }

      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      child.on('error', () => {
        fail('RESOLVE_FAILED', '無法啟動 yt-dlp，請確認音樂元件已正確安裝。');
      });
      child.on('close', (code: number | null, signalName: NodeJS.Signals | null) => {
        if (done) return;
        if (signal?.aborted) {
          fail('CANCELLED', '點歌已取消。');
          return;
        }
        if (code !== 0) {
          if (code === null && signalName) {
            fail('RESOLVE_FAILED', 'yt-dlp 已中止，請稍後再試。');
            return;
          }
          fail('RESOLVE_FAILED', resolvedErrorFromStderr(stderr));
          return;
        }
        try {
          succeed(parseYtDlpOutput(stdout, { isSearch: options.isSearch }));
        } catch (err) {
          if (done) return;
          done = true;
          cleanup();
          rejectPromise(err instanceof EngineError ? err : new EngineError('RESOLVE_FAILED', '無法解析歌曲資訊，請稍後再試。'));
        }
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      const timeoutMs = options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail('RESOLVE_FAILED', '解析歌曲資訊逾時，請稍後再試。'), timeoutMs);
        timer.unref?.();
      }
    });
  }
}
