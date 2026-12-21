import type { MusicConfig, TrustScope } from './types.ts';

export type PolicyResult = { ok: true } | { ok: false; code: string; message: string };

const OK: PolicyResult = { ok: true };

/**
 * Permission self-check (SPEC §6.4): the owner is always allowed; friends need allow_friends and
 * public users need allow_public. The daemon establishes `trust_scope`; the engine applies policy.
 */
export function checkPermission(scope: unknown, config: MusicConfig): PolicyResult {
  switch (scope) {
    case 'owner':
      return OK;
    case 'friend':
      return config.allow_friends
        ? OK
        : { ok: false, code: 'FORBIDDEN', message: '朋友點歌功能已停用，目前僅允許擁有者使用音樂功能。' };
    case 'public':
      return config.allow_public
        ? OK
        : { ok: false, code: 'FORBIDDEN', message: '公開點歌功能已停用，目前僅允許擁有者與朋友使用音樂功能。' };
    default:
      return { ok: false, code: 'FORBIDDEN', message: '無法辨識點歌者身分，已拒絕點歌。' };
  }
}

export interface QueueLimitInput {
  config: Pick<MusicConfig, 'max_queue_size' | 'max_per_user'>;
  /** 1 when a track is currently playing/paused/buffering, else 0. */
  activeCount: number;
  /** Pending queue length plus in-flight reservations. */
  pendingCount: number;
  /** Pending (not playing) items already requested by this requester, plus their reservations. */
  pendingForRequester: number;
  trustScope: TrustScope;
}

/** Capacity limits: max_queue_size counts playing + pending; max_per_user counts pending only and never applies to the owner. */
export function checkQueueLimits(input: QueueLimitInput): PolicyResult {
  const total = input.activeCount + input.pendingCount;
  if (total >= input.config.max_queue_size) {
    return {
      ok: false,
      code: 'QUEUE_FULL',
      message: `佇列已滿（上限 ${input.config.max_queue_size} 首，含正在播放的歌曲）。請等待播放或先移除部分歌曲。`,
    };
  }
  if (input.trustScope !== 'owner' && input.pendingForRequester >= input.config.max_per_user) {
    return {
      ok: false,
      code: 'USER_LIMIT',
      message: `每位使用者最多只能有 ${input.config.max_per_user} 首待播歌曲（不含正在播放的歌曲）。請等待播放或先移除部分歌曲。`,
    };
  }
  return OK;
}

/** Duration guard: reject null/non-finite/non-positive durations (prevents live bypass) and tracks over the limit. */
export function checkDurationLimit(durationSeconds: number | null | undefined, config: Pick<MusicConfig, 'max_duration_minutes'>): PolicyResult {
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return {
      ok: false,
      code: 'DURATION_LIMIT',
      message: '無法確認歌曲長度（可能為直播或無效音訊），已拒絕播放。',
    };
  }
  const limitSeconds = config.max_duration_minutes * 60;
  if (durationSeconds > limitSeconds) {
    return {
      ok: false,
      code: 'DURATION_LIMIT',
      message: `這首歌曲長度 ${formatDuration(durationSeconds)}，超過單曲時長上限 ${config.max_duration_minutes} 分鐘。`,
    };
  }
  return OK;
}

/** Returns an integer 0-100, or null when the value is not a finite number. */
export function normalizeVolume(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** 65 -> "1:05", 3725 -> "1:02:05", null -> "未知長度". */
export function formatDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '未知長度';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

/** Trim/limit a Discord display name for use in state. Never throws. */
export function sanitizeRequesterName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return null;
  return cleaned.length > 80 ? cleaned.slice(0, 80) : cleaned;
}
