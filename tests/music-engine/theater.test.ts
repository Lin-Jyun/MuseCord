import test from 'node:test';
import assert from 'node:assert/strict';
import { addHumans, completeYtDlp, configureHarness, createHarness, flush, lastState, playParams, trackPayload } from './helpers.ts';

const VIDEO = 'https://rr1---sn-test.googlevideo.com/video-secret';
const formats = [{ ext: 'mp4', protocol: 'https', vcodec: 'avc1.4d401e', acodec: 'none', width: 854, height: 480, url: VIDEO, http_headers: { 'User-Agent': 'UA/1' } }];

test('theater.now follows the audio position; the video URL is only given out for the current track', async () => {
  const h = createHarness();
  configureHarness(h);
  addHumans(h, [{ user_id: 'human-1' }]);
  h.processes.behavior = (r) => {
    if (/yt-dlp/.test(r.exe)) completeYtDlp(r, trackPayload({ formats }));
  };
  assert.deepEqual(h.engine.theaterNow(), { track: null });
  await h.engine.play(playParams());
  await flush();

  const before = h.engine.theaterNow();
  assert.ok(before.track);
  assert.equal(before.paused, true, 'the picture waits until audio really starts');
  h.backend.triggerPlaying();
  Object.assign(h.backend.lastPlay!.handle, { positionMs: () => 12_340 });
  const now = h.engine.theaterNow();
  assert.ok(now.track);
  assert.match(now.track.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(now.track.formats, ['mp4']);
  assert.equal(now.position_ms, 12_340);
  assert.equal(now.paused, false);
  assert.deepEqual(h.engine.theaterSource({ track_id: now.track.id, format: 'mp4' }), { url: VIDEO, user_agent: 'UA/1' });
  assert.throws(() => h.engine.theaterSource({ track_id: 'f'.repeat(32), format: 'mp4' }));
  assert.throws(() => h.engine.theaterSource({ track_id: now.track!.id, format: 'webm' }), 'not offered');
  assert.throws(() => h.engine.theaterSource(null));

  h.engine.pause();
  const paused = h.engine.theaterNow();
  assert.ok(paused.track && paused.paused);
  assert.ok(!JSON.stringify([h.events, h.logs, lastState(h)]).includes('video-secret'), 'signed URL never reaches state, events or logs');
  h.engine.stop();
  assert.deepEqual(h.engine.theaterNow(), { track: null });
});
