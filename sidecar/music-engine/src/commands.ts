import fs from 'node:fs';
import path from 'node:path';
import { EngineError } from './errors.ts';
import type { PlayQuery } from './url-policy.ts';

/**
 * External-tool paths are always taken verbatim from configuration. They are never resolved via
 * PATH: a bare executable name is rejected, only absolute paths to existing regular files pass.
 */
export function isToolFileAvailable(filePath: string | null | undefined): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) return false;
  if (!path.isAbsolute(filePath)) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * yt-dlp arguments for resolving a single track.
 * `--ignore-config` blocks user config injection (e.g. --exec), `--` ends option parsing so the
 * target can never be interpreted as an option, and `--no-playlist` prevents huge playlist walks.
 */
export function buildYtDlpResolveArgs(target: string, denoPath?: string | null): string[] {
  if (typeof target !== 'string' || target.length === 0) {
    throw new EngineError('RESOLVE_FAILED', '缺少要解析的歌曲資訊。');
  }
  const args: string[] = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--skip-download',
    '--dump-single-json',
    '--socket-timeout',
    '15',
    '--retries',
    '2',
    '-f',
    'bestaudio/best',
  ];
  if (typeof denoPath === 'string' && denoPath.length > 0) {
    if (/[\u0000-\u001f\u007f]/.test(denoPath)) {
      throw new EngineError('DEPENDENCY_MISSING', 'deno 路徑無效。');
    }
    args.push('--js-runtimes', `deno:${denoPath}`);
  }
  args.push('--', target);
  return args;
}

export function buildYtDlpArgs(query: PlayQuery, denoPath?: string | null): string[] {
  return buildYtDlpResolveArgs(query.ytdlp_target, denoPath);
}

/**
 * ffmpeg arguments for decoding the direct audio URL reported by yt-dlp into raw PCM
 * (s16le, 48 kHz, stereo) on stdout. The URL is never user-supplied directly.
 */
export function buildFfmpegArgs(audioUrl: string): string[] {
  if (typeof audioUrl !== 'string' || audioUrl.length === 0 || !/^https?:\/\/[^\s]+$/i.test(audioUrl) || /[\u0000-\u001f]/.test(audioUrl)) {
    throw new EngineError('PLAYBACK_ERROR', '音訊來源無效，無法播放這首歌曲。');
  }
  return ['-hide_banner', '-loglevel', 'error', '-i', audioUrl, '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'];
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

/**
 * Turn tool stderr into a short, single-line, user-presentable detail. Signed media URLs and
 * terminal escapes are stripped so the state/error string never carries them.
 */
export function sanitizeToolError(stderr: string, maxLength = 180): string | null {
  if (typeof stderr !== 'string' || stderr.trim() === '') return null;
  const lines = stderr.replace(ANSI_ESCAPE, '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  let line = lines.length > 0 ? lines[lines.length - 1]! : '';
  line = line.replace(URL_PATTERN, '<url>');
  line = line.replace(/^ERROR:\s*/i, '');
  line = line.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (line === '') return null;
  if (line.length > maxLength) line = `${line.slice(0, maxLength - 1)}…`;
  return line;
}

/** Clean a title coming from yt-dlp metadata for display/state. */
export function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') return '未知曲目';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return '未知曲目';
  return cleaned.length > 300 ? `${cleaned.slice(0, 299)}…` : cleaned;
}

/** Only https thumbnails are kept; anything else becomes null. */
export function cleanThumbnailUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  if (!/^https:\/\/[^\s]+$/i.test(trimmed)) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}
