import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';
import { buildYtDlpResolveArgs } from '../../sidecar/music-engine/src/commands.ts';
import { ProcessRunner } from '../../sidecar/music-engine/src/process.ts';
import { parseYtDlpOutput, pickVideoSources, TrackResolver } from '../../sidecar/music-engine/src/resolver.ts';
import { completeYtDlp, FakeProcesses, trackPayload, YTDLP } from './helpers.ts';

function setup(): { processes: FakeProcesses; resolver: TrackResolver } {
  const processes = new FakeProcesses();
  const runner = new ProcessRunner(processes.spawn, 'win32');
  return { processes, resolver: new TrackResolver(runner) };
}

const AUDIO_URL = 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&sig=abc';

test('parseYtDlpOutput extracts title, duration, thumbnail and audio URL', () => {
  const track = parseYtDlpOutput(
    JSON.stringify({
      title: '  Test Song  ',
      duration: 200.4,
      thumbnail: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
      url: AUDIO_URL,
    }),
  );
  assert.deepEqual(track, {
    title: 'Test Song',
    duration_seconds: 200,
    thumbnail_url: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    audio_url: AUDIO_URL,
    video: null,
  });
});

test('pickVideoSources takes the best H.264 and VP9 up to 480p and only from googlevideo', () => {
  const pickVideoSource = (formats: unknown) => pickVideoSources(formats)?.mp4 ?? null;
  const f = (over: Record<string, unknown>) => ({
    ext: 'mp4', protocol: 'https', vcodec: 'avc1.4d401e', acodec: 'none', width: 854, height: 480,
    url: 'https://rr1---sn-test.googlevideo.com/v480', http_headers: { 'User-Agent': 'UA/1' }, ...over,
  });
  const low = f({ width: 640, height: 360, url: 'https://rr1---sn-test.googlevideo.com/v360' });
  assert.deepEqual(pickVideoSource([low, f({}), f({ width: 1280, height: 720 })]), { url: 'https://rr1---sn-test.googlevideo.com/v480', user_agent: 'UA/1' });
  assert.equal(pickVideoSource([f({ acodec: 'mp4a', url: 'https://a.googlevideo.com/muxed' }), f({})])?.url, 'https://rr1---sn-test.googlevideo.com/v480', 'silent beats muxed');
  assert.ok(pickVideoSource([f({ width: 480, height: 854 })]), 'vertical videos count by their short edge');
  for (const bad of [
    { url: 'https://evil.example/v' }, { url: 'https://googlevideo.com.evil.example/v' }, { url: 'http://a.googlevideo.com/v' },
    { url: 'https://a.googlevideo.com:8443/v' }, { url: 'https://u:p@a.googlevideo.com/v' }, { protocol: 'm3u8_native' }, { vcodec: 'vp9' }, { ext: 'webm' },
  ]) assert.equal(pickVideoSource([f(bad)]), null, JSON.stringify(bad));
  const vp9 = f({ ext: 'webm', vcodec: 'vp9', url: 'https://a.googlevideo.com/vp9' });
  assert.deepEqual(pickVideoSources([vp9]), { mp4: null, webm: { url: 'https://a.googlevideo.com/vp9', user_agent: 'UA/1' } });
  assert.equal(pickVideoSources([{ ...vp9, vcodec: 'vp9.2' }]), null, 'no HDR');
  assert.equal(pickVideoSource(undefined), null);
  assert.equal(pickVideoSource([f({ http_headers: { 'User-Agent': 'a\r\nx: y' } })])?.user_agent, null);
});

test('parseYtDlpOutput unwraps single-entry ytsearch containers and rejects real playlists', () => {
  const container = { _type: 'playlist', title: 'search results', entries: [trackPayload({ title: 'From Entries' })] };
  const track = parseYtDlpOutput(`WARNING: something\n${JSON.stringify(container)}\n`, { isSearch: true });
  assert.equal(track.title, 'From Entries');
  assert.equal(track.audio_url, AUDIO_URL);

  // Direct URL returning a playlist container is rejected even with 1 entry.
  assert.throws(
    () => parseYtDlpOutput(JSON.stringify(container), { isSearch: false }),
    (err: unknown) => err instanceof EngineError && err.code === 'PLAYLIST_NOT_SUPPORTED',
  );
  // Multi-entry playlist is always rejected.
  assert.throws(
    () => parseYtDlpOutput(JSON.stringify({ _type: 'playlist', entries: [trackPayload({ title: 'A' }), trackPayload({ title: 'B' })] }), { isSearch: true }),
    (err: unknown) => err instanceof EngineError && err.code === 'PLAYLIST_NOT_SUPPORTED',
  );

  assert.throws(
    () => parseYtDlpOutput(JSON.stringify({ _type: 'playlist', entries: [] })),
    (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED',
  );
});

test('parseYtDlpOutput falls back to requested_downloads and thumbnail lists', () => {
  const track = parseYtDlpOutput(
    JSON.stringify({
      title: 'Fallback',
      duration: 95,
      requested_downloads: [{ url: AUDIO_URL }],
      thumbnail: 'http://insecure.example/thumb.jpg',
      thumbnails: [{ url: 'http://insecure.example/low.jpg' }, { url: 'https://i.ytimg.com/vi/a/max.jpg' }],
    }),
  );
  assert.equal(track.duration_seconds, 95);
  assert.equal(track.thumbnail_url, 'https://i.ytimg.com/vi/a/max.jpg');
  assert.equal(track.audio_url, AUDIO_URL);

  const minimal = parseYtDlpOutput(JSON.stringify({ duration: 10, url: 'http://media.example/audio.webm' }));
  assert.equal(minimal.title, '未知曲目');
  assert.equal(minimal.duration_seconds, 10);
  assert.equal(minimal.thumbnail_url, null);
  assert.equal(minimal.audio_url, 'http://media.example/audio.webm');
});

test('parseYtDlpOutput rejects invalid JSON, empty output and metadata without a stream URL', () => {
  for (const bad of ['', '   ', 'not json', '{"unterminated": true']) {
    assert.throws(() => parseYtDlpOutput(bad), (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED', bad);
  }
  for (const missing of [{ duration: 10 }, { duration: 10, url: 'file:///C:/x.mp3' }, { duration: 10, url: 'https://x/a b' }, { duration: 10, url: '-i' }, { duration: 10, url: 42 }]) {
    assert.throws(() => parseYtDlpOutput(JSON.stringify(missing)), (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED', JSON.stringify(missing));
  }
});

test('parseYtDlpOutput rejects live streams and null/non-positive durations', () => {
  assert.throws(
    () => parseYtDlpOutput(JSON.stringify({ title: 'Live', duration: 123, is_live: true, url: AUDIO_URL })),
    (err: unknown) => err instanceof EngineError && err.code === 'LIVE_NOT_SUPPORTED',
  );
  assert.throws(
    () => parseYtDlpOutput(JSON.stringify({ title: 'Live2', duration: 123, live_status: 'is_live', url: AUDIO_URL })),
    (err: unknown) => err instanceof EngineError && err.code === 'LIVE_NOT_SUPPORTED',
  );
  for (const badDur of [null, undefined, 0, -10, 'unknown']) {
    assert.throws(
      () => parseYtDlpOutput(JSON.stringify({ title: 'NoDur', duration: badDur, url: AUDIO_URL })),
      (err: unknown) => err instanceof EngineError && err.code === 'INVALID_DURATION',
      String(badDur),
    );
  }
});

test('resolver spawns yt-dlp with explicit args, shell:false and windowsHide:true', async () => {
  const { processes, resolver } = setup();
  processes.behavior = (record) => {
    completeYtDlp(record, trackPayload());
  };
  const args = buildYtDlpResolveArgs('ytsearch1:test song');
  const track = await resolver.resolve(YTDLP, args, { timeoutMs: 2000 });
  assert.equal(track.title, 'Test Song');
  assert.equal(track.audio_url, AUDIO_URL);
  const calls = processes.ytDlpCalls();
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.exe, YTDLP);
  assert.deepEqual(call.args, args);
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(resolver.hasActive, false);
});

test('resolver resolves playlist-wrapped ytsearch JSON end-to-end', async () => {
  const { processes, resolver } = setup();
  processes.behavior = (record) => {
    completeYtDlp(record, { _type: 'playlist', entries: [trackPayload({ title: 'Searched Song' })] });
  };
  const track = await resolver.resolve(YTDLP, buildYtDlpResolveArgs('ytsearch1:searched'), { timeoutMs: 2000 });
  assert.equal(track.title, 'Searched Song');
});

test('resolver maps non-zero exit to RESOLVE_FAILED with sanitized stderr', async () => {
  const { processes, resolver } = setup();
  processes.behavior = (record) => {
    record.child.stderr?.write('ERROR: unable to download https://secret.example/audio?sig=SECRET\nVideo unavailable\n');
    queueMicrotask(() => record.child.close(1));
  };
  await assert.rejects(
    () => resolver.resolve(YTDLP, buildYtDlpResolveArgs('ytsearch1:x'), { timeoutMs: 2000 }),
    (err: unknown) => {
      if (!(err instanceof EngineError)) return false;
      assert.equal(err.code, 'RESOLVE_FAILED');
      assert.match(err.message, /Video unavailable/);
      assert.ok(!err.message.includes('secret.example'));
      assert.ok(!err.message.includes('SECRET'));
      return true;
    },
  );
});

test('resolver rejects a clean exit with unparseable stdout', async () => {
  const { processes, resolver } = setup();
  processes.behavior = (record) => {
    completeYtDlp(record, 'not-json-at-all');
  };
  await assert.rejects(
    () => resolver.resolve(YTDLP, buildYtDlpResolveArgs('ytsearch1:x'), { timeoutMs: 2000 }),
    (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED',
  );
});

test('resolver maps spawn throw and async spawn error to a friendly DEPENDENCY-style failure', async () => {
  const processes = new FakeProcesses();
  const throwingRunner = new ProcessRunner(() => {
    throw new Error('spawn ENOENT');
  }, 'win32');
  const throwingResolver = new TrackResolver(throwingRunner);
  await assert.rejects(
    () => throwingResolver.resolve(YTDLP, [], { timeoutMs: 2000 }),
    (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED' && /無法啟動 yt-dlp/.test(err.message),
  );

  const asyncProcesses = new FakeProcesses();
  const asyncResolver = new TrackResolver(new ProcessRunner(asyncProcesses.spawn, 'win32'));
  asyncProcesses.behavior = (record) => {
    queueMicrotask(() => record.child.emitError(new Error('spawn ENOENT')));
  };
  await assert.rejects(
    () => asyncResolver.resolve(YTDLP, [], { timeoutMs: 2000 }),
    (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED' && /無法啟動 yt-dlp/.test(err.message),
  );
  void processes;
});

test('aborting a resolve kills the child tree and rejects CANCELLED', async () => {
  const { processes, resolver } = setup();
  const controller = new AbortController();
  const pending = resolver.resolve(YTDLP, buildYtDlpResolveArgs('ytsearch1:hang'), { signal: controller.signal, timeoutMs: 5000 });
  assert.equal(processes.ytDlpCalls().length, 1);
  const record = processes.ytDlpCalls()[0]!;
  assert.equal(resolver.hasActive, true);
  controller.abort();
  await assert.rejects(
    () => pending,
    (err: unknown) => err instanceof EngineError && err.code === 'CANCELLED',
  );
  assert.equal(record.child.killed, true);
  const taskkill = processes.taskkillCalls();
  assert.equal(taskkill.length, 1);
  assert.deepEqual(taskkill[0]!.args, ['/PID', String(record.child.pid), '/T', '/F']);
  assert.equal(taskkill[0]!.options.shell, false);
  assert.equal(taskkill[0]!.options.windowsHide, true);
  assert.equal(resolver.hasActive, false);
  // A second kill attempt must not spawn another taskkill.
  resolver.killActive();
  assert.equal(processes.taskkillCalls().length, 1);
});

test('already-aborted signal rejects without spawning', async () => {
  const { processes, resolver } = setup();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => resolver.resolve(YTDLP, [], { signal: controller.signal }),
    (err: unknown) => err instanceof EngineError && err.code === 'CANCELLED',
  );
  assert.equal(processes.calls.length, 0);
});

test('timeout kills the child tree and rejects with a timeout message', async () => {
  const { processes, resolver } = setup();
  const started = Date.now();
  await assert.rejects(
    () => resolver.resolve(YTDLP, buildYtDlpResolveArgs('ytsearch1:hang'), { timeoutMs: 25 }),
    (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED' && /逾時/.test(err.message),
  );
  assert.ok(Date.now() - started < 2000);
  const record = processes.ytDlpCalls()[0]!;
  assert.equal(record.child.killed, true);
  assert.equal(processes.taskkillCalls().length, 1);
});

test('killActive kills a hanging resolve without settling it until abort/close', async () => {
  const { processes, resolver } = setup();
  const controller = new AbortController();
  const pending = resolver.resolve(YTDLP, buildYtDlpResolveArgs('ytsearch1:hang'), { signal: controller.signal, timeoutMs: 5000 });
  const record = processes.ytDlpCalls()[0]!;
  resolver.killActive();
  assert.equal(record.child.killed, true);
  assert.equal(processes.taskkillCalls().length, 1);
  assert.equal(resolver.hasActive, false);
  controller.abort();
  await assert.rejects(() => pending, (err: unknown) => err instanceof EngineError && err.code === 'CANCELLED');
});

test('oversized stdout fails fast and kills the child', async () => {
  const { processes, resolver } = setup();
  processes.behavior = (record) => {
    queueMicrotask(() => record.child.stdout?.write('x'.repeat(16 * 1024 * 1024 + 10)));
  };
  await assert.rejects(
    () => resolver.resolve(YTDLP, [], { timeoutMs: 5000 }),
    (err: unknown) => err instanceof EngineError && err.code === 'RESOLVE_FAILED' && /過大/.test(err.message),
  );
  const record = processes.ytDlpCalls()[0]!;
  assert.equal(record.child.killed, true);
  assert.equal(processes.taskkillCalls().length, 1);
});
