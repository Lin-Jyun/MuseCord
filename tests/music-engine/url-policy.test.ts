import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_YOUTUBE_HOSTS,
  classifyPlayQuery,
  looksLikeUrlOrPath,
  validatePlayUrl,
} from '../../sidecar/music-engine/src/url-policy.ts';
import { buildFfmpegArgs, buildYtDlpArgs, buildYtDlpResolveArgs, cleanThumbnailUrl, cleanTitle, sanitizeToolError } from '../../sidecar/music-engine/src/commands.ts';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';

function expectQueryError(input: unknown, code: string): EngineError {
  let captured: unknown;
  assert.throws(
    () => classifyPlayQuery(input),
    (err: unknown) => {
      captured = err;
      return err instanceof EngineError && err.code === code;
    },
    `expected ${JSON.stringify(input)} to fail with ${code}`,
  );
  return captured as EngineError;
}

test('allowlist contains exactly the documented YouTube hosts', () => {
  assert.deepEqual(
    [...ALLOWED_YOUTUBE_HOSTS].sort(),
    ['m.youtube.com', 'music.youtube.com', 'www.youtube.com', 'youtu.be', 'youtube.com'].sort(),
  );
});

test('empty and non-string input is rejected with EMPTY_QUERY', () => {
  for (const input of ['', '   ', '\t\n', '　']) {
    expectQueryError(input, 'EMPTY_QUERY');
  }
  expectQueryError(undefined, 'EMPTY_QUERY');
  expectQueryError(null, 'EMPTY_QUERY');
  expectQueryError(42, 'EMPTY_QUERY');
});

test('queries starting with "-" are rejected (argument injection guard)', () => {
  for (const input of ['-evil', '--exec', '-', '  -x', '-I--exec=id', '---help', '-f bestaudio']) {
    const err = expectQueryError(input, 'INVALID_QUERY');
    assert.match(err.message, /不可用「-」開頭/);
  }
});

test('control characters are rejected while newlines/tabs inside keywords collapse to spaces', () => {
  expectQueryError('abc\u0001def', 'INVALID_QUERY');
  expectQueryError('abc\u007fdef', 'INVALID_QUERY');
  const query = classifyPlayQuery('lofi\n\tbeats');
  assert.equal(query.kind, 'search');
  assert.equal(query.ytdlp_target, 'ytsearch1:lofi beats');
});

test('overlong queries are rejected', () => {
  expectQueryError('a'.repeat(1025), 'INVALID_QUERY');
  const ok = classifyPlayQuery('a'.repeat(1024));
  assert.equal(ok.kind, 'search');
});

test('allowed https YouTube URL forms are accepted and http:// is upgraded to https://', () => {
  const cases: Array<[string, string]> = [
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'www.youtube.com'],
    ['http://www.youtube.com/watch?v=dQw4w9WgXcQ', 'www.youtube.com'],
    ['http://youtu.be/dQw4w9WgXcQ?t=10', 'youtu.be'],
    ['https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s', 'youtube.com'],
    ['https://m.youtube.com/watch?v=abc123', 'm.youtube.com'],
    ['https://music.youtube.com/watch?v=abc123&list=RDxyz', 'music.youtube.com'],
    ['https://youtu.be/dQw4w9WgXcQ?t=10', 'youtu.be'],
    ['  https://www.youtube.com/shorts/abc123  ', 'www.youtube.com'],
    ['HTTPS://WWW.YOUTUBE.COM/watch?v=abc123', 'www.youtube.com'],
    ['https://www.youtube.com/live/abc123?si=xyz', 'www.youtube.com'],
  ];
  for (const [input, hostname] of cases) {
    const query = classifyPlayQuery(input);
    assert.equal(query.kind, 'url', input);
    if (query.kind !== 'url') continue;
    assert.equal(query.hostname, hostname, input);
    assert.equal(query.ytdlp_target, query.url);
    assert.match(query.url, /^https:\/\//);
    // Normalized URL re-validates identically.
    assert.equal(validatePlayUrl(query.url).hostname, hostname);
  }
});

test('non-YouTube hosts, /playlist URLs and redirect paths are rejected as UNSUPPORTED_URL', () => {
  for (const input of [
    'https://evil.com/watch?v=1',
    'http://evil.com/watch?v=1',
    'https://evilyoutube.com/watch?v=1',
    'https://youtube.com.evil.com/watch?v=1',
    'https://evil.com/youtube.com/watch?v=1',
    'https://notyoutube.com/watch?v=1',
    'https://youtu.be.evil.com/abc',
    'https://www.youtube.com.attacker.test/watch?v=abc',
    'https://www.youtu.be/abc',
    'https://youtube.co/abc',
  ]) {
    const err = expectQueryError(input, 'UNSUPPORTED_URL');
    assert.match(err.message, /僅支援 YouTube 連結/);
  }
  for (const playlistUrl of [
    'https://www.youtube.com/playlist?list=PL123',
    'https://youtube.com/playlist/?list=PL123',
    'https://music.youtube.com/playlist?list=PL123',
    'http://www.youtube.com/playlist?list=PL123',
  ]) {
    const err = expectQueryError(playlistUrl, 'UNSUPPORTED_URL');
    assert.match(err.message, /播放清單/);
  }
  // YouTube's external redirect endpoints are refused even though the host is allowed.
  const redirectErr = expectQueryError('https://www.youtube.com/redirect?q=https://evil.com', 'UNSUPPORTED_URL');
  assert.match(redirectErr.message, /轉址/);
  assert.throws(() => validatePlayUrl('https://www.youtube.com/attribution_link?u=x'), (err: unknown) => err instanceof EngineError && err.code === 'UNSUPPORTED_URL');
});

test('non-https schemes, file paths, local hosts and credentials are rejected', () => {
  const invalidUrl = [
    'ftp://youtube.com/x',
    'file:///C:/Windows/win.ini',
    'file://youtube.com/x',
    'file:/etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ws://youtube.com/x',
    'wss://youtube.com/x',
    'https://user:pass@www.youtube.com/watch?v=abc',
    'https://youtube.com@evil.com/watch?v=abc',
    'https://evil.com@www.youtube.com/watch?v=abc',
    'https://www.youtube.com:8443/watch?v=abc',
    'https://www.youtube.com/watch?v=abc https://evil.com',
    'keyword https://evil.com',
    'keyword file:/etc/passwd',
    'keyword www.evil.com',
    '//youtube.com/watch?v=abc',
    'www.youtube.com/watch?v=abc',
    'youtube.com/watch?v=abc',
    'www.evil.com/x',
    '127.0.0.1:8080/x',
    'localhost:3000',
    '[::1]:8080/x',
    '/etc/passwd',
    './song',
    '../song',
    'C:\\Windows\\System32\\cmd.exe',
    '\\\\server\\share\\file',
    'https://youtu.be/',
    'https://www.youtube.com/',
    'https://www.youtube.com',
    'https://music.youtube.com',
  ];
  for (const input of invalidUrl) {
    expectQueryError(input, 'INVALID_URL');
  }
});

test('plain keywords become ytsearch1 targets and whitespace is normalized', () => {
  const cases: Array<[string, string]> = [
    ['never gonna give you up', 'never gonna give you up'],
    ['  lofi   beats  ', 'lofi beats'],
    ['周杰倫 晴天', '周杰倫 晴天'],
    ['Mr. Brightside', 'Mr. Brightside'],
    ['Taylor: Swift', 'Taylor: Swift'],
    ['youtube', 'youtube'],
    ['mix - lofi', 'mix - lofi'],
    ['U.S.A. anthem', 'U.S.A. anthem'],
  ];
  for (const [input, keyword] of cases) {
    const query = classifyPlayQuery(input);
    assert.equal(query.kind, 'search', input);
    if (query.kind !== 'search') continue;
    assert.equal(query.keyword, keyword);
    assert.equal(query.ytdlp_target, `ytsearch1:${keyword}`);
  }
});

test('scheme-like keyword prefixes without a space are treated as URLs and rejected', () => {
  expectQueryError('song:test', 'INVALID_URL');
  expectQueryError('javascript:alert(1)', 'INVALID_URL');
  expectQueryError('mix:lofi', 'INVALID_URL');
});

test('looksLikeUrlOrPath heuristics', () => {
  for (const value of ['https://x', 'a://b', 'www.x.com', 'youtu.be/abc', 'youtube.com/x', 'example.org', 'localhost:1', '10.0.0.1', '/x', 'C:\\x', 'file:/x', 'hello www.evil.com', 'hello file:/x']) {
    assert.equal(looksLikeUrlOrPath(value), true, value);
  }
  for (const value of ['lofi beats', '周杰倫', 'Taylor: Swift', 'Mr. Brightside', 'ac/dc', '']) {
    assert.equal(looksLikeUrlOrPath(value), false, value);
  }
});

test('yt-dlp args: options first, "--" terminator, target last, fresh array per call', () => {
  const args = buildYtDlpResolveArgs('ytsearch1:never gonna give you up');
  assert.equal(args.at(-2), '--');
  assert.equal(args.at(-1), 'ytsearch1:never gonna give you up');
  for (const required of ['--ignore-config', '--no-playlist', '--no-warnings', '--no-progress', '--skip-download', '--dump-single-json', '-f', 'bestaudio/best']) {
    assert.ok(args.includes(required), `missing ${required}`);
  }
  assert.equal(args[args.indexOf('-f') + 1], 'bestaudio/best');
  assert.ok(!args.includes('--exec'));
  const again = buildYtDlpResolveArgs('ytsearch1:x');
  assert.notEqual(args, again);
  // Even a target that starts with '-' sits after the terminator.
  const dashes = buildYtDlpResolveArgs('-evil');
  assert.equal(dashes.at(-2), '--');
  assert.equal(dashes.at(-1), '-evil');

  const query = classifyPlayQuery('lofi beats');
  assert.deepEqual(buildYtDlpArgs(query), buildYtDlpResolveArgs('ytsearch1:lofi beats'));

  const withDeno = buildYtDlpArgs(query, 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\deno.exe');
  const rtIdx = withDeno.indexOf('--js-runtimes');
  assert.ok(rtIdx >= 0);
  assert.equal(withDeno[rtIdx + 1], 'deno:C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\deno.exe');
  assert.equal(withDeno.at(-2), '--');
  assert.equal(withDeno.at(-1), 'ytsearch1:lofi beats');
});

test('ffmpeg args are exact and only accept http(s) audio URLs', () => {
  const url = 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&sig=abc';
  assert.deepEqual(buildFfmpegArgs(url), [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    url,
    '-vn',
    '-f',
    's16le',
    '-ar',
    '48000',
    '-ac',
    '2',
    'pipe:1',
  ]);
  for (const bad of ['', 'file:///C:/Windows/win.ini', '-i', 'concat:a|b', 'https://x/a b', 'https://x/a\nb', 'C:\\x\\a.mp3', 'https://']) {
    assert.throws(() => buildFfmpegArgs(bad), (err: unknown) => err instanceof EngineError && err.code === 'PLAYBACK_ERROR', bad);
  }
});

test('title, thumbnail and tool-error sanitizers', () => {
  assert.equal(cleanTitle('  Hello\n  World  '), 'Hello World');
  assert.equal(cleanTitle(''), '未知曲目');
  assert.equal(cleanTitle(undefined), '未知曲目');
  assert.equal(cleanTitle('x'.repeat(400)).length, 300);
  assert.equal(cleanThumbnailUrl('https://i.ytimg.com/vi/a/hq.jpg'), 'https://i.ytimg.com/vi/a/hq.jpg');
  assert.equal(cleanThumbnailUrl('http://i.ytimg.com/vi/a/hq.jpg'), null);
  assert.equal(cleanThumbnailUrl('javascript:alert(1)'), null);
  assert.equal(cleanThumbnailUrl('https://x/a b'), null);
  assert.equal(cleanThumbnailUrl(null), null);

  assert.equal(sanitizeToolError(''), null);
  assert.equal(sanitizeToolError('first\nERROR: Video unavailable'), 'Video unavailable');
  const sanitized = sanitizeToolError('\u001b[0;31mERROR:\u001b[0m unable to download https://rr1.googlevideo.com/videoplayback?token=SECRET\nplease retry');
  assert.equal(sanitized, 'please retry');
  const withUrl = sanitizeToolError('ERROR: HTTP 403 at https://secret.example/audio?sig=abc for reason');
  assert.ok(withUrl);
  assert.ok(!withUrl!.includes('secret.example'));
  assert.ok(withUrl!.includes('<url>'));
  assert.equal(sanitizeToolError('x'.repeat(500), 40)!.length, 40);
});
