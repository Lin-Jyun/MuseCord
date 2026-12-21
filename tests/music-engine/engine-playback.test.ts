import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';
import {
  addHumans,
  autoTitles,
  CHANNEL,
  completeYtDlp,
  configureHarness,
  createHarness,
  GUILD,
  playParams,
  rejectCode,
  stateEvents,
  THUMB,
  trackPayload,
} from './helpers.ts';
import type { Harness } from './helpers.ts';
import type { MusicPlayResult } from '../../sidecar/music-engine/src/types.ts';

function throwsCode(fn: () => unknown, code: string): EngineError {
  let captured: unknown;
  assert.throws(fn, (err: unknown) => {
    captured = err;
    return err instanceof EngineError && err.code === code;
  });
  return captured as EngineError;
}

async function startAndPlay(h: Harness, overrides: Record<string, unknown> = {}): Promise<MusicPlayResult> {
  const result = await h.engine.play(playParams(overrides));
  if (result.action === 'playing') h.backend.triggerPlaying();
  return result;
}

function taskkillFor(h: Harness, pid: number | undefined): boolean {
  return h.processes.taskkillCalls().some((call) => call.args.includes(String(pid)));
}

test('pause, resume, volume and position tracking behave consistently', async () => {
  const h = createHarness();
  configureHarness(h, { default_volume: 40 });
  addHumans(h);
  autoTitles(h, ['Test Song'], { duration: 200, thumbnail: THUMB });

  const play = await h.engine.play(playParams({ requester_name: 'Alice' }));
  assert.equal(play.state.volume, 40);
  assert.equal(play.state.status, 'buffering');
  assert.equal(h.backend.plays.length, 1);
  assert.equal(h.backend.plays[0]!.volume, 40);
  const handle = h.backend.plays[0]!.handle;

  // Not playing yet: pause/resume are rejected.
  assert.match(throwsCode(() => h.engine.pause(), 'NO_ACTIVE_TRACK').message, /目前沒有正在播放的歌曲/);
  assert.match(throwsCode(() => h.engine.resume(), 'NO_ACTIVE_TRACK').message, /目前沒有暫停中的歌曲/);

  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().current!.position_seconds, 0);
  h.timers.advance(5000);
  assert.equal(h.engine.getState().current!.position_seconds, 5);

  const paused = h.engine.pause();
  assert.equal(paused.ok, true);
  assert.equal(paused.message, '已暫停播放「Test Song」。');
  assert.equal(paused.state.status, 'paused');
  assert.equal(paused.state.music_status, 'paused');
  assert.deepEqual(paused.state, h.engine.getState());
  assert.equal(handle.paused, 1);
  assert.equal(handle.pausedState, true);
  assert.equal(stateEvents(h).at(-1)!.status, 'paused');

  // Pausing again is an idempotent success that does not touch the player.
  const pausedAgain = h.engine.pause();
  assert.equal(pausedAgain.ok, true);
  assert.match(pausedAgain.message, /已經暫停/);
  assert.equal(handle.paused, 1);

  // Time and position freeze while paused.
  h.timers.advance(10_000);
  assert.equal(h.engine.getState().current!.position_seconds, 5);

  // Volume commands apply immediately to the active handle and are clamped.
  assert.equal(h.engine.setVolume({ volume: 80 }).state.volume, 80);
  assert.equal(h.engine.setVolume({ volume: -5 }).state.volume, 0);
  assert.equal(h.engine.setVolume({ volume: 150 }).state.volume, 100);
  const vol = h.engine.setVolume({ volume: 55.6 });
  assert.equal(vol.ok, true);
  assert.equal(vol.message, '音量已調整為 56%。');
  assert.equal(vol.state.volume, 56);
  assert.equal(vol.state.status, 'paused');
  assert.deepEqual(handle.volumes, [80, 0, 100, 56]);

  for (const bad of [{ volume: '50' }, {}, { volume: Number.NaN }, { volume: Infinity }, null, 'x']) {
    assert.throws(
      () => h.engine.setVolume(bad),
      (err: unknown) => err instanceof EngineError && err.code === 'INVALID_PARAMS',
      JSON.stringify(bad),
    );
  }
  assert.equal(h.engine.getState().volume, 56);
  assert.equal(handle.volumes.length, 4);

  const resumed = h.engine.resume();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.message, '已繼續播放「Test Song」。');
  assert.equal(resumed.state.status, 'playing');
  assert.equal(resumed.state.music_status, 'playing');
  assert.equal(handle.resumed, 1);
  assert.equal(handle.pausedState, false);
  const resumedAgain = h.engine.resume();
  assert.equal(resumedAgain.ok, true);
  assert.match(resumedAgain.message, /正在播放中/);
  assert.equal(handle.resumed, 1);

  // Position excludes the 10 s paused span and clamps at the known duration.
  h.timers.advance(3000);
  assert.equal(h.engine.getState().current!.position_seconds, 8);
  h.timers.advance(500_000);
  assert.equal(h.engine.getState().current!.position_seconds, 200);
  assert.equal(h.engine.getState().current!.duration_seconds, 200);
  assert.deepEqual(h.engine.getState().current, {
    title: 'Test Song',
    thumbnail_url: THUMB,
    duration_seconds: 200,
    position_seconds: 200,
    requested_by: 'user-1',
    requester_name: 'Alice',
  });

  const statuses = stateEvents(h).map((state) => state.status);
  assert.deepEqual(statuses.slice(0, 6), ['idle', 'resolving', 'connecting_voice', 'buffering', 'playing', 'paused']);
  assert.ok(statuses.includes('playing'));
});

test('ending a track immediately starts the next; ending the last track arms the idle timer and auto-leaves', async () => {
  const h = createHarness();
  configureHarness(h, { idle_disconnect_seconds: 300 });
  addHumans(h);
  autoTitles(h, ['A', 'B', 'C']);

  const a = await startAndPlay(h, { query: 'a' });
  assert.equal(a.action, 'playing');
  const b = await h.engine.play(playParams({ query: 'b' }));
  const c = await h.engine.play(playParams({ query: 'c' }));
  assert.equal(b.action, 'queued');
  assert.equal(b.queue_index, 0);
  assert.equal(c.action, 'queued');
  assert.equal(c.queue_index, 1);
  assert.deepEqual(h.engine.getState().queue.map((item) => item.title), ['B', 'C']);
  assert.equal(h.processes.ffmpegCalls().length, 1);
  assert.equal(h.backend.plays.length, 1);

  const childA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;

  // A ends → B starts right away, A's ffmpeg and player are cleaned up.
  h.backend.triggerEnded();
  assert.equal(handleA.stopped, 1);
  assert.equal(childA.killed, true);
  assert.ok(taskkillFor(h, childA.pid));
  assert.equal(h.processes.ffmpegCalls().length, 2);
  assert.equal(h.backend.plays.length, 2);
  let state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.current!.title, 'B');
  assert.deepEqual(state.queue.map((item) => item.title), ['C']);
  assert.equal(state.guild_id, GUILD);
  assert.equal(state.idle_remaining_seconds, null);

  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  h.backend.triggerEnded();
  state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.current!.title, 'C');
  assert.deepEqual(state.queue, []);
  assert.equal(h.backend.plays.length, 3);
  assert.equal(h.processes.ffmpegCalls().length, 3);

  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  const childC = h.processes.ffmpegCalls()[2]!.child;
  const handleC = h.backend.plays[2]!.handle;

  // C ends with an empty queue → ENDED + idle timer, still connected.
  h.backend.triggerEnded();
  state = h.engine.getState();
  assert.equal(state.status, 'ended');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, GUILD);
  assert.equal(state.channel_id, CHANNEL);
  assert.equal(state.error, null);
  assert.equal(state.idle_remaining_seconds, 300);
  assert.equal(handleC.stopped, 1);
  assert.equal(childC.killed, true);
  assert.equal(h.backend.plays.length, 3);
  assert.equal(h.processes.ffmpegCalls().length, 3);
  assert.equal(h.backend.leaves, 0);
  assert.equal(stateEvents(h).at(-1)!.status, 'ended');

  // Before the idle timeout nothing happens.
  h.timers.advance(299_000);
  assert.equal(h.backend.leaves, 0);
  assert.equal(h.engine.getState().status, 'ended');
  assert.equal(h.engine.getState().idle_remaining_seconds, 1);

  // On expiry: leave voice, reset to idle, no callbacks for the stopped player.
  h.timers.advance(1000);
  assert.equal(h.backend.leaves, 1);
  state = h.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(state.error, null);
  assert.equal(h.timers.pendingCount, 0);
  assert.equal(stateEvents(h).at(-1)!.status, 'idle');
  assert.equal(stateEvents(h).at(-1)!.idle_remaining_seconds, null);

  // Every ffmpeg we spawned was killed (no orphans).
  for (const call of h.processes.ffmpegCalls()) {
    assert.equal(call.child.killed, true);
    assert.ok(taskkillFor(h, call.child.pid));
  }
});

test('skip stops the current track, advances the queue and ends gracefully on the last track', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A', 'B', 'C']);

  await startAndPlay(h, { query: 'a' });
  await h.engine.play(playParams({ query: 'b' }));
  await h.engine.play(playParams({ query: 'c' }));
  const childA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;

  const skippedA = h.engine.skip();
  assert.equal(skippedA.ok, true);
  assert.equal(skippedA.message, '已跳過「A」，正在播放「B」。');
  assert.equal(skippedA.state.status, 'buffering');
  assert.equal(skippedA.state.current!.title, 'B');
  assert.deepEqual(skippedA.state.queue.map((item) => item.title), ['C']);
  assert.equal(handleA.stopped, 1);
  assert.equal(childA.killed, true);
  assert.ok(taskkillFor(h, childA.pid));
  assert.equal(h.backend.plays.length, 2);
  assert.equal(h.processes.ffmpegCalls().length, 2);

  h.backend.triggerPlaying();
  h.engine.pause();
  assert.equal(h.engine.getState().status, 'paused');
  const childB = h.processes.ffmpegCalls()[1]!.child;
  const handleB = h.backend.plays[1]!.handle;
  const skippedB = h.engine.skip();
  assert.equal(skippedB.message, '已跳過「B」，正在播放「C」。');
  assert.equal(skippedB.state.status, 'buffering');
  assert.equal(skippedB.state.current!.title, 'C');
  assert.equal(handleB.stopped, 1);
  assert.equal(childB.killed, true);
  assert.equal(h.backend.plays.length, 3);

  h.backend.triggerPlaying();
  const childC = h.processes.ffmpegCalls()[2]!.child;
  const handleC = h.backend.plays[2]!.handle;
  const skippedC = h.engine.skip();
  assert.equal(skippedC.message, '已跳過「C」，待播佇列已無其他歌曲。');
  assert.equal(skippedC.state.status, 'ended');
  assert.equal(skippedC.state.music_status, 'idle');
  assert.equal(skippedC.state.current, null);
  assert.equal(skippedC.state.idle_remaining_seconds, 300);
  assert.equal(handleC.stopped, 1);
  assert.equal(childC.killed, true);
  assert.equal(h.backend.plays.length, 3);
  assert.equal(h.backend.leaves, 0);

  h.timers.advance(300_000);
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.engine.getState().status, 'idle');
  assert.equal(h.engine.getState().idle_remaining_seconds, null);

  const err = throwsCode(() => h.engine.skip(), 'NO_ACTIVE_TRACK');
  assert.match(err.message, /目前沒有正在播放的歌曲/);
});

test('remove and clear only touch the pending queue, never the current track', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A', 'B', 'C', 'D']);

  await startAndPlay(h, { query: 'a' });
  await h.engine.play(playParams({ query: 'b', requested_by: 'u2', requester_name: 'Bob' }));
  await h.engine.play(playParams({ query: 'c', requested_by: 'u3', requester_name: null }));
  await h.engine.play(playParams({ query: 'd', requested_by: 'u2', requester_name: 'Bob' }));
  assert.deepEqual(h.engine.getState().queue, [
    { index: 0, title: 'B', duration_seconds: 200, requested_by: 'u2', requester_name: 'Bob' },
    { index: 1, title: 'C', duration_seconds: 200, requested_by: 'u3', requester_name: null },
    { index: 2, title: 'D', duration_seconds: 200, requested_by: 'u2', requester_name: 'Bob' },
  ]);

  const removed = h.engine.remove({ index: 1 });
  assert.equal(removed.ok, true);
  assert.equal(removed.message, '已從待播佇列移除「C」。');
  assert.equal(removed.removed_index, 1);
  assert.deepEqual(removed.removed, { title: 'C', requested_by: 'u3' });
  assert.deepEqual(removed.state, h.engine.getState());
  let state = h.engine.getState();
  assert.deepEqual(
    state.queue.map((item) => [item.index, item.title]),
    [
      [0, 'B'],
      [1, 'D'],
    ],
  );
  assert.equal(state.current!.title, 'A');
  assert.equal(state.status, 'playing');
  assert.equal(h.backend.plays.length, 1);
  assert.equal(h.backend.plays[0]!.handle.stopped, 0);
  assert.equal(h.processes.ffmpegCalls()[0]!.child.killed, false);

  // Out-of-range / malformed indexes never mutate the queue.
  for (const index of [2, 5, -1, 100]) {
    assert.throws(
      () => h.engine.remove({ index }),
      (err: unknown) => err instanceof EngineError && err.code === 'INVALID_INDEX',
      String(index),
    );
  }
  for (const bad of [{ index: 0.5 }, { index: '0' }, {}, null, 'x', { index: true }]) {
    assert.throws(
      () => h.engine.remove(bad),
      (err: unknown) => err instanceof EngineError && err.code === 'INVALID_PARAMS',
      JSON.stringify(bad),
    );
  }
  assert.deepEqual(h.engine.getState().queue.map((item) => item.title), ['B', 'D']);

  const cleared = h.engine.clear();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed_count, 2);
  assert.equal(cleared.message, '已清空待播佇列（共 2 首）。');
  assert.deepEqual(cleared.state.queue, []);
  state = h.engine.getState();
  assert.equal(state.current!.title, 'A');
  assert.equal(state.status, 'playing');
  assert.equal(h.backend.plays[0]!.handle.stopped, 0);
  assert.equal(h.processes.ffmpegCalls()[0]!.child.killed, false);
  assert.equal(h.backend.plays.length, 1);

  const again = h.engine.clear();
  assert.equal(again.removed_count, 0);
  assert.equal(again.message, '待播佇列已經是空的。');
  assert.throws(
    () => h.engine.remove({ index: 0 }),
    (err: unknown) => err instanceof EngineError && err.code === 'INVALID_INDEX',
  );
});

test('stop kills children, clears the queue, leaves voice and is idempotent', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A', 'B']);

  await startAndPlay(h, { query: 'a' });
  await h.engine.play(playParams({ query: 'b' }));
  const childA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;

  const stopped = h.engine.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.message, '已停止播放、清空佇列並離開語音頻道。');
  assert.equal(handleA.stopped, 1);
  assert.equal(childA.killed, true);
  assert.ok(taskkillFor(h, childA.pid));
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.timers.pendingCount, 0);
  let state = h.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.error, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.deepEqual(stopped.state, state);

  const again = h.engine.stop();
  assert.equal(again.ok, true);
  assert.equal(again.message, '目前沒有播放中的音樂。');
  assert.equal(again.state.status, 'idle');
  assert.equal(again.state.current, null);
  assert.equal(stateEvents(h).at(-1)!.status, 'idle');

  // Stop while still buffering (player never reported Playing).
  const buffering = createHarness();
  configureHarness(buffering);
  addHumans(buffering);
  autoTitles(buffering, ['X']);
  await buffering.engine.play(playParams({ query: 'x' }));
  assert.equal(buffering.engine.getState().status, 'buffering');
  const stoppedBuffering = buffering.engine.stop();
  assert.equal(stoppedBuffering.message, '已停止播放、清空佇列並離開語音頻道。');
  assert.equal(buffering.backend.plays[0]!.handle.stopped, 1);
  assert.equal(buffering.processes.ffmpegCalls()[0]!.child.killed, true);
  assert.equal(buffering.backend.leaves, 1);
  assert.equal(buffering.engine.getState().status, 'idle');

  // Playback error keeps the pending queue; skip starts the next item; stop then clears paused state and timers.
  const errored = createHarness();
  configureHarness(errored);
  addHumans(errored);
  autoTitles(errored, ['A', 'B']);
  await startAndPlay(errored, { query: 'a' });
  await errored.engine.play(playParams({ query: 'b' }));
  errored.backend.triggerError('播放音訊時發生錯誤，請嘗試下一首。');
  state = errored.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.music_status, 'error');
  assert.equal(state.error, '播放音訊時發生錯誤，請嘗試下一首。');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue.map((item) => item.title), ['B']);
  assert.equal(state.idle_remaining_seconds, 300);
  assert.equal(errored.backend.plays.length, 1);
  assert.equal(errored.backend.plays[0]!.handle.stopped, 1);

  const skipped = errored.engine.skip();
  assert.equal(skipped.message, '已開始播放「B」。');
  assert.equal(skipped.state.status, 'buffering');
  assert.equal(skipped.state.current!.title, 'B');
  assert.equal(skipped.state.error, null);
  assert.equal(skipped.state.idle_remaining_seconds, null);
  assert.deepEqual(skipped.state.queue, []);
  assert.equal(errored.backend.plays.length, 2);
  errored.backend.triggerPlaying();
  errored.engine.pause();
  const stoppedPaused = errored.engine.stop();
  assert.equal(stoppedPaused.message, '已停止播放、清空佇列並離開語音頻道。');
  state = errored.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.error, null);
  assert.equal(state.current, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(errored.timers.pendingCount, 0);
  assert.equal(errored.backend.plays[1]!.handle.stopped, 1);
});

test('playing in another guild/channel leaves the old voice session, clears its queue and reports switched', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h, [
    { user_id: 'human-1', channel_id: 'channel-1' },
    { guild_id: 'guild-2', user_id: 'human-2', channel_id: 'channel-2' },
    { guild_id: 'guild-2', user_id: 'human-3', channel_id: 'channel-3' },
  ]);
  autoTitles(h, ['A', 'B', 'C', 'D', 'E', 'F']);

  const first = await startAndPlay(h, { query: 'a' });
  assert.equal(first.action, 'playing');
  assert.equal(first.switched, false);
  assert.equal(first.message, '開始播放「A」。');
  const queuedB = await h.engine.play(playParams({ query: 'b' }));
  assert.equal(queuedB.action, 'queued');
  assert.equal(queuedB.queue_index, 0);
  const childA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;
  assert.equal(h.backend.joins.length, 1);

  // Different guild AND different channel: leave old channel, clear queue, join new channel, play C.
  const switched = await h.engine.play(playParams({ query: 'c', guild_id: 'guild-2', channel_id: 'channel-2' }));
  assert.equal(switched.ok, true);
  assert.equal(switched.action, 'playing');
  assert.equal(switched.switched, true);
  assert.equal(switched.title, 'C');
  assert.equal(switched.queue_index, null);
  assert.equal(switched.message, '已離開原本的語音頻道並切換至新頻道（原播放與待播佇列已清空），開始播放「C」。');
  assert.equal(switched.state.guild_id, 'guild-2');
  assert.equal(switched.state.channel_id, 'channel-2');
  assert.equal(switched.state.current!.title, 'C');
  assert.deepEqual(switched.state.queue, []);
  assert.equal(switched.state.status, 'buffering');
  assert.equal(switched.state.idle_remaining_seconds, null);
  assert.equal(handleA.stopped, 1);
  assert.equal(childA.killed, true);
  assert.ok(taskkillFor(h, childA.pid));
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.backend.joins.length, 2);
  assert.deepEqual(h.backend.joins[1], { guildId: 'guild-2', channelId: 'channel-2', selfMute: false, selfDeaf: true, daveEncryption: true });
  assert.equal(h.processes.ffmpegCalls().length, 2);
  assert.equal(h.backend.plays.length, 2);
  assert.equal(h.processes.ffmpegCalls()[1]!.child.stdout, h.backend.plays[1]!.stream);

  h.backend.triggerPlaying();
  h.engine.pause();
  const childC = h.processes.ffmpegCalls()[1]!.child;
  const handleC = h.backend.plays[1]!.handle;

  // Same guild, different channel → switch again (paused playback is cleared too).
  const moved = await h.engine.play(playParams({ query: 'd', guild_id: 'guild-2', channel_id: 'channel-3' }));
  assert.equal(moved.action, 'playing');
  assert.equal(moved.switched, true);
  assert.equal(moved.message, '已離開原本的語音頻道並切換至新頻道（原播放與待播佇列已清空），開始播放「D」。');
  assert.equal(moved.state.guild_id, 'guild-2');
  assert.equal(moved.state.channel_id, 'channel-3');
  assert.equal(moved.state.current!.title, 'D');
  assert.deepEqual(moved.state.queue, []);
  assert.equal(handleC.stopped, 1);
  assert.equal(childC.killed, true);
  assert.equal(h.backend.leaves, 2);
  assert.equal(h.backend.joins.length, 3);
  assert.equal(h.backend.joins[2]!.channelId, 'channel-3');
  h.backend.triggerPlaying();

  // Same channel again → normal queueing.
  const queuedE = await h.engine.play(playParams({ query: 'e', guild_id: 'guild-2', channel_id: 'channel-3' }));
  assert.equal(queuedE.action, 'queued');
  assert.equal(queuedE.switched, false);
  assert.equal(queuedE.queue_index, 0);
  assert.equal(queuedE.message, '已將「E」加入待播佇列（第 1 首）。');
  assert.equal(queuedE.state.guild_id, 'guild-2');
  assert.equal(queuedE.state.channel_id, 'channel-3');
  assert.equal(h.backend.joins.length, 3);

  // After stop there is no active voice session → playing is not a "switch".
  h.engine.stop();
  assert.equal(h.backend.leaves, 3);
  const fresh = await h.engine.play(playParams({ query: 'f', guild_id: GUILD, channel_id: CHANNEL }));
  assert.equal(fresh.action, 'playing');
  assert.equal(fresh.switched, false);
  assert.equal(fresh.message, '開始播放「F」。');
  assert.equal(fresh.state.guild_id, GUILD);
  assert.equal(fresh.state.channel_id, CHANNEL);
  assert.equal(h.backend.joins.length, 4);
  assert.equal(h.backend.leaves, 3);

  // B (queued on the old channel) was never started.
  assert.equal(h.backend.plays.length, 4);
  assert.ok(stateEvents(h).some((state) => state.status === 'connecting_voice' && state.guild_id === 'guild-2'));
});

test('concurrent play requests are serialized in arrival order', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['Song 1', 'Song 2', 'Song 3']);

  const p1 = h.engine.play(playParams({ query: 'one', requested_by: 'u1', requester_name: '  Alice\u0000 ' }));
  const p2 = h.engine.play(playParams({ query: 'two', requested_by: 'u1' }));
  const p3 = h.engine.play(playParams({ query: 'three', requested_by: 'u2', trust_scope: 'friend' }));
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

  assert.equal(r1.action, 'playing');
  assert.equal(r1.state.current!.requester_name, 'Alice');
  assert.equal(r2.action, 'queued');
  assert.equal(r2.queue_index, 0);
  assert.equal(r3.action, 'queued');
  assert.equal(r3.queue_index, 1);
  assert.deepEqual(
    h.processes.ytDlpCalls().map((call) => call.args.at(-1)),
    ['ytsearch1:one', 'ytsearch1:two', 'ytsearch1:three'],
  );
  assert.equal(h.backend.joins.length, 1);
  assert.equal(h.backend.plays.length, 1);
  assert.equal(h.processes.ffmpegCalls().length, 1);
  assert.deepEqual(h.engine.getState().queue.map((item) => [item.index, item.title]), [
    [0, 'Song 2'],
    [1, 'Song 3'],
  ]);
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
});

test('a failed yt-dlp lookup while playing leaves the current track untouched; while idle it restores idle', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  let lookups = 0;
  h.processes.behavior = (record) => {
    if (!/yt-dlp/i.test(record.exe)) return;
    lookups++;
    if (lookups === 1) {
      completeYtDlp(record, trackPayload({ title: 'A' }));
      return;
    }
    record.child.stderr?.write('ERROR: Video unavailable\n');
    queueMicrotask(() => record.child.close(1));
  };
  const first = await h.engine.play(playParams({ query: 'a' }));
  assert.equal(first.action, 'playing');
  h.backend.triggerPlaying();
  const childA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;

  const lookupErr = await rejectCode(h.engine.play(playParams({ query: 'bad' })), 'RESOLVE_FAILED');
  assert.match(lookupErr.message, /Video unavailable/);
  assert.ok(!lookupErr.message.includes('https://'));
  let state = h.engine.getState();
  assert.equal(state.status, 'playing');
  assert.equal(state.current!.title, 'A');
  assert.deepEqual(state.queue, []);
  assert.equal(state.error, null);
  assert.equal(handleA.stopped, 0);
  assert.equal(childA.killed, false);
  assert.equal(h.backend.plays.length, 1);
  assert.equal(h.processes.ffmpegCalls().length, 1);

  // Failed lookup when nothing is playing: resolving → idle, no connection, clear error message.
  const idle = createHarness();
  configureHarness(idle);
  addHumans(idle);
  idle.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) {
      record.child.stderr?.write('ERROR: Sorry, this video is not available.\n');
      queueMicrotask(() => record.child.close(1));
    }
  };
  const err = await rejectCode(idle.engine.play(playParams({ query: 'bad' })), 'RESOLVE_FAILED');
  assert.match(err.message, /無法解析這首歌/);
  state = idle.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.error, null);
  assert.equal(state.current, null);
  assert.equal(state.guild_id, null);
  assert.equal(idle.backend.joins.length, 0);
  assert.equal(idle.processes.ffmpegCalls().length, 0);
  assert.deepEqual(stateEvents(idle).map((event) => event.status), ['idle', 'resolving', 'idle']);
});

test('shutdown tears down playback, children, timers and voice without throwing', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A', 'B']);
  await startAndPlay(h, { query: 'a' });
  await h.engine.play(playParams({ query: 'b' }));
  const childA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;

  h.engine.shutdown();
  const state = h.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(handleA.stopped, 1);
  assert.equal(childA.killed, true);
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.timers.pendingCount, 0);
  assert.equal(stateEvents(h).at(-1)!.status, 'idle');

  // Idempotent.
  h.engine.shutdown();
  assert.equal(h.engine.getState().status, 'idle');
});

test('non-owner cannot preempt active playback in another guild, while owner can', async () => {
  const h = createHarness();
  configureHarness(h, { allow_friends: true, allow_public: true });
  addHumans(h, [
    { guild_id: GUILD, user_id: 'owner-1', channel_id: CHANNEL },
    { guild_id: 'guild-2', user_id: 'friend-1', channel_id: 'channel-2' },
    { guild_id: 'guild-2', user_id: 'public-1', channel_id: 'channel-2' },
  ]);
  autoTitles(h, ['Owner Song', 'Owner Queued', 'Owner Preempted']);

  await startAndPlay(h, { query: 'a', requested_by: 'owner-1', trust_scope: 'owner' });
  await h.engine.play(playParams({ query: 'b', requested_by: 'owner-1', trust_scope: 'owner' }));
  const ytCallsBefore = h.processes.ytDlpCalls().length;

  // Friend in guild-2 is rejected before spawning yt-dlp; guild-1 playback & queue stay untouched.
  const friendErr = await rejectCode(
    h.engine.play(playParams({ query: 'friend song', guild_id: 'guild-2', channel_id: 'channel-2', requested_by: 'friend-1', trust_scope: 'friend' })),
    'BUSY_OTHER_GUILD',
  );
  assert.match(friendErr.message, /目前正在其他伺服器播放中/);
  // Public in guild-2 is also rejected.
  const publicErr = await rejectCode(
    h.engine.play(playParams({ query: 'public song', guild_id: 'guild-2', channel_id: 'channel-2', requested_by: 'public-1', trust_scope: 'public' })),
    'BUSY_OTHER_GUILD',
  );
  assert.match(publicErr.message, /目前正在其他伺服器播放中/);
  assert.equal(h.processes.ytDlpCalls().length, ytCallsBefore);
  assert.equal(h.engine.getState().guild_id, GUILD);
  assert.equal(h.engine.getState().current!.title, 'Owner Song');
  assert.equal(h.engine.getState().queue.length, 1);

  // Owner CAN preempt into guild-2.
  const preempted = await h.engine.play(
    playParams({ query: 'owner switch', guild_id: 'guild-2', channel_id: 'channel-2', requested_by: 'owner-1', trust_scope: 'owner' }),
  );
  assert.equal(preempted.switched, true);
  assert.equal(preempted.state.guild_id, 'guild-2');
  assert.equal(preempted.state.current!.title, 'Owner Preempted');
  assert.deepEqual(preempted.state.queue, []);
});
