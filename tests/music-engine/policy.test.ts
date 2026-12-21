import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDurationLimit,
  checkPermission,
  checkQueueLimits,
  formatDuration,
  normalizeVolume,
  sanitizeRequesterName,
} from '../../sidecar/music-engine/src/policy.ts';
import { DEFAULT_MUSIC_CONFIG, normalizeMusicConfig } from '../../sidecar/music-engine/src/config.ts';
import { baseConfig } from './helpers.ts';

test('owner is always allowed regardless of allow flags', () => {
  assert.deepEqual(checkPermission('owner', baseConfig({ allow_friends: false, allow_public: false })), { ok: true });
  assert.deepEqual(checkPermission('owner', baseConfig()), { ok: true });
});

test('friends and public users need their respective allow flags; unknown scopes are denied', () => {
  assert.deepEqual(checkPermission('friend', baseConfig({ allow_friends: true })), { ok: true });
  const friendDenied = checkPermission('friend', baseConfig({ allow_friends: false }));
  assert.equal(friendDenied.ok, false);
  if (!friendDenied.ok) {
    assert.equal(friendDenied.code, 'FORBIDDEN');
    assert.match(friendDenied.message, /朋友點歌功能已停用/);
  }
  assert.deepEqual(checkPermission('public', baseConfig({ allow_public: true })), { ok: true });
  const publicDenied = checkPermission('public', baseConfig({ allow_public: false }));
  assert.equal(publicDenied.ok, false);
  if (!publicDenied.ok) {
    assert.equal(publicDenied.code, 'FORBIDDEN');
    assert.match(publicDenied.message, /公開點歌功能已停用/);
  }
  for (const scope of ['admin', 'OWNER', '', null, undefined, 1]) {
    const denied = checkPermission(scope, baseConfig({ allow_public: true, allow_friends: true }));
    assert.equal(denied.ok, false, String(scope));
    if (!denied.ok) assert.equal(denied.code, 'FORBIDDEN');
  }
});

test('max_queue_size counts the playing track plus pending items (including reservations)', () => {
  const config = { max_queue_size: 3, max_per_user: 10 };
  const base = { trustScope: 'owner' as const, pendingForRequester: 0 };
  assert.deepEqual(checkQueueLimits({ ...base, config, activeCount: 1, pendingCount: 1 }), { ok: true });

  // 1 playing + 2 pending = 3 → next request rejected.
  const rejected = checkQueueLimits({ ...base, config, activeCount: 1, pendingCount: 3 });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.code, 'QUEUE_FULL');
    assert.match(rejected.message, /上限 3 首/);
  }
  // Idle: 3 pending already fills the queue.
  const idleFull = checkQueueLimits({ ...base, config, activeCount: 0, pendingCount: 3 });
  assert.equal(idleFull.ok, false);
  const idleOk = checkQueueLimits({ ...base, config, activeCount: 0, pendingCount: 2 });
  assert.deepEqual(idleOk, { ok: true });
});

test('max_per_user applies to non-owner pending items only; owners are exempt', () => {
  const config = { max_queue_size: 100, max_per_user: 3 };
  const friendAtLimit = checkQueueLimits({ config, activeCount: 1, pendingCount: 5, pendingForRequester: 3, trustScope: 'friend' });
  assert.equal(friendAtLimit.ok, false);
  if (!friendAtLimit.ok) {
    assert.equal(friendAtLimit.code, 'USER_LIMIT');
    assert.match(friendAtLimit.message, /最多只能有 3 首待播歌曲/);
  }
  assert.deepEqual(checkQueueLimits({ config, activeCount: 1, pendingCount: 2, pendingForRequester: 2, trustScope: 'friend' }), { ok: true });
  const publicAtLimit = checkQueueLimits({ config, activeCount: 0, pendingCount: 3, pendingForRequester: 3, trustScope: 'public' });
  assert.equal(publicAtLimit.ok, false);
  if (!publicAtLimit.ok) assert.equal(publicAtLimit.code, 'USER_LIMIT');
  // Owner is exempt even with many pending items.
  assert.deepEqual(checkQueueLimits({ config, activeCount: 1, pendingCount: 50, pendingForRequester: 50, trustScope: 'owner' }), { ok: true });
});

test('queue capacity is checked before per-user limits', () => {
  const result = checkQueueLimits({ config: { max_queue_size: 2, max_per_user: 2 }, activeCount: 1, pendingCount: 1, pendingForRequester: 2, trustScope: 'friend' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'QUEUE_FULL');
});

test('duration limit rejects null/non-finite/non-positive durations and tracks over the limit', () => {
  const config = { max_duration_minutes: 180 };
  const limitSeconds = 180 * 60;
  for (const invalid of [null, undefined, 0, -1, Number.NaN, Infinity]) {
    const res = checkDurationLimit(invalid, config);
    assert.equal(res.ok, false, String(invalid));
    if (!res.ok) assert.equal(res.code, 'DURATION_LIMIT');
  }
  assert.deepEqual(checkDurationLimit(1, config), { ok: true });
  assert.deepEqual(checkDurationLimit(limitSeconds, config), { ok: true });
  assert.deepEqual(checkDurationLimit(limitSeconds - 1, config), { ok: true });
  const tooLong = checkDurationLimit(limitSeconds + 1, config);
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) {
    assert.equal(tooLong.code, 'DURATION_LIMIT');
    assert.match(tooLong.message, /3:00:01/);
    assert.match(tooLong.message, /180 分鐘/);
  }
});

test('volume normalization clamps to integer 0-100 and rejects non-numbers', () => {
  assert.equal(normalizeVolume(0), 0);
  assert.equal(normalizeVolume(100), 100);
  assert.equal(normalizeVolume(150), 100);
  assert.equal(normalizeVolume(-5), 0);
  assert.equal(normalizeVolume(50.6), 51);
  assert.equal(normalizeVolume(Number.NaN), null);
  assert.equal(normalizeVolume(Infinity), null);
  assert.equal(normalizeVolume('50'), null);
  assert.equal(normalizeVolume(null), null);
  assert.equal(normalizeVolume(undefined), null);
});

test('duration formatting', () => {
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(59), '0:59');
  assert.equal(formatDuration(60), '1:00');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3600), '1:00:00');
  assert.equal(formatDuration(3725), '1:02:05');
  assert.equal(formatDuration(null), '未知長度');
  assert.equal(formatDuration(-1), '未知長度');
  assert.equal(formatDuration(Number.NaN), '未知長度');
});

test('requester name sanitization', () => {
  assert.equal(sanitizeRequesterName('  Alice  '), 'Alice');
  assert.equal(sanitizeRequesterName('A\u0000B\nC'), 'A B C');
  assert.equal(sanitizeRequesterName('   '), null);
  assert.equal(sanitizeRequesterName(123), null);
  assert.equal(sanitizeRequesterName('x'.repeat(200))!.length, 80);
});

test('config normalization applies defaults and clamps every numeric field', () => {
  assert.deepEqual(normalizeMusicConfig({}), DEFAULT_MUSIC_CONFIG);
  const clamped = normalizeMusicConfig({
    enabled: 'yes',
    default_volume: 150,
    max_queue_size: 0,
    max_per_user: 999,
    max_duration_minutes: 99999,
    idle_disconnect_seconds: 0,
    allow_friends: 'nope',
    allow_public: true,
  });
  assert.equal(clamped.enabled, DEFAULT_MUSIC_CONFIG.enabled);
  assert.equal(clamped.default_volume, 100);
  assert.equal(clamped.max_queue_size, 1);
  assert.equal(clamped.max_per_user, 50);
  assert.equal(clamped.max_duration_minutes, 360);
  assert.equal(clamped.idle_disconnect_seconds, 0.05);
  assert.equal(clamped.allow_friends, DEFAULT_MUSIC_CONFIG.allow_friends);
  assert.equal(clamped.allow_public, true);

  const low = normalizeMusicConfig({ default_volume: -3, idle_disconnect_seconds: 99999, max_queue_size: 1000, max_per_user: 0, max_duration_minutes: -1, enabled: false });
  assert.equal(low.default_volume, 0);
  assert.equal(low.idle_disconnect_seconds, 1800);
  assert.equal(low.max_queue_size, 100);
  assert.equal(low.max_per_user, 1);
  assert.equal(low.max_duration_minutes, 1);
  assert.equal(low.enabled, false);

  // Partial updates merge on top of the supplied base.
  const merged = normalizeMusicConfig({ max_queue_size: 7 }, baseConfig({ default_volume: 77, allow_public: true }));
  assert.equal(merged.max_queue_size, 7);
  assert.equal(merged.default_volume, 77);
  assert.equal(merged.allow_public, true);
  assert.equal(merged.allow_friends, true);
  // Garbage non-object input leaves base untouched.
  assert.deepEqual(normalizeMusicConfig('garbage', baseConfig({ default_volume: 12 })), baseConfig({ default_volume: 12 }));
});
