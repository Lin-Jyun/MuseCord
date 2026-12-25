import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpDir } from './helpers.ts';

/** Run code in its own process, as `node --test` does with every test file. */
function run(code: string): string {
  const helpers = new URL('./helpers.ts', import.meta.url).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { tmpDir } from ${JSON.stringify(helpers)};\n${code}`], { encoding: 'utf8' });
  assert.ok(r.stdout.trim(), r.stderr);
  return r.stdout.trim();
}
const FILL = `import fs from 'node:fs'; const dir = tmpDir(); fs.mkdirSync(dir + '/logs'); fs.writeFileSync(dir + '/logs/a.log', 'x'); console.log(dir);`;

test('tmpDir: gone when the process ends, also after process.exit()', () => {
  assert.equal(fs.existsSync(run(FILL)), false);
  assert.equal(fs.existsSync(run(`${FILL} process.exit(1);`)), false);
});

test('tmpDir: what a killed process left behind goes at the next run; folders in use stay', () => {
  const mine = tmpDir();
  const left = run(`${FILL} process.kill(process.pid, 'SIGKILL');`);
  assert.equal(fs.existsSync(left), true, 'a killed process cannot clean up');
  run(FILL);
  assert.equal(fs.existsSync(left), false);
  assert.equal(fs.existsSync(mine), true);
});

test('tmpDir: an open database does not keep its folder for good', () => {
  const dir = run(`import { DatabaseSync } from 'node:sqlite'; ${FILL} const db = new DatabaseSync(dir + '/a.db'); db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (x)'); globalThis.db = db;`);
  run(FILL);
  assert.equal(fs.existsSync(dir), false);
});
