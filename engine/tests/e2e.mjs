// End-to-end check through the real stdio protocol:
//   photo.process -> computeCrop (shared/crop.js) -> photo.compose -> layoutSheet -> sheet.render
// Usage: node engine/tests/e2e.mjs <outDir> <photo1> [photo2 ...]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineClient } from '../../electron/services/engine-client.js';
import { engineCommand } from '../../electron/services/engine.js';
import { computeCrop, mmToPx } from '../../shared/crop.js';
import { layoutSheet } from '../../shared/layout.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const specs = JSON.parse(readFileSync(path.join(root, 'shared/specs.json'))).specs;
const [outDir, ...photos] = process.argv.slice(2);
if (!outDir || !photos.length) {
  console.error('Usage: npm run test:engine -- <outDir> <photo1.jpg> [photo2.jpg ...]');
  process.exit(2);
}
const spec = specs.find((s) => s.id === (process.env.SPEC || 'in-passport'));
const dpi = 300;

const cmd = engineCommand({ isPackaged: false, appRoot: root }); // engine/.venv if present, else python3
const engine = new EngineClient({
  ...cmd,
  restart: false,
  log: (l) => process.env.VERBOSE && console.error('[engine]', l),
});

const t0 = Date.now();
const ready = await engine.start();
console.log('engine ready in', Date.now() - t0, 'ms, methods:', ready.methods.length);
console.log('info', JSON.stringify((await engine.call('engine.info')).system));

const finals = [];
for (const [i, photo] of photos.entries()) {
  const dir = path.join(outDir, `p${i}`);
  const stages = [];
  const r = await engine.call('photo.process', { input: photo, outDir: dir, quality: 'balanced' }, { onProgress: (p) => stages.push(p.stage) });
  const { crop, warnings, headMm } = computeCrop(r.face, r.work, spec);
  const bg = i % 2 ? { type: 'solid', color: '#9CC9F0' } : { type: 'solid', color: '#FFFFFF' };
  const c = await engine.call('photo.compose', {
    cutout: r.paths.cutout, work: r.paths.work, crop, dpi,
    outW: mmToPx(spec.widthMm, dpi), outH: mmToPx(spec.heightMm, dpi),
    background: bg, out: path.join(dir, 'final.jpg'),
  });
  finals.push(c.path);
  console.log(`photo ${i}: ${r.timings.total} ms, model=${r.model}, head=${headMm?.toFixed(1)}mm, final ${c.width}x${c.height}, stages=${[...new Set(stages)].join('>')}, warn=${[...r.warnings, ...warnings].map((w) => w.code).join(',')}`);
}

// digital upload copy (Passport Seva)
const d = await engine.call('photo.exportDigital', { input: finals[0], out: path.join(outDir, 'passport_seva.jpg'), ...spec.digital });
console.log('digital', d);

// a sheet with 4 copies of each person on 4x6
const papers = JSON.parse(readFileSync(path.join(root, 'shared/papers.json'))).papers;
const paper = papers.find((p) => p.id === '4x6');
const items = finals.map((f) => ({ w: spec.widthMm, h: spec.heightMm, copies: Math.ceil(8 / finals.length), src: f }));
const lay = layoutSheet({ paper, items });
const pages = lay.pages.map((pg) => ({ placements: pg.placements.map((p) => ({ ...p, src: items[p.item].src })) }));
const sheet = await engine.call('sheet.render', {
  paper: { w: lay.paperW, h: lay.paperH }, dpi, pages, cutGuides: 'lines', outDir, baseName: 'sheet_4x6', formats: ['jpg', 'pdf'],
});
console.log('sheet', sheet);

// cancellation works
const p = engine.call('photo.process', { input: photos[0], outDir: path.join(outDir, 'cancel') });
setTimeout(() => p.cancel(), 5);
try {
  await p;
  console.log('cancel: finished before cancel arrived (ok)');
} catch (e) {
  console.log('cancel:', e.message, e.code);
}
await engine.stop();
console.log('total', Date.now() - t0, 'ms');
