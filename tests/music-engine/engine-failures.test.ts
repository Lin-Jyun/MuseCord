import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';
import {
  addHumans,
  autoTitles,
  BOT_USER,
  CHANNEL,
  completeYtDlp,
  configureHarness,
  createHarness,
  flush,
  GUILD,
  playParams,
  rejectCode,
  stateEvents,
  trackPayload,
} from './helpers.ts';
import type { Harness } from './helpers.ts';

function taskkillFor(h: Harness, pid: number | undefined): boolean {
  return h.processes.taskkillCalls().some((call) => call.args.includes(String(pid)));
}

async function startAndPlay(h: Harness, overrides: Record<string, unknown> = {}) {
  const result = await h.engine.play(playParams(overrides));
  if (result.action === 'playing') h.backend.triggerPlaying();
  return result;
}

test('voice join failure produces a friendly Chinese error state, then recovers on the next play', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A', 'Recovered']);

  h.backend.deferJoin = true;
  const pending = h.engine.play(playParams({ query: 'a' }));
  await flush();
  assert.equal(h.backend.joins.length, 1);
  assert.notEqual(h.backend.pendingJoin, null);
  let state = h.engine.getState();
  assert.equal(state.status, 'connecting_voice');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.guild_id, GUILD);
  assert.equal(state.channel_id, CHANNEL);

  const friendly = '無法連線語音頻道，請確認 Bot 具備「連線」與「說話」權限，且語音頻道存在。';
  h.backend.rejectJoin(new EngineError('VOICE_ERROR', friendly));
  const err = await rejectCode(pending, 'VOICE_ERROR');
  assert.equal(err.message, friendly);

  state = h.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.music_status, 'error');
  assert.equal(state.error, friendly);
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(h.processes.ffmpegCalls().length, 0);
  assert.equal(h.backend.plays.length, 0);
  assert.equal(h.timers.pendingCount, 0);
  assert.equal(h.backend.leaves, 1); // cleanup after the failed join
  assert.equal(stateEvents(h).at(-1)!.status, 'error');

  // The next play attempt clears the error and connects normally.
  h.backend.deferJoin = false;
  const ok = await h.engine.play(playParams({ query: 'retry' }));
  assert.equal(ok.action, 'playing');
  assert.equal(ok.title, 'Recovered');
  state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.error, null);
  assert.equal(state.guild_id, GUILD);
  assert.equal(h.backend.joins.length, 2);
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().music_status, 'playing');
  assert.equal(h.backend.leaves, 1);
});

test('non-EngineError join rejection still becomes a friendly VOICE_ERROR without leaking internals', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A']);
  h.backend.joinHandler = async () => {
    throw new Error('internal-endpoint-1234 exploded');
  };
  const err = await rejectCode(h.engine.play(playParams()), 'VOICE_ERROR');
  assert.match(err.message, /無法連線語音頻道/);
  assert.ok(!err.message.includes('internal-endpoint-1234'));
  const state = h.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error, err.message);
  assert.equal(state.current, null);
});

test('stop during resolving aborts yt-dlp, kills its process tree and cancels queued plays', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  // yt-dlp hangs; no process is completed by the test.
  h.processes.behavior = () => {};

  const p1 = h.engine.play(playParams({ query: 'one' }));
  const p2 = h.engine.play(playParams({ query: 'two' }));
  await flush();
  assert.equal(h.processes.ytDlpCalls().length, 1);
  assert.equal(h.engine.getState().status, 'resolving');
  const ytChild = h.processes.ytDlpCalls()[0]!.child;

  const stopped = h.engine.stop();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.message, '已停止播放並清空佇列。');
  assert.equal(stopped.state.status, 'idle');
  assert.equal(ytChild.killed, true);
  assert.equal(h.processes.taskkillCalls().length, 1);
  assert.deepEqual(h.processes.taskkillCalls()[0]!.args, ['/PID', String(ytChild.pid), '/T', '/F']);
  assert.equal(h.processes.taskkillCalls()[0]!.options.shell, false);
  assert.equal(h.processes.ffmpegCalls().length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.backend.plays.length, 0);

  await rejectCode(p1, 'CANCELLED');
  await rejectCode(p2, 'CANCELLED');
  assert.equal(h.processes.ffmpegCalls().length, 0);
  assert.equal(h.backend.joins.length, 0);
  assert.equal(h.engine.getState().status, 'idle');
  assert.equal(h.engine.getState().current, null);
  assert.equal(h.timers.pendingCount, 0);
  assert.equal(stateEvents(h).at(-1)!.status, 'idle');
});

test('stop while connecting to voice cancels the join without producing an error state', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A', 'B']);
  h.backend.deferJoin = true;

  const pending = h.engine.play(playParams({ query: 'a' }));
  await flush();
  assert.notEqual(h.backend.pendingJoin, null);
  let state = h.engine.getState();
  assert.equal(state.status, 'connecting_voice');
  assert.equal(state.guild_id, GUILD);
  assert.equal(state.channel_id, CHANNEL);

  const stopped = h.engine.stop();
  assert.equal(stopped.message, '已停止播放、清空佇列並離開語音頻道。');
  const err = await rejectCode(pending, 'CANCELLED');
  assert.match(err.message, /已取消/);

  state = h.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.error, null);
  assert.equal(state.current, null);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(h.processes.ffmpegCalls().length, 0);
  assert.equal(h.backend.plays.length, 0);
  assert.equal(h.backend.joins.length, 1);
  assert.equal(h.backend.leaves, 2); // one from stop(), one from the join cleanup path
  assert.equal(stateEvents(h).at(-1)!.status, 'idle');

  // The engine is reusable afterwards.
  h.backend.deferJoin = false;
  autoTitles(h, ['B']);
  const ok = await h.engine.play(playParams({ query: 'b' }));
  assert.equal(ok.action, 'playing');
  assert.equal(ok.title, 'B');
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.backend.joins.length, 2);
});

test('ffmpeg failing before playback reports an error, keeps the queue for skip, and recovery works', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  let lookups = 0;
  h.processes.behavior = (record) => {
    if (!/yt-dlp/i.test(record.exe)) return;
    lookups++;
    const title = lookups === 1 ? 'A' : lookups === 2 ? 'B' : 'C';
    completeYtDlp(record, trackPayload({ title, duration: 200 }));
  };

  const first = await h.engine.play(playParams({ query: 'a' }));
  assert.equal(first.action, 'playing');
  await h.engine.play(playParams({ query: 'b' })); // queued while A is buffering
  assert.equal(h.engine.getState().status, 'buffering');
  assert.deepEqual(h.engine.getState().queue.map((item) => item.title), ['B']);

  const ffA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;
  ffA.stderr?.write('ERROR: https://secret.example/audio?sig=SECRET: Server returned 403\n');
  await flush();
  ffA.close(1);

  let state = h.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.music_status, 'error');
  assert.equal(state.current, null);
  assert.match(state.error!, /無法播放這首歌曲/);
  assert.match(state.error!, /Server returned 403/);
  assert.ok(!state.error!.includes('secret.example'));
  assert.ok(!state.error!.includes('SECRET'));
  assert.equal(handleA.stopped, 1);
  assert.equal(h.backend.plays.length, 1); // an error does not auto-advance the queue
  assert.deepEqual(state.queue.map((item) => item.title), ['B']);
  assert.equal(state.idle_remaining_seconds, 300);
  assert.equal(h.backend.leaves, 0);

  // Skipping from the error state starts the pending track.
  const skipped = h.engine.skip();
  assert.equal(skipped.message, '已開始播放「B」。');
  state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.current!.title, 'B');
  assert.equal(state.error, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(h.backend.plays.length, 2);
  assert.equal(h.processes.ffmpegCalls().length, 2);
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');

  // A player-level error mid-track goes to the error state, kills ffmpeg and keeps voice connected.
  const ffB = h.processes.ffmpegCalls()[1]!.child;
  const handleB = h.backend.plays[1]!.handle;
  h.backend.triggerError('播放音訊時發生錯誤，請嘗試下一首。');
  state = h.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error, '播放音訊時發生錯誤，請嘗試下一首。');
  assert.equal(state.current, null);
  assert.equal(handleB.stopped, 1);
  assert.equal(ffB.killed, true);
  assert.ok(taskkillFor(h, ffB.pid));
  assert.equal(state.idle_remaining_seconds, 300);
  assert.equal(h.backend.leaves, 0);

  // Playing again in the same channel reuses the existing voice connection.
  const next = await h.engine.play(playParams({ query: 'c' }));
  assert.equal(next.action, 'playing');
  assert.equal(next.title, 'C');
  state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.current!.title, 'C');
  assert.equal(state.error, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(h.backend.joins.length, 1);
  assert.equal(h.backend.plays.length, 3);
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().music_status, 'playing');
});

test('ffmpeg 403 right after the player reports Playing (silence padding) is an error, not a silent "ended"', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'A', duration: 234 }));
  };
  await h.engine.play(playParams({ query: 'a' }));
  const ffA = h.processes.ffmpegCalls()[0]!.child;

  // Real-world order: silence padding flips the player to Playing, then ffmpeg exits with 403.
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  ffA.stderr?.write('Error opening input files: Server returned 403 Forbidden (access denied)\n');
  await flush();
  ffA.close(3436169992);
  h.backend.triggerEnded(); // the player then drains to Idle

  const state = h.engine.getState();
  assert.equal(state.status, 'error', 'a track that never produced audio must not look "played to the end"');
  assert.match(state.error!, /403/);
  assert.equal(state.current, null);
});

test('ffmpeg only starts once the stream probe reports the URL ready; skipping while waiting never spawns it', async () => {
  const probes: Array<{ url: string; signal: AbortSignal; resolve: (ok: boolean) => void }> = [];
  const h = createHarness({
    streamProbe: (url: string, signal: AbortSignal) => new Promise<boolean>((resolve) => probes.push({ url, signal, resolve })),
  });
  configureHarness(h);
  addHumans(h);
  let n = 0;
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: ++n === 1 ? 'A' : 'B', duration: 200 }));
  };
  await h.engine.play(playParams({ query: 'a' }));
  assert.equal(h.engine.getState().status, 'buffering');
  assert.equal(probes.length, 1);
  assert.equal(h.processes.ffmpegCalls().length, 0, 'no ffmpeg while YouTube still answers 403');
  probes[0]!.resolve(true);
  await flush();
  assert.equal(h.processes.ffmpegCalls().length, 1);
  assert.equal(h.backend.plays.length, 1);

  // Second track: skip while its probe is pending → probe aborted, its ffmpeg never starts.
  await h.engine.play(playParams({ query: 'b' }));
  h.backend.triggerPlaying();
  h.backend.triggerEnded(); // A finishes → B starts → B probe pending
  assert.equal(probes.length, 2);
  h.engine.stop();
  assert.equal(probes[1]!.signal.aborted, true);
  probes[1]!.resolve(true);
  await flush();
  assert.equal(h.processes.ffmpegCalls().length, 1, 'stopped track never spawns ffmpeg');
});

test('ffmpeg spawn failure throws PLAYBACK_ERROR from play and recovers on the next attempt', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) {
      completeYtDlp(record, trackPayload({ title: 'A' }));
    } else if (/ffmpeg/i.test(record.exe)) {
      throw new Error('spawn EPERM');
    }
  };
  const err = await rejectCode(h.engine.play(playParams({ query: 'a' })), 'PLAYBACK_ERROR');
  assert.match(err.message, /無法啟動 ffmpeg 播放音樂/);
  let state = h.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.music_status, 'error');
  assert.equal(state.error, err.message);
  assert.equal(state.current, null);
  assert.equal(state.guild_id, GUILD);
  assert.equal(state.channel_id, CHANNEL);
  assert.equal(h.backend.joins.length, 1);
  assert.equal(h.backend.plays.length, 0);
  assert.equal(h.processes.ffmpegCalls().length, 1);

  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) completeYtDlp(record, trackPayload({ title: 'Recovered' }));
  };
  const ok = await h.engine.play(playParams({ query: 'retry' }));
  assert.equal(ok.action, 'playing');
  assert.equal(ok.title, 'Recovered');
  state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.error, null);
  assert.equal(state.current!.title, 'Recovered');
  assert.equal(h.backend.joins.length, 1);
  assert.equal(h.backend.plays.length, 1);
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
});

test('ffmpeg async error event fails the track, kills the child and reports a friendly error', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A']);
  await h.engine.play(playParams({ query: 'a' }));
  const ffA = h.processes.ffmpegCalls()[0]!.child;
  const handleA = h.backend.plays[0]!.handle;
  ffA.emitError(new Error('spawn ENOENT'));
  const state = h.engine.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.error, '無法啟動 ffmpeg 播放音樂，請確認音樂元件已正確安裝。');
  assert.equal(state.current, null);
  assert.equal(handleA.stopped, 1);
  assert.equal(ffA.killed, true);
  assert.ok(taskkillFor(h, ffA.pid));
  assert.equal(state.idle_remaining_seconds, 300);
});

test('an empty channel arms the idle timer on join and leaves after idle_disconnect_seconds, killing ffmpeg', async () => {
  const h = createHarness();
  configureHarness(h, { idle_disconnect_seconds: 120 });
  autoTitles(h, ['A']);
  // Snapshot only contains the bot itself and a member of a different channel.
  h.engine.handleVoiceSnapshot([
    { guild_id: GUILD, user_id: BOT_USER, channel_id: CHANNEL, session_id: 'sess-bot' },
    { guild_id: GUILD, user_id: 'human-other', channel_id: 'other-channel' },
  ]);

  const play = await h.engine.play(playParams({ query: 'a' }));
  assert.equal(play.state.status, 'buffering');
  assert.equal(play.state.idle_remaining_seconds, 120);
  assert.equal(h.timers.pendingCount, 1);

  h.backend.triggerPlaying();
  const handle = h.backend.plays[0]!.handle;
  const child = h.processes.ffmpegCalls()[0]!.child;
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().idle_remaining_seconds, 120);

  h.timers.advance(119_000);
  assert.equal(h.backend.leaves, 0);
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().idle_remaining_seconds, 1);

  h.timers.advance(1000);
  assert.equal(h.backend.leaves, 1);
  assert.equal(handle.stopped, 1);
  assert.equal(child.killed, true);
  assert.ok(taskkillFor(h, child.pid));
  const state = h.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.music_status, 'idle');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(h.timers.pendingCount, 0);
  assert.equal(h.backend.plays.length, 1);
  assert.equal(stateEvents(h).at(-1)!.status, 'idle');
});

test('auto-advance keeps an armed empty-room timer and lets it expire mid-playback', async () => {
  const h = createHarness();
  configureHarness(h, { idle_disconnect_seconds: 300 });
  addHumans(h);
  autoTitles(h, ['A', 'B', 'C']);

  await startAndPlay(h, { query: 'a' });
  await h.engine.play(playParams({ query: 'b' }));
  await h.engine.play(playParams({ query: 'c' }));
  assert.equal(h.engine.getState().idle_remaining_seconds, null);
  assert.equal(h.timers.pendingCount, 0);

  // The only human leaves → empty-room timer starts while A is still playing.
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: 'human-1', channel_id: null, session_id: 'sess-1' });
  let state = h.engine.getState();
  assert.equal(state.status, 'playing');
  assert.equal(state.idle_remaining_seconds, 300);
  assert.equal(h.timers.pendingCount, 1);
  h.timers.advance(200_000);
  assert.equal(h.engine.getState().idle_remaining_seconds, 100);

  const handleA = h.backend.plays[0]!.handle;
  // A ends → B starts automatically, but the armed timer keeps its remaining 100 s.
  h.backend.triggerEnded();
  assert.equal(handleA.stopped, 1);
  state = h.engine.getState();
  assert.equal(state.status, 'buffering');
  assert.equal(state.current!.title, 'B');
  assert.equal(state.idle_remaining_seconds, 100);
  assert.equal(h.timers.pendingCount, 1);
  const childB = h.processes.ffmpegCalls()[1]!.child;
  const handleForB = h.backend.plays[1]!.handle;

  // onPlaying of an auto-advanced track must not cancel the empty-room timer.
  h.backend.triggerPlaying();
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().idle_remaining_seconds, 100);
  assert.equal(h.timers.pendingCount, 1);

  h.timers.advance(99_000);
  assert.equal(h.backend.leaves, 0);
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(h.engine.getState().idle_remaining_seconds, 1);

  // Timer expiry mid-playback stops the music, clears pending C and leaves voice.
  h.timers.advance(1000);
  assert.equal(h.backend.leaves, 1);
  assert.equal(handleForB.stopped, 1);
  assert.equal(childB.killed, true);
  assert.ok(taskkillFor(h, childB.pid));
  state = h.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.current, null);
  assert.deepEqual(state.queue, []);
  assert.equal(state.guild_id, null);
  assert.equal(state.channel_id, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(h.backend.plays.length, 2); // C never started
  assert.equal(h.processes.ffmpegCalls().length, 2);
  assert.equal(h.timers.pendingCount, 0);
  assert.equal(h.backend.plays[0]!.handle.stopped, 1);
});

test('a new play cancels an ended timer and re-arms a fresh empty-room timer when nobody is present', async () => {
  // Part 1: a tracked human is present → the ended timer is simply cancelled.
  const present = createHarness();
  configureHarness(present, { idle_disconnect_seconds: 300 });
  addHumans(present);
  autoTitles(present, ['A', 'B']);
  await startAndPlay(present, { query: 'a' });
  present.backend.triggerEnded();
  assert.equal(present.engine.getState().status, 'ended');
  assert.equal(present.engine.getState().idle_remaining_seconds, 300);
  present.timers.advance(200_000);
  assert.equal(present.engine.getState().idle_remaining_seconds, 100);

  const resumed = await present.engine.play(playParams({ query: 'b' }));
  assert.equal(resumed.action, 'playing');
  assert.equal(resumed.state.status, 'buffering');
  assert.equal(resumed.state.current!.title, 'B');
  assert.equal(resumed.state.idle_remaining_seconds, null);
  assert.equal(present.timers.pendingCount, 0);
  present.backend.triggerPlaying();
  present.timers.advance(1_000_000);
  assert.equal(present.backend.leaves, 0);
  assert.equal(present.engine.getState().status, 'playing');

  // Part 2: nobody is tracked in the channel → the old timer is replaced by a fresh 300 s one.
  const empty = createHarness();
  configureHarness(empty, { idle_disconnect_seconds: 300 });
  autoTitles(empty, ['A', 'B']);
  await startAndPlay(empty, { query: 'a' }); // arms empty-room timer at join
  assert.equal(empty.engine.getState().idle_remaining_seconds, 300);
  empty.backend.triggerEnded();
  assert.equal(empty.engine.getState().status, 'ended');
  assert.equal(empty.engine.getState().idle_remaining_seconds, 300);
  empty.timers.advance(200_000);
  assert.equal(empty.engine.getState().idle_remaining_seconds, 100);

  const second = await empty.engine.play(playParams({ query: 'b' }));
  assert.equal(second.action, 'playing');
  assert.equal(second.state.status, 'buffering');
  assert.equal(second.state.current!.title, 'B');
  assert.equal(second.state.idle_remaining_seconds, 300);
  assert.equal(empty.timers.pendingCount, 1);
  empty.backend.triggerPlaying();
  assert.equal(empty.engine.getState().idle_remaining_seconds, 300);

  empty.timers.advance(299_000);
  assert.equal(empty.backend.leaves, 0);
  assert.equal(empty.engine.getState().status, 'playing');
  assert.equal(empty.engine.getState().idle_remaining_seconds, 1);

  const childB = empty.processes.ffmpegCalls()[1]!.child;
  const handleB = empty.backend.plays[1]!.handle;
  empty.timers.advance(1000);
  assert.equal(empty.backend.leaves, 1);
  assert.equal(handleB.stopped, 1);
  assert.equal(childB.killed, true);
  assert.ok(taskkillFor(empty, childB.pid));
  const state = empty.engine.getState();
  assert.equal(state.status, 'idle');
  assert.equal(state.current, null);
  assert.equal(state.idle_remaining_seconds, null);
  assert.equal(empty.timers.pendingCount, 0);
});

test('voice.snapshot / voice.state occupancy drives idle arming and cancelling without leaking voice tokens', async () => {
  const h = createHarness();
  configureHarness(h, { idle_disconnect_seconds: 300 });
  autoTitles(h, ['A']);

  h.engine.handleVoiceSnapshot([
    { guild_id: GUILD, user_id: BOT_USER, channel_id: CHANNEL, session_id: 'sess-bot' },
    { guild_id: GUILD, user_id: 'human-1', channel_id: CHANNEL, session_id: 'sess-1' },
    { guild_id: GUILD, user_id: 'human-2', channel_id: 'other-channel', session_id: 'sess-2' },
  ]);
  assert.equal(h.backend.feedVoiceStates.length, 3);

  await startAndPlay(h, { query: 'a' });
  let state = h.engine.getState();
  assert.equal(state.status, 'playing');
  assert.equal(state.idle_remaining_seconds, null); // human-1 is in the channel
  assert.equal(h.timers.pendingCount, 0);

  // human-1 leaves → zero other members → timer armed; playback continues.
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: 'human-1', channel_id: null, session_id: 'sess-1' });
  state = h.engine.getState();
  assert.equal(state.status, 'playing');
  assert.equal(state.music_status, 'playing');
  assert.equal(state.idle_remaining_seconds, 300);
  assert.equal(h.timers.pendingCount, 1);
  assert.equal(h.backend.feedVoiceStates.length, 4);
  assert.equal(h.backend.leaves, 0);
  h.timers.advance(100_000);
  assert.equal(h.engine.getState().idle_remaining_seconds, 200);
  const handleA = h.backend.plays[0]!.handle;

  // The bot's own state update is forwarded but is not counted as another member.
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: BOT_USER, channel_id: null, session_id: 'sess-bot' });
  assert.equal(h.engine.getState().idle_remaining_seconds, 200);
  assert.equal(h.backend.feedVoiceStates.length, 5);

  // A human joining cancels the timer.
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: 'human-1', channel_id: CHANNEL, session_id: 'sess-1' });
  assert.equal(h.engine.getState().idle_remaining_seconds, null);
  assert.equal(h.timers.pendingCount, 0);
  h.timers.advance(1_000_000);
  assert.equal(h.backend.leaves, 0);
  assert.equal(h.engine.getState().status, 'playing');
  assert.equal(handleA.stopped, 0);

  // Moving to another channel counts as leaving; members elsewhere never count.
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: 'human-1', channel_id: 'other-channel', session_id: 'sess-1' });
  assert.equal(h.engine.getState().idle_remaining_seconds, 300);
  // Another member moves into the channel → cancels.
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: 'human-2', channel_id: CHANNEL, session_id: 'sess-2' });
  assert.equal(h.engine.getState().idle_remaining_seconds, null);

  // An authoritative empty snapshot replaces occupancy and arms the timer again.
  h.engine.handleVoiceSnapshot([]);
  assert.equal(h.engine.getState().idle_remaining_seconds, 300);

  // Voice server updates are forwarded verbatim to the backend and never logged or exposed.
  const server = { guild_id: GUILD, token: 'VOICE.SECRET.TOKEN', endpoint: 'c-ams.discord.media:443' };
  h.engine.handleVoiceServer(server);
  assert.equal(h.backend.feedVoiceServers.length, 1);
  assert.deepEqual(h.backend.feedVoiceServers[0], server);
  assert.ok(!JSON.stringify(h.engine.getState()).includes('VOICE.SECRET.TOKEN'));
  assert.ok(!JSON.stringify(h.events).includes('VOICE.SECRET.TOKEN'));
  assert.ok(h.logs.every((entry) => !entry.message.includes('VOICE.SECRET.TOKEN')));

  // Other-guild state events are tracked separately and do not affect this channel.
  h.engine.handleVoiceState({ guild_id: 'other-guild', user_id: 'someone', channel_id: CHANNEL });
  assert.equal(h.engine.getState().idle_remaining_seconds, 300);

  h.engine.stop();
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.engine.getState().status, 'idle');
});

test('empty-room check ignores other bot accounts (only counts non-bot members)', async () => {
  const h = createHarness();
  configureHarness(h, { idle_disconnect_seconds: 120 });
  autoTitles(h, ['A']);

  // Only our bot + two other bots (one via `bot: true`, one via `member.user.bot: true`) are present.
  h.engine.handleVoiceSnapshot([
    { guild_id: GUILD, user_id: BOT_USER, channel_id: CHANNEL, bot: true },
    { guild_id: GUILD, user_id: 'other-bot-1', channel_id: CHANNEL, bot: true },
    { guild_id: GUILD, user_id: 'other-bot-2', channel_id: CHANNEL, member: { user: { id: 'other-bot-2', bot: true } } },
  ]);

  const play = await h.engine.play(playParams({ query: 'a' }));
  assert.equal(play.state.idle_remaining_seconds, 120, 'other bots must not cancel empty-room idle timer');
  h.backend.triggerPlaying();

  // Another bot joining via VOICE_STATE_UPDATE must also NOT cancel the timer.
  h.engine.handleVoiceState({
    guild_id: GUILD,
    user_id: 'other-bot-3',
    channel_id: CHANNEL,
    member: { user: { id: 'other-bot-3', bot: true } },
  });
  assert.equal(h.engine.getState().idle_remaining_seconds, 120);

  // Timer expires and disconnects cleanly even while other bots remain.
  h.timers.advance(120_000);
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.engine.getState().status, 'idle');
});

test('human voice update during ended state does not cancel the ended idle timer', async () => {
  const h = createHarness();
  configureHarness(h, { idle_disconnect_seconds: 300 });
  addHumans(h);
  autoTitles(h, ['A']);

  await startAndPlay(h, { query: 'a' });
  h.backend.triggerEnded();
  assert.equal(h.engine.getState().status, 'ended');
  assert.equal(h.engine.getState().idle_remaining_seconds, 300);

  h.timers.advance(100_000);
  assert.equal(h.engine.getState().idle_remaining_seconds, 200);

  // Human mutes/unmutes (VOICE_STATE_UPDATE in same channel) while ended: timer MUST remain armed!
  h.engine.handleVoiceState({ guild_id: GUILD, user_id: 'human-1', channel_id: CHANNEL, self_mute: true });
  assert.equal(h.engine.getState().idle_remaining_seconds, 200);

  h.timers.advance(200_000);
  assert.equal(h.backend.leaves, 1);
  assert.equal(h.engine.getState().status, 'idle');
});

test('gateway.session_reset triggers backend.onSessionReset only when voice is active', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A']);

  // Idle: no-op.
  h.engine.handleSessionReset();
  assert.equal(h.backend.sessionResets, 0);

  // Connected & playing: triggers rejoin/op4 via backend.
  await startAndPlay(h, { query: 'a' });
  h.engine.handleSessionReset();
  assert.equal(h.backend.sessionResets, 1);

  h.engine.stop();
  h.engine.handleSessionReset();
  assert.equal(h.backend.sessionResets, 1);
});

test('ProcessRunner.killTree on Windows waits for taskkill before fallback SIGKILL so grandchildren die too', async () => {
  const h = createHarness();
  h.processes.simulateTaskkill = false;
  configureHarness(h);
  addHumans(h);
  autoTitles(h, ['A']);
  await startAndPlay(h, { query: 'a' });
  const ff = h.processes.ffmpegCalls()[0]!.child;

  h.engine.stop();
  assert.equal(h.processes.taskkillCalls().length, 1);
  assert.deepEqual(h.processes.taskkillCalls()[0]!.args, ['/PID', String(ff.pid), '/T', '/F']);
  // Direct SIGKILL must NOT be called synchronously before taskkill finishes (prevents orphaning deno/children).
  assert.equal(ff.killed, false);

  // Once taskkill closes without child having exited, fallback SIGKILL runs.
  h.processes.taskkillCalls()[0]!.child.close(0);
  assert.equal(ff.killed, true);
});
