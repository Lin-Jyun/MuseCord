import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';
import { buildFfmpegArgs, buildYtDlpResolveArgs } from '../../sidecar/music-engine/src/commands.ts';
import {
  addHumans,
  AUDIO_URL,
  autoTitles,
  baseConfig,
  BOT_USER,
  CHANNEL,
  completeYtDlp,
  configureHarness,
  createHarness,
  DENO,
  flush,
  FFMPEG,
  GUILD,
  playParams,
  rejectCode,
  STATE_KEYS,
  stateEvents,
  THUMB,
  TOKEN,
  trackPayload,
  YTDLP,
} from './helpers.ts';
import type { Harness } from './helpers.ts';
import type { MusicConfig } from '../../sidecar/music-engine/src/types.ts';

test('initial state has the complete MusicState shape and reports deps_missing', () => {
  const h = createHarness();
  const state = h.engine.getState();
  assert.deepEqual(Object.keys(state), STATE_KEYS);
  assert.equal(state.status, 'deps_missing');
  assert.equal(state.music_status, 'deps_missing');
  assert.equal(state.current, null);
  assert.equal(state.guild_id, null);
  assert.equal(state.guild_name, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.voice_channel_name, null);
  assert.equal(state.volume, 50);
  assert.deepEqual(state.queue, []);
  assert.equal(state.error, null);
  assert.deepEqual(state.deps, { yt_dlp: false, ffmpeg: false, deno: false });
  assert.equal(state.idle_remaining_seconds, null);
});

test('configure moves between deps_missing / disabled / idle and normalizes config', () => {
  const h = createHarness();
  const missing = h.engine.configure({
    config: baseConfig(),
    bot_token: TOKEN,
    bot_user_id: BOT_USER,
    yt_dlp_path: 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\missing-yt-dlp.exe',
    ffmpeg_path: FFMPEG,
    deno_path: DENO,
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.state.status, 'deps_missing');
  assert.equal(missing.state.music_status, 'deps_missing');
  assert.deepEqual(missing.state.deps, { yt_dlp: false, ffmpeg: true, deno: true });

  const missingDeno = h.engine.configure({
    config: baseConfig(),
    bot_token: TOKEN,
    bot_user_id: BOT_USER,
    yt_dlp_path: YTDLP,
    ffmpeg_path: FFMPEG,
    deno_path: 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\missing-deno.exe',
  });
  assert.equal(missingDeno.state.status, 'deps_missing');
  assert.deepEqual(missingDeno.state.deps, { yt_dlp: true, ffmpeg: true, deno: false });

  const disabled = h.engine.configure({
    config: baseConfig({ enabled: false }),
    bot_token: TOKEN,
    bot_user_id: BOT_USER,
    yt_dlp_path: YTDLP,
    ffmpeg_path: FFMPEG,
    deno_path: DENO,
  });
  assert.equal(disabled.state.status, 'disabled');
  assert.equal(disabled.state.music_status, 'disabled');
  assert.deepEqual(disabled.state.deps, { yt_dlp: true, ffmpeg: true, deno: true });

  const enabled = h.engine.configure({
    config: baseConfig({ default_volume: 73 }),
    bot_token: TOKEN,
    bot_user_id: BOT_USER,
    yt_dlp_path: YTDLP,
    ffmpeg_path: FFMPEG,
    deno_path: DENO,
  });
  assert.equal(enabled.state.status, 'idle');
  assert.equal(enabled.state.music_status, 'idle');
  assert.equal(enabled.state.volume, 73);

  // Partial config updates merge with the current config and keep paths / bot id.
  const partial = h.engine.configure({ config: { default_volume: 21 } });
  assert.equal(partial.state.volume, 21);
  assert.equal(partial.state.status, 'idle');
  assert.deepEqual(partial.state.deps, { yt_dlp: true, ffmpeg: true, deno: true });
  assert.equal(h.backend.botUserId, BOT_USER);

  // Out-of-range defaults are clamped.
  const clamped = h.engine.configure({ config: { default_volume: 999, max_queue_size: 0 }, yt_dlp_path: YTDLP, ffmpeg_path: FFMPEG, deno_path: DENO });
  assert.equal(clamped.state.volume, 100);

  // Every configure result is mirrored by a music.state event.
  const events = stateEvents(h);
  assert.ok(events.length >= 5);
  assert.equal(events.at(-1)!.status, 'idle');
  assert.deepEqual(events.at(-1), h.engine.getState());
  for (const state of events) {
    assert.deepEqual(Object.keys(state), STATE_KEYS);
  }
});

test('bot_token is never stored, logged, emitted or echoed', async () => {
  const h = createHarness();
  const configureResult = h.engine.configure({
    config: baseConfig(),
    bot_token: TOKEN,
    bot_user_id: BOT_USER,
    yt_dlp_path: YTDLP,
    ffmpeg_path: FFMPEG,
  });
  await flush();
  assert.ok(!JSON.stringify(configureResult).includes(TOKEN));
  assert.ok(!JSON.stringify(h.engine.getState()).includes(TOKEN));
  assert.ok(!JSON.stringify(h.events).includes(TOKEN));
  assert.ok(!JSON.stringify(h.logs).includes(TOKEN));
  assert.ok(h.logs.some((entry) => entry.message.includes('bot_token=received-and-discarded')));

  // Invalid bot_token types are rejected without logging the supplied value.
  const badToken = `${TOKEN}-in-object`;
  assert.throws(
    () => h.engine.configure({ bot_token: { nested: badToken } }),
    (err: unknown) => err instanceof EngineError && err.code === 'INVALID_PARAMS',
  );
  await flush();
  assert.ok(!JSON.stringify(h.logs).includes(badToken));
  assert.ok(!JSON.stringify(h.events).includes(badToken));
});

test('malformed configure calls are rejected atomically', () => {
  const h = createHarness();
  configureHarness(h, { default_volume: 61 });
  const before = h.engine.getState();
  const badInputs: unknown[] = [
    null,
    'config',
    12,
    [],
    { config: 'nope' },
    { config: [] },
    { bot_user_id: 123 },
    { bot_user_id: 'x'.repeat(65) },
    { yt_dlp_path: 9 },
    { ffmpeg_path: {} },
    { deno_path: 123 },
    { bot_token: 42 },
  ];
  for (const input of badInputs) {
    assert.throws(
      () => h.engine.configure(input),
      (err: unknown) => err instanceof EngineError && err.code === 'INVALID_PARAMS',
      JSON.stringify(input),
    );
  }
  assert.deepEqual(h.engine.getState(), before);
  assert.equal(h.backend.botUserId, BOT_USER);
  assert.deepEqual(h.engine.getState().deps, { yt_dlp: true, ffmpeg: true, deno: true });
});

test('keyword play: resolving -> connecting_voice -> buffering -> playing, exact args and state', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);

  // First leave yt-dlp hanging so the intermediate resolving state is observable.
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) {
      /* wait for the test to complete it */
    }
  };
  const promise = h.engine.play(
    playParams({
      query: '  never   gonna   give   you   up ',
      requested_by: 'owner-1',
      requester_name: '  Boss  ',
      trust_scope: 'owner',
    }),
  );
  await flush();
  assert.equal(h.engine.getState().status, 'resolving');
  assert.equal(h.engine.getState().music_status, 'idle');
  assert.equal(h.processes.ytDlpCalls().length, 1);
  assert.equal(h.processes.ffmpegCalls().length, 0);
  assert.equal(h.backend.joins.length, 0);

  const ytCall = h.processes.ytDlpCalls()[0]!;
  assert.equal(ytCall.exe, YTDLP);
  assert.deepEqual(ytCall.args, buildYtDlpResolveArgs('ytsearch1:never gonna give you up', DENO));
  assert.equal(ytCall.args[ytCall.args.indexOf('--js-runtimes') + 1], `deno:${DENO}`);
  assert.equal(ytCall.args.at(-2), '--');
  assert.equal(ytCall.args.at(-1), 'ytsearch1:never gonna give you up');
  assert.deepEqual(ytCall.options, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  completeYtDlp(ytCall, trackPayload({ title: 'Test Song', duration: 200, thumbnail: THUMB }));
  const result = await promise;

  // Voice join options: DAVE encryption on, undeafened listening? (selfDeaf true, selfMute false).
  assert.deepEqual(h.backend.joins, [
    { guildId: GUILD, channelId: CHANNEL, selfMute: false, selfDeaf: true, daveEncryption: true },
  ]);
  assert.equal(h.backend.botUserId, BOT_USER);

  // ffmpeg invocation: explicit exe, exact args, no shell.
  const ffCalls = h.processes.ffmpegCalls();
  assert.equal(ffCalls.length, 1);
  const ffCall = ffCalls[0]!;
  assert.equal(ffCall.exe, FFMPEG);
  assert.deepEqual(ffCall.args, buildFfmpegArgs(AUDIO_URL));
  assert.deepEqual(ffCall.args, ['-hide_banner', '-loglevel', 'error', '-i', AUDIO_URL, '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1']);
  assert.deepEqual(ffCall.options, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  // Playback pipeline: ffmpeg stdout -> backend.play with configured volume.
  assert.equal(h.backend.plays.length, 1);
  assert.equal(h.backend.plays[0]!.volume, 50);
  assert.equal(h.backend.plays[0]!.stream, ffCall.child.stdout);

  // Result (buffering until the player reports Playing).
  assert.equal(result.ok, true);
  assert.equal(result.action, 'playing');
  assert.equal(result.switched, false);
  assert.equal(result.title, 'Test Song');
  assert.equal(result.queue_index, null);
  assert.equal(result.message, '開始播放「Test Song」。');
  assert.deepEqual(result.state, h.engine.getState());
  assert.equal(result.state.status, 'buffering');
  assert.equal(result.state.music_status, 'idle');
  assert.equal(result.state.guild_id, GUILD);
  assert.equal(result.state.channel_id, CHANNEL);
  assert.equal(result.state.guild_name, null);
  assert.equal(result.state.voice_channel_name, null);
  assert.equal(result.state.volume, 50);
  assert.deepEqual(result.state.queue, []);
  assert.equal(result.state.error, null);
  assert.equal(result.state.idle_remaining_seconds, null);
  assert.deepEqual(result.state.current, {
    title: 'Test Song',
    thumbnail_url: THUMB,
    duration_seconds: 200,
    position_seconds: 0,
    requested_by: 'owner-1',
    requester_name: 'Boss',
  });
  assert.deepEqual(Object.keys(result.state.current!), ['title', 'thumbnail_url', 'duration_seconds', 'position_seconds', 'requested_by', 'requester_name']);

  h.backend.triggerPlaying();
  const playing = h.engine.getState();
  assert.equal(playing.status, 'playing');
  assert.equal(playing.music_status, 'playing');
  assert.equal(h.backend.plays[0]!.handle.stopped, 0);

  // Status event sequence on the wire.
  assert.deepEqual(
    stateEvents(h).map((state) => state.status),
    ['idle', 'resolving', 'connecting_voice', 'buffering', 'playing'],
  );
});

test('YouTube URL plays pass exactly one normalized target after "--"', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['URL Song']);
  const result = await h.engine.play(playParams({ query: 'https://youtu.be/dQw4w9WgXcQ?t=5' }));
  assert.equal(result.action, 'playing');
  const args = h.processes.ytDlpCalls()[0]!.args;
  const dash = args.indexOf('--');
  assert.ok(dash > 0);
  assert.deepEqual(args.slice(dash + 1), ['https://youtu.be/dQw4w9WgXcQ?t=5']);
  assert.equal(args.length, dash + 2);

  // Queue a second play with an uppercase watch URL.
  autoTitles(h, ['Watch URL Song']);
  h.backend.triggerPlaying();
  const second = await h.engine.play(playParams({ query: 'HTTPS://WWW.YOUTUBE.COM/watch?v=dQw4w9WgXcQ&t=42s' }));
  assert.equal(second.action, 'queued');
  const secondArgs = h.processes.ytDlpCalls()[1]!.args;
  assert.deepEqual(secondArgs.slice(secondArgs.indexOf('--') + 1), ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s']);
});

test('dangerous or unsupported !play input is rejected before any process is spawned', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  const cases: Array<[string, string]> = [
    ['-evil', 'INVALID_QUERY'],
    ['--exec id', 'INVALID_QUERY'],
    ['   -f bestaudio', 'INVALID_QUERY'],
    ['https://evil.com/x', 'UNSUPPORTED_URL'],
    ['https://youtube.com.evil.com/watch?v=1', 'UNSUPPORTED_URL'],
    ['https://www.youtube.com/playlist?list=PL123', 'UNSUPPORTED_URL'],
    ['http://evil.com/watch?v=abc', 'UNSUPPORTED_URL'],
    ['file:///C:/Windows/win.ini', 'INVALID_URL'],
    ['file://youtube.com/x', 'INVALID_URL'],
    ['javascript:alert(1)', 'INVALID_URL'],
    ['www.evil.com', 'INVALID_URL'],
    ['C:\\Windows\\System32\\cmd.exe', 'INVALID_URL'],
    ['127.0.0.1:8080/x', 'INVALID_URL'],
    ['keyword https://evil.com', 'INVALID_URL'],
    ['', 'EMPTY_QUERY'],
    ['   ', 'EMPTY_QUERY'],
  ];
  for (const [query, code] of cases) {
    await rejectCode(h.engine.play(playParams({ query })), code);
  }
  assert.equal(h.processes.calls.length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.engine.getState().status, 'idle');

  // Missing / invalid routing parameters never spawn anything either.
  await rejectCode(h.engine.play(playParams({ channel_id: null })), 'NO_VOICE_CHANNEL');
  await rejectCode(h.engine.play(playParams({ channel_id: '' })), 'NO_VOICE_CHANNEL');
  await rejectCode(h.engine.play(playParams({ trust_scope: 'admin' })), 'INVALID_PARAMS');
  await rejectCode(h.engine.play(playParams({ guild_id: '' })), 'INVALID_PARAMS');
  await rejectCode(h.engine.play(playParams({ requested_by: '' })), 'INVALID_PARAMS');
  await rejectCode(h.engine.play(null), 'INVALID_PARAMS');
  await rejectCode(h.engine.play('not an object'), 'INVALID_PARAMS');
  assert.equal(h.processes.calls.length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.engine.getState().status, 'idle');
});

test('empty channel_id yields a clear instruction to join a voice channel first', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  const err = await rejectCode(h.engine.play(playParams({ channel_id: null })), 'NO_VOICE_CHANNEL');
  assert.match(err.message, /請先加入語音頻道/);
  const err2 = await rejectCode(h.engine.play(playParams({ query: '-evil', channel_id: null })), 'INVALID_QUERY');
  assert.match(err2.message, /不可用「-」開頭/);
});

test('disabled config and missing tools block play with clear Chinese errors and degraded status', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  assert.equal(h.engine.getState().status, 'idle');

  h.engine.configure({ config: baseConfig({ enabled: false }) });
  const disabledErr = await rejectCode(h.engine.play(playParams()), 'DISABLED');
  assert.match(disabledErr.message, /音樂功能已在設定中停用/);
  let state = h.engine.getState();
  assert.equal(state.status, 'disabled');
  assert.equal(state.music_status, 'disabled');
  assert.equal(h.processes.calls.length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.backend.leaves, 0);

  h.engine.configure({ config: baseConfig({ enabled: true }), yt_dlp_path: 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\missing-yt-dlp.exe', ffmpeg_path: FFMPEG, deno_path: DENO });
  const depsErr = await rejectCode(h.engine.play(playParams()), 'DEPENDENCY_MISSING');
  assert.match(depsErr.message, /音樂元件尚未安裝或路徑無效/);
  state = h.engine.getState();
  assert.equal(state.status, 'deps_missing');
  assert.equal(state.music_status, 'deps_missing');
  assert.deepEqual(state.deps, { yt_dlp: false, ffmpeg: true, deno: true });
  assert.equal(h.processes.calls.length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.backend.leaves, 0);

  // Relative tool paths are not PATH-resolved.
  h.engine.configure({ yt_dlp_path: 'yt-dlp.exe', ffmpeg_path: 'ffmpeg.exe', deno_path: 'deno.exe' });
  assert.equal((await rejectCode(h.engine.play(playParams()), 'DEPENDENCY_MISSING')).code, 'DEPENDENCY_MISSING');
  assert.equal(h.engine.getState().status, 'deps_missing');

  // Installing all three tools makes the engine idle again and playable.
  h.engine.configure({ yt_dlp_path: YTDLP, ffmpeg_path: FFMPEG, deno_path: DENO });
  assert.equal(h.engine.getState().status, 'idle');
  autoTitles(h, ['Recovered']);
  const result = await h.engine.play(playParams());
  assert.equal(result.action, 'playing');
  assert.equal(result.title, 'Recovered');
});

test('removing a tool file after configuration is reflected on the next state poll / play', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  assert.equal(h.engine.getState().status, 'idle');
  h.files.delete(FFMPEG);
  const state = h.engine.getState();
  assert.deepEqual(state.deps, { yt_dlp: true, ffmpeg: false, deno: true });
  assert.equal(state.status, 'deps_missing');
  assert.equal(state.music_status, 'deps_missing');
  await rejectCode(h.engine.play(playParams()), 'DEPENDENCY_MISSING');
  h.files.add(FFMPEG);
  assert.equal(h.engine.getState().status, 'idle');
});

test('permission matrix: owner always, friend needs allow_friends, public needs allow_public', async () => {
  async function attempt(configOverrides: Partial<MusicConfig>, scope: string): Promise<{ ok: boolean; code?: string; message?: string; h: Harness }> {
    const h = createHarness();
    configureHarness(h, configOverrides);
    addHumans(h);
    autoTitles(h, ['Allowed Song']);
    try {
      await h.engine.play(playParams({ trust_scope: scope, requested_by: `user-${scope}` }));
      return { ok: true, h };
    } catch (err) {
      return {
        ok: false,
        code: err instanceof EngineError ? err.code : 'OTHER',
        message: err instanceof Error ? err.message : String(err),
        h,
      };
    }
  }

  const closedForOthers = { allow_friends: false, allow_public: false };
  const owner = await attempt(closedForOthers, 'owner');
  assert.equal(owner.ok, true);
  assert.equal(owner.h.backend.plays.length, 1);
  const friendDenied = await attempt(closedForOthers, 'friend');
  assert.equal(friendDenied.ok, false);
  assert.equal(friendDenied.code, 'FORBIDDEN');
  assert.match(friendDenied.message!, /朋友點歌功能已停用/);
  assert.equal(friendDenied.h.processes.calls.length, 0);
  assert.equal(friendDenied.h.backend.joins.length, 0);
  assert.equal(friendDenied.h.engine.getState().status, 'idle');
  const publicDenied = await attempt(closedForOthers, 'public');
  assert.equal(publicDenied.ok, false);
  assert.equal(publicDenied.code, 'FORBIDDEN');
  assert.match(publicDenied.message!, /公開點歌功能已停用/);

  const friendsOnly = await attempt({ allow_friends: true, allow_public: false }, 'friend');
  assert.equal(friendsOnly.ok, true);
  assert.equal((await attempt({ allow_friends: true, allow_public: false }, 'public')).code, 'FORBIDDEN');

  assert.equal((await attempt({ allow_friends: false, allow_public: true }, 'friend')).code, 'FORBIDDEN');
  assert.equal((await attempt({ allow_friends: false, allow_public: true }, 'public')).ok, true);

  // Defaults: friends allowed, public denied.
  assert.equal((await attempt({}, 'friend')).ok, true);
  assert.equal((await attempt({}, 'public')).code, 'FORBIDDEN');

  // Unknown trust scope is rejected before any process spawn.
  const invalidScope = await attempt({ allow_public: true, allow_friends: true }, 'moderator');
  assert.equal(invalidScope.ok, false);
  assert.equal(invalidScope.code, 'INVALID_PARAMS');
  assert.equal(invalidScope.h.processes.calls.length, 0);
});

test('max_queue_size limits playing + pending and rejects before resolving new tracks', async () => {
  const h = createHarness();
  configureHarness(h, { max_queue_size: 2 });
  addHumans(h);
  autoTitles(h, ['Song 1', 'Song 2', 'Song 3']);

  const first = await h.engine.play(playParams({ query: 'one' }));
  assert.equal(first.action, 'playing');
  h.backend.triggerPlaying();

  const second = await h.engine.play(playParams({ query: 'two' }));
  assert.equal(second.action, 'queued');
  assert.equal(second.queue_index, 0);
  assert.equal(second.message, '已將「Song 2」加入待播佇列（第 1 首）。');
  assert.equal(second.state.status, 'playing');
  assert.equal(second.state.current!.title, 'Song 1');
  assert.equal(second.state.queue.length, 1);

  const fullErr = await rejectCode(h.engine.play(playParams({ query: 'three' })), 'QUEUE_FULL');
  assert.match(fullErr.message, /上限 2 首/);
  assert.equal(h.processes.ytDlpCalls().length, 2);
  assert.equal(h.processes.ffmpegCalls().length, 1);
  assert.equal(h.engine.getState().queue.length, 1);

  // Paused playback still counts towards the queue capacity.
  h.engine.pause();
  await rejectCode(h.engine.play(playParams({ query: 'three' })), 'QUEUE_FULL');
  assert.equal(h.processes.ytDlpCalls().length, 2);

  // A fresh single-slot queue rejects the second request while one is playing.
  const single = createHarness();
  configureHarness(single, { max_queue_size: 1 });
  addHumans(single);
  autoTitles(single, ['Only One', 'Blocked']);
  await single.engine.play(playParams({ query: 'one' }));
  single.backend.triggerPlaying();
  await rejectCode(single.engine.play(playParams({ query: 'two' })), 'QUEUE_FULL');
  assert.equal(single.processes.ytDlpCalls().length, 1);
});

test('max_per_user counts only non-owner pending items; owner is exempt', async () => {
  const h = createHarness();
  configureHarness(h, { max_per_user: 2, max_queue_size: 50, allow_friends: true });
  addHumans(h);
  autoTitles(h, ['Song 1', 'Song 2', 'Song 3', 'Song 4', 'Song 5', 'Song 6', 'Song 7']);
  const byFriend1 = (query: string) =>
    h.engine.play(playParams({ query, requested_by: 'friend-1', requester_name: 'Friend One', trust_scope: 'friend' }));
  const byOwner = (query: string) =>
    h.engine.play(playParams({ query, requested_by: 'owner-1', requester_name: 'Owner', trust_scope: 'owner' }));

  const playing = await byFriend1('a');
  assert.equal(playing.action, 'playing');
  assert.equal(playing.state.current!.requester_name, 'Friend One');
  h.backend.triggerPlaying();

  const firstPending = await byFriend1('b');
  assert.equal(firstPending.action, 'queued');
  assert.equal(firstPending.queue_index, 0);
  const secondPending = await byFriend1('c');
  assert.equal(secondPending.queue_index, 1);
  assert.equal(secondPending.state.queue.length, 2);
  assert.deepEqual(Object.keys(secondPending.state.queue[0]!), ['index', 'title', 'duration_seconds', 'requested_by', 'requester_name']);

  const limitErr = await rejectCode(byFriend1('d'), 'USER_LIMIT');
  assert.match(limitErr.message, /最多只能有 2 首待播歌曲/);
  assert.equal(h.processes.ytDlpCalls().length, 3);
  assert.equal(h.engine.getState().queue.length, 2);

  // Another user still has quota.
  const otherFriend = await h.engine.play(
    playParams({ query: 'e', requested_by: 'friend-2', requester_name: 'Friend Two', trust_scope: 'friend' }),
  );
  assert.equal(otherFriend.action, 'queued');
  assert.equal(otherFriend.queue_index, 2);

  // Owner is exempt from the per-user cap.
  const ownerA = await byOwner('f');
  const ownerB = await byOwner('g');
  assert.equal(ownerA.action, 'queued');
  assert.equal(ownerA.queue_index, 3);
  assert.equal(ownerB.action, 'queued');
  assert.equal(ownerB.queue_index, 4);

  const state = h.engine.getState();
  assert.equal(state.current!.title, 'Song 1');
  assert.deepEqual(
    state.queue.map((item) => [item.index, item.title, item.requested_by, item.requester_name]),
    [
      [0, 'Song 2', 'friend-1', 'Friend One'],
      [1, 'Song 3', 'friend-1', 'Friend One'],
      [2, 'Song 4', 'friend-2', 'Friend Two'],
      [3, 'Song 5', 'owner-1', 'Owner'],
      [4, 'Song 6', 'owner-1', 'Owner'],
    ],
  );
});

test('duration limit rejects too-long tracks, live streams and null durations, and leaves playing audio untouched', async () => {
  const h = createHarness();
  configureHarness(h, { max_duration_minutes: 2 });
  addHumans(h);

  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Long Song', duration: 121 }));
  };
  const longErr = await rejectCode(h.engine.play(playParams({ query: 'long' })), 'DURATION_LIMIT');
  assert.match(longErr.message, /2 分鐘/);
  assert.equal(h.processes.ytDlpCalls().length, 1);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.processes.ffmpegCalls().length, 0);
  assert.equal(h.engine.getState().status, 'idle');
  assert.equal(h.engine.getState().current, null);
  assert.equal(h.engine.getState().error, null);

  // Live stream and null/missing duration are rejected before joining voice.
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Live Stream', duration: 60, is_live: true }));
  };
  await rejectCode(h.engine.play(playParams({ query: 'live' })), 'LIVE_NOT_SUPPORTED');
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Live Status', duration: 60, live_status: 'is_live' }));
  };
  await rejectCode(h.engine.play(playParams({ query: 'live2' })), 'LIVE_NOT_SUPPORTED');
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Unknown Dur', duration: null }));
  };
  await rejectCode(h.engine.play(playParams({ query: 'unknown' })), 'INVALID_DURATION');
  assert.equal(h.backend.joins.length, 0);

  // Exactly at the limit is allowed.
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Exact Limit', duration: 120 }));
  };
  const exact = await h.engine.play(playParams({ query: 'exact' }));
  assert.equal(exact.action, 'playing');
  assert.equal(exact.state.current!.duration_seconds, 120);
  h.backend.triggerPlaying();

  // A rejected pending request must not disturb the playing track.
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Too Long For Queue', duration: 600 }));
  };
  await rejectCode(h.engine.play(playParams({ query: 'too long' })), 'DURATION_LIMIT');
  const state = h.engine.getState();
  assert.equal(state.status, 'playing');
  assert.equal(state.current!.title, 'Exact Limit');
  assert.deepEqual(state.queue, []);
  assert.equal(state.error, null);
  assert.equal(h.backend.plays.length, 1);
  assert.equal(h.backend.plays[0]!.handle.stopped, 0);
  assert.equal(h.processes.ffmpegCalls().length, 1);
  assert.equal(h.processes.ffmpegCalls()[0]!.child.killed, false);
});

test('play without bot_user_id is rejected before resolving and works once configured', async () => {
  const h = createHarness();
  configureHarness(h, {}, { bot_user_id: null });
  addHumans(h);
  const err = await rejectCode(h.engine.play(playParams()), 'VOICE_ERROR');
  assert.match(err.message, /Bot 的使用者 ID/);
  assert.equal(h.processes.ytDlpCalls().length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.engine.getState().status, 'idle');

  h.engine.configure({ bot_user_id: BOT_USER });
  assert.equal(h.backend.botUserId, BOT_USER);
  autoTitles(h, ['Now Works']);
  const result = await h.engine.play(playParams());
  assert.equal(result.action, 'playing');
  assert.equal(h.backend.joins.length, 1);
});
