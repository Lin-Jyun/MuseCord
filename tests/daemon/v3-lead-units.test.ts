import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MUSIC_INVITE_PERMISSIONS,
  formatDuration,
  formatMusicQueue,
  musicInviteUrl,
  parseMusicCommand,
} from '../../sidecar/daemon/src/music-commands.ts';
import { normalizeForPrivacy, scanPrivacy } from '../../sidecar/daemon/src/privacy.ts';
import { mergeConfig, DEFAULT_CONFIG } from '../../sidecar/daemon/src/config.ts';

const GUILD_A = '400000000000000004';
const GUILD_B = '500000000000000005';

test('v3 lead: music command aliases and argument validation', () => {
  assert.deepEqual(parseMusicCommand('!play 周杰倫 晴天'), { kind: 'play', query: '周杰倫 晴天' });
  assert.deepEqual(parseMusicCommand('！點歌 五月天'), { kind: 'play', query: '五月天' });
  assert.deepEqual(parseMusicCommand('!p https://youtu.be/abc'), { kind: 'play', query: 'https://youtu.be/abc' });
  assert.deepEqual(parseMusicCommand('!play'), { kind: 'play', query: '' });
  assert.deepEqual(parseMusicCommand('!pause'), { kind: 'pause' });
  assert.deepEqual(parseMusicCommand('！暫停'), { kind: 'pause' });
  assert.deepEqual(parseMusicCommand('!resume'), { kind: 'resume' });
  assert.deepEqual(parseMusicCommand('!繼續'), { kind: 'resume' });
  assert.deepEqual(parseMusicCommand('!skip'), { kind: 'skip' });
  assert.deepEqual(parseMusicCommand('!下一首'), { kind: 'skip' });
  assert.deepEqual(parseMusicCommand('!stop'), { kind: 'stop' });
  assert.deepEqual(parseMusicCommand('!停止'), { kind: 'stop' });
  assert.deepEqual(parseMusicCommand('!queue'), { kind: 'queue' });
  assert.deepEqual(parseMusicCommand('!清單'), { kind: 'queue' });
  assert.deepEqual(parseMusicCommand('!volume 65'), { kind: 'volume', volume: 65, raw: '65' });
  assert.deepEqual(parseMusicCommand('!音量 0'), { kind: 'volume', volume: 0, raw: '0' });
  assert.deepEqual(parseMusicCommand('!volume 101'), { kind: 'volume', volume: null, raw: '101' });
  assert.deepEqual(parseMusicCommand('!音量 -1'), { kind: 'volume', volume: null, raw: '-1' });
  assert.deepEqual(parseMusicCommand('!volume'), { kind: 'volume', volume: null, raw: '' });
  // CJK aliases are usually typed without a space (real report: `!點歌コズミック☆ミステリー☆ガール`).
  assert.deepEqual(parseMusicCommand('!點歌コズミック☆ミステリー☆ガール'), { kind: 'play', query: 'コズミック☆ミステリー☆ガール' });
  assert.deepEqual(parseMusicCommand('！点歌五月天'), { kind: 'play', query: '五月天' });
  assert.deepEqual(parseMusicCommand('!音量30'), { kind: 'volume', volume: 30, raw: '30' });
  assert.equal(parseMusicCommand('!pfoo'), null, 'ASCII aliases still need a separator');
  assert.equal(parseMusicCommand('我想聽音樂'), null);
  assert.equal(parseMusicCommand('!playlist foo'), null);
});

test('v3 lead: music queue formatting and invite permissions', () => {
  assert.equal(formatDuration(null), '--:--');
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(59), '0:59');
  assert.equal(formatDuration(61), '1:01');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.match(formatMusicQueue({ status: 'idle', current: null, queue: [] }), /沒有播放中/);
  const text = formatMusicQueue({
    status: 'paused',
    current: { title: '晴天', duration_seconds: 269, position_seconds: 12 },
    queue: Array.from({ length: 12 }, (_, i) => ({
      title: `歌曲 ${i + 1}`,
      duration_seconds: 180 + i,
      requester_name: 'Owner',
    })),
  });
  assert.match(text, /已暫停/);
  assert.match(text, /晴天（4:29）/);
  assert.match(text, /前 10 首，共 12 首/);
  assert.match(text, /10\. 歌曲 10/);
  assert.doesNotMatch(text, /歌曲 11/);
  assert.match(text, /其餘 2 首/);
  assert.equal(MUSIC_INVITE_PERMISSIONS, 3214336);
  assert.equal(
    musicInviteUrl('123456789012345678'),
    'https://discord.com/oauth2/authorize?client_id=123456789012345678&permissions=3214336&integration_type=0&scope=bot',
  );
});

test('v3 lead: privacy scanner normalizes confusables and validates TW IDs', () => {
  assert.equal(normalizeForPrivacy('Ａ\u200bＢ！'), 'ab!');
  const opts = { keywords: ['秘密基地'], builtinPiiBlock: true, personalPiiBlock: true, customKeywords: true };
  assert.deepEqual(scanPrivacy('秘密基地', opts), { blocked: true, category: 'custom_keyword' });
  assert.deepEqual(scanPrivacy('秘\u200b密 基  地', opts), { blocked: true, category: 'custom_keyword' });
  assert.deepEqual(scanPrivacy('Ａ１２３４５６７８９', opts), { blocked: true, category: 'pii_tw_id' });
  // Invalid checksum should not be misclassified as a Taiwan ID.
  assert.deepEqual(scanPrivacy('A123456780', opts), { blocked: false });
  assert.deepEqual(scanPrivacy('０９１２－３４５－６７８', opts), { blocked: true, category: 'pii_phone' });
  assert.deepEqual(scanPrivacy('user＠example．com', opts), { blocked: true, category: 'pii_email' });
  // Owner DM / private guild exceptions: personal PII and custom keywords are not blocked.
  const dm = { keywords: ['秘密基地'], builtinPiiBlock: true, personalPiiBlock: false, customKeywords: false };
  assert.deepEqual(scanPrivacy('秘密基地 0912-345-678 a@b.com', dm), { blocked: false });
  assert.deepEqual(scanPrivacy('sk-abcdefghijklmnop1234', dm), { blocked: true, category: 'pii_secret' });
});

test('v3 lead: multi-guild config aliases stay synchronized and migration works', () => {
  const migrated = mergeConfig(DEFAULT_CONFIG, { allowed_guild_id: GUILD_A });
  assert.deepEqual(migrated.allowed_guild_ids, [GUILD_A]);
  assert.equal(migrated.allowed_guild_id, GUILD_A);

  const multi = mergeConfig(migrated, { allowed_guild_ids: [GUILD_A, GUILD_B] });
  assert.equal(multi.allowed_guild_id, GUILD_A);
  assert.deepEqual(multi.allowed_guild_ids, [GUILD_A, GUILD_B]);

  // Legacy client writing only the old field only ADDS its guild (SPEC v3.2 §5.1): never wipes the others.
  const legacyWrite = mergeConfig(multi, { allowed_guild_id: GUILD_B });
  assert.deepEqual(legacyWrite.allowed_guild_ids, [GUILD_A, GUILD_B]);
  assert.equal(legacyWrite.allowed_guild_id, GUILD_A);
  const legacyAdd = mergeConfig(migrated, { allowed_guild_id: GUILD_B });
  assert.deepEqual(legacyAdd.allowed_guild_ids, [GUILD_A, GUILD_B]);

  assert.throws(() => mergeConfig(multi, { allowed_guild_ids: [GUILD_A, GUILD_A] }), /重複/);
  assert.throws(() => mergeConfig(multi, { allowed_guild_ids: Array.from({ length: 21 }, (_, i) => String(400000000000000000n + BigInt(i))) }), /最多 20/);
});
