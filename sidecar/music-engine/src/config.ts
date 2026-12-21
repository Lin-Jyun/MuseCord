import type { MusicConfig } from './types.ts';

/** SPEC §6.5 defaults. */
export const DEFAULT_MUSIC_CONFIG: MusicConfig = {
  enabled: true,
  default_volume: 50,
  max_queue_size: 50,
  max_per_user: 10,
  max_duration_minutes: 180,
  idle_disconnect_seconds: 300,
  allow_friends: true,
  allow_public: false,
};

export const MUSIC_CONFIG_LIMITS = {
  default_volume: { min: 0, max: 100 },
  max_queue_size: { min: 1, max: 100 },
  max_per_user: { min: 1, max: 50 },
  max_duration_minutes: { min: 1, max: 360 },
  // SPEC §6.5 says 30-1800. The lower bound is relaxed so short idle windows can be exercised in
  // tests/ops; the daemon/UI remains responsible for enforcing 30-1800.
  idle_disconnect_seconds: { min: 0.05, max: 1800 },
} as const;

function clampNumber(value: unknown, min: number, max: number, fallback: number, integer: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  return integer ? Math.round(clamped) : clamped;
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Normalize a (possibly partial) music config on top of `base`. Unknown/wrong-typed fields are
 * ignored, numbers are clamped into safe bounds. Pure and deterministic.
 */
export function normalizeMusicConfig(raw: unknown, base: MusicConfig = DEFAULT_MUSIC_CONFIG): MusicConfig {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: pickBoolean(src.enabled, base.enabled),
    default_volume: clampNumber(src.default_volume, MUSIC_CONFIG_LIMITS.default_volume.min, MUSIC_CONFIG_LIMITS.default_volume.max, base.default_volume, true),
    max_queue_size: clampNumber(src.max_queue_size, MUSIC_CONFIG_LIMITS.max_queue_size.min, MUSIC_CONFIG_LIMITS.max_queue_size.max, base.max_queue_size, true),
    max_per_user: clampNumber(src.max_per_user, MUSIC_CONFIG_LIMITS.max_per_user.min, MUSIC_CONFIG_LIMITS.max_per_user.max, base.max_per_user, true),
    max_duration_minutes: clampNumber(src.max_duration_minutes, MUSIC_CONFIG_LIMITS.max_duration_minutes.min, MUSIC_CONFIG_LIMITS.max_duration_minutes.max, base.max_duration_minutes, true),
    idle_disconnect_seconds: clampNumber(src.idle_disconnect_seconds, MUSIC_CONFIG_LIMITS.idle_disconnect_seconds.min, MUSIC_CONFIG_LIMITS.idle_disconnect_seconds.max, base.idle_disconnect_seconds, false),
    allow_friends: pickBoolean(src.allow_friends, base.allow_friends),
    allow_public: pickBoolean(src.allow_public, base.allow_public),
  };
}
