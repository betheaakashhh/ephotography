// Checks that the live preview (WebGL, renderer/src/lib/developGL.js) and the saved photo (numpy,
// engine/ephoto_engine/develop.py) apply the adjustments identically. Run after changing either one:
//
//     node scripts/develop-parity/check.mjs
//
// Needs Playwright with Chromium (npx playwright install chromium) and the engine's Python packages.
// Software WebGL is used, so it also runs on a machine without a GPU.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const py = process.env.EPHOTO_PYTHON || 'python3';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'develop-parity-'));
const run = (...a) => spawnSync(py, [path.join(here, 'compare.py'), ...a], { stdio: 'inherit' }).status;

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('Playwright is not installed. Run: npm i -D playwright && npx playwright install chromium');
  process.exit(2);
}

if (run('gen', tmp) !== 0) process.exit(2);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = u.startsWith('/data/') ? path.join(tmp, u.slice(6)) : path.join(root, u);
  if (!path.resolve(file).startsWith(root) && !path.resolve(file).startsWith(tmp)) return res.writeHead(403).end();
  fs.readFile(file, (err, buf) => (err ? res.writeHead(404).end() : res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' }).end(buf)));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
let status = 1;
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/scripts/develop-parity/page.html`);
  await page.waitForFunction('window.ready', null, { timeout: 15000 });
  const cases = JSON.parse(fs.readFileSync(path.join(here, 'cases.json'), 'utf8'));
  const gl = {};
  for (const [name, adjust] of Object.entries(cases)) gl[name] = await page.evaluate((a) => window.run(a), adjust);
  fs.writeFileSync(path.join(tmp, 'gl.json'), JSON.stringify(gl));
  status = run('cmp', tmp);
} finally {
  await browser.close();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(status ?? 1);
