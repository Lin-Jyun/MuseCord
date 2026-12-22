// Bundles the Activity page into dist/ (served as static assets by the Worker).
import { build } from 'esbuild';
import fs from 'node:fs';

fs.mkdirSync('dist', { recursive: true });
for (const f of ['index.html', 'style.css', '_headers']) fs.copyFileSync(`client/${f}`, `dist/${f}`);
await build({ entryPoints: ['client/app.ts'], bundle: true, minify: true, format: 'iife', target: 'es2022', outfile: 'dist/app.js', legalComments: 'none' });
