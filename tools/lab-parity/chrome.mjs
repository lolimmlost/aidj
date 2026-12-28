// node tools/lab-parity/chrome.mjs [out]: what Chrome makes of each transition in cases.json, through the web Lab's own
// graph.ts. Writes the raw sound to `out`, and some of it to mobile/ios/fixtures/lab-mix.json, for `swift test`.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url)), root = resolve(here, '../..');
const req = createRequire(join(root, 'package.json')), { chromium } = req('@playwright/test'), { build } = req('esbuild');
const out = process.argv[2] ?? join(here, 'out');
mkdirSync(out, { recursive: true });
const { outputFiles } = await build({ entryPoints: [join(here, 'page.ts')], bundle: true, write: false, format: 'iife', alias: { '@': join(root, 'src'), '~': join(root, 'src') }, tsconfigRaw: '{}' });
const cases = JSON.parse(readFileSync(join(here, 'cases.json'), 'utf8'));
const browser = await chromium.launch(), page = await browser.newPage();
await page.goto('about:blank');
await page.addScriptTag({ content: outputFiles[0].text });
for (const c of cases) {
  const r = await page.evaluate((c) => window.render(c), c);
  c.placed = r.placed;
  const [left, right] = ['left', 'right'].map((ch) => {
    const b = Buffer.from(r[ch], 'base64');
    writeFileSync(join(out, `${c.name}-${ch}.f32`), b);
    return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
  });
  // The soft clip's oversampling makes Chrome this much later.
  c.late = 128;
  c.every = 331;
  c.heard = [];
  for (let i = 48000; i < left.length; i += c.every) c.heard.push(Math.round(left[i] * 1e5) / 1e5, Math.round(right[i] * 1e5) / 1e5);
}
writeFileSync(join(out, 'cases.json'), JSON.stringify(cases));
// Two of them, the rest is for run.sh: that one listens band by band.
writeFileSync(join(root, 'mobile/ios/fixtures/lab-mix.json'), `[\n${cases.filter((c) => ['swap', 'rise'].includes(c.name)).map((c) => JSON.stringify(c)).join(',\n')}\n]\n`);
console.log(`Chrome ${browser.version()}: ${cases.map((c) => c.name).join(', ')}`);
await browser.close();
