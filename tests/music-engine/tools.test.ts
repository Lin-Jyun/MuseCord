import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isToolFileAvailable } from '../../sidecar/music-engine/src/commands.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'musecord-music-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('tool paths must be absolute paths to existing regular files', () => {
  withTempDir((dir) => {
    const ytDlp = path.join(dir, 'yt-dlp.exe');
    const ffmpeg = path.join(dir, 'ffmpeg.exe');
    fs.writeFileSync(ytDlp, '');
    fs.writeFileSync(ffmpeg, 'not a real executable');
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);

    assert.equal(isToolFileAvailable(ytDlp), true);
    assert.equal(isToolFileAvailable(ffmpeg), true);
    // Directories, missing files and wrong roots are rejected.
    assert.equal(isToolFileAvailable(dir), false);
    assert.equal(isToolFileAvailable(sub), false);
    assert.equal(isToolFileAvailable(path.join(dir, 'missing.exe')), false);
    assert.equal(isToolFileAvailable(path.join(dir, 'yt-dlp.exe.bak')), false);

    // Bare names / relative paths are never resolved through PATH or cwd.
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      assert.equal(isToolFileAvailable('yt-dlp.exe'), false);
      assert.equal(isToolFileAvailable('./yt-dlp.exe'), false);
      assert.equal(isToolFileAvailable('sub/../yt-dlp.exe'), false);
    } finally {
      process.chdir(cwd);
    }
    assert.equal(isToolFileAvailable('yt-dlp'), false);
    assert.equal(isToolFileAvailable('ffmpeg.exe'), false);
  });
});

test('null, undefined, empty and NUL-containing tool paths are rejected', () => {
  assert.equal(isToolFileAvailable(null), false);
  assert.equal(isToolFileAvailable(undefined), false);
  assert.equal(isToolFileAvailable(''), false);
  assert.equal(isToolFileAvailable('C:\\Windows\\System32\\cmd.exe\u0000.png'), false);
  withTempDir((dir) => {
    const file = path.join(dir, 'x.exe');
    fs.writeFileSync(file, '');
    assert.equal(isToolFileAvailable(`${file}\u0000`), false);
  });
});
