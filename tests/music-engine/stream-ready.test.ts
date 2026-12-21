import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForStreamReady } from '../../sidecar/music-engine/src/stream-ready.ts';

const URL = 'https://rr1---sn-test.googlevideo.com/videoplayback?c=TVHTML5&sig=abc';

function fakeFetch(statuses: Array<number | Error>) {
  const calls: Array<{ url: string; range: string | null }> = [];
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, range: new Headers(init?.headers).get('range') });
    const next = statuses.shift() ?? 206;
    if (next instanceof Error) throw next;
    return new Response(next === 206 ? 'x' : null, { status: next });
  };
  return { impl: impl as unknown as typeof fetch, calls };
}

test('waitForStreamReady retries 403 (YouTube TV pre-roll ad window) until the URL answers 206', async () => {
  const f = fakeFetch([403, 403, 206]);
  const sleeps: number[] = [];
  const ok = await waitForStreamReady(URL, { fetchImpl: f.impl, sleep: async (ms) => void sleeps.push(ms), now: () => 0 });
  assert.equal(ok, true);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => c.url === URL && c.range === 'bytes=0-0'), 'tiny range request only');
  assert.deepEqual(sleeps, [1000, 1000]);
});

test('waitForStreamReady gives up at the deadline and lets ffmpeg report the error', async () => {
  let t = 0;
  const f = fakeFetch(Array(100).fill(403));
  const ok = await waitForStreamReady(URL, { fetchImpl: f.impl, sleep: async (ms) => void (t += ms), now: () => t, deadlineMs: 5000 });
  assert.equal(ok, false);
  assert.ok(f.calls.length >= 5 && f.calls.length <= 7);
});

test('waitForStreamReady does not wait on other statuses or network errors (ffmpeg decides)', async () => {
  for (const s of [200, 404, 500, new TypeError('fetch failed')]) {
    const f = fakeFetch([s]);
    assert.equal(await waitForStreamReady(URL, { fetchImpl: f.impl, sleep: async () => {}, now: () => 0 }), true, String(s));
    assert.equal(f.calls.length, 1);
  }
});

test('waitForStreamReady stops immediately when aborted (track skipped/stopped)', async () => {
  const ac = new AbortController();
  const f = fakeFetch([403, 403, 403]);
  const ok = await waitForStreamReady(URL, {
    fetchImpl: f.impl,
    sleep: async () => ac.abort(),
    now: () => 0,
    signal: ac.signal,
  });
  assert.equal(ok, false);
  assert.equal(f.calls.length, 1);
});
