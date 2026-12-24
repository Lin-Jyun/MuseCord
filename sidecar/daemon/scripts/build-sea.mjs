// Build a Node Single Executable Application from dist/daemon.cjs and place it where Tauri's
// externalBin expects it: src-tauri/binaries/musecord-daemon-<target-triple>.exe
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const bundle = path.join(dist, 'daemon.cjs');
const blob = path.join(dist, 'sea-prep.blob');
const exe = path.join(dist, 'musecord-daemon.exe');
const triple = 'x86_64-pc-windows-msvc';
const tauriBin = path.resolve(root, '../../src-tauri/binaries', `musecord-daemon-${triple}.exe`);

if (!fs.existsSync(bundle)) throw new Error('dist/daemon.cjs missing — run `npm run build` first');

// Character maps the file scanner needs for Chinese PDFs (see src/scan-pdf.ts), with their licenses.
const pdfjs = path.join(root, 'node_modules', 'pdfjs-dist');
const assets = { 'pdfjs-dist/LICENSE': path.join(pdfjs, 'LICENSE') };
for (const file of fs.readdirSync(path.join(pdfjs, 'cmaps'))) assets[`cmaps/${file}`] = path.join(pdfjs, 'cmaps', file);

const seaConfig = path.join(dist, 'sea-config.json');
fs.writeFileSync(
  seaConfig,
  JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false, assets }, null, 2),
);
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

fs.copyFileSync(process.execPath, exe);
const postject = path.join(root, 'node_modules', 'postject', 'dist', 'cli.js');
execFileSync(
  process.execPath,
  [postject, exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', '--overwrite'],
  { stdio: 'inherit' },
);

fs.mkdirSync(path.dirname(tauriBin), { recursive: true });
fs.copyFileSync(exe, tauriBin);
console.log(`SEA built: ${exe}\nCopied to: ${tauriBin}`);
