import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p: string) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('third-party notices match the pdf.js that goes into the program', () => {
  const notices = read('THIRD_PARTY_NOTICES.md');
  const pdfjs = 'sidecar/daemon/node_modules/pdfjs-dist';
  const { version } = JSON.parse(read(`${pdfjs}/package.json`));
  assert.ok(notices.includes(`(\`pdfjs-dist\`) | ${version} |`), 'version');
  for (const f of ['LICENSE', 'cmaps/LICENSE', 'wasm/LICENSE_PDFJS_JBIG2', 'wasm/LICENSE_PDFJS_OPENJPEG', 'wasm/LICENSE_PDFJS_QCMS']) {
    assert.ok(notices.includes(read(`${pdfjs}/${f}`).replace(/^\n+|\n+$/g, '')), f);
  }
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
    const coreJs = /core-js\/blob\/v([\d.]+)\/LICENSE/.exec(read(`${pdfjs}/legacy/build/${f}`))?.[1];
    assert.ok(coreJs && notices.includes(`| ${coreJs} | MIT |`), `core-js in ${f}`);
  }
  // Anything else added to the program needs an entry as well.
  assert.deepEqual(Object.keys(JSON.parse(read('sidecar/daemon/package.json')).dependencies), ['pdfjs-dist']);
  assert.equal(read('README.md').match(/\(THIRD_PARTY_NOTICES\.md\)/g)?.length, 2, 'linked in both languages');
});
