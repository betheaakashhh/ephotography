// Integration tests for the main-process services (no Electron needed).
// Uses node:sqlite and the real Python engine.  Run: node --test electron/test/
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { openDatabase } from '../services/db.js';
import { LibraryPaths } from '../services/paths.js';
import { Settings } from '../services/settings.js';
import { Library } from '../services/library.js';
import { BatchQueue } from '../services/batch.js';
import { SyncManager } from '../services/sync/index.js';
import { engineCommand } from '../services/engine.js';
import { EngineClient } from '../services/engine-client.js';
import { ModelManager } from '../services/models.js';
import { DEFAULT_ADJUST, developGeometry, isIdentityDevelop, normalizeDevelop } from '../../shared/develop.js';
import { signRequest, presignUrl, EMPTY_SHA256 } from '../services/sync/sigv4.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const J = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const specs = J('shared/specs.json');
const papers = J('shared/papers.json');
const SAMPLES = (process.env.SAMPLES || '').split(path.delimiter).filter(Boolean);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-test-'));
const engineCmd = engineCommand({ isPackaged: false, appRoot: root });
const engine = new EngineClient({ ...engineCmd, restart: false });
const stacks = []; // every stack opened by a test, so the databases can be closed before the temp folder is removed
const quietLog = { info() {}, warn() {}, error() {}, engine() {} };
const noModels = { resolve: () => null, resolveMatting: () => null, fallbacks: () => [], list: () => [] };

async function makeStack(name, models = noModels) {
  const dir = path.join(tmp, name);
  const bus = new EventEmitter();
  const settings = new Settings(path.join(dir, 'settings.json'));
  const paths = new LibraryPaths(path.join(dir, 'library'));
  const db = await openDatabase(path.join(paths.root, 'ephotography.db'), { preferNative: false });
  const library = new Library({ db, paths, engine, settings, models, specs: specs.specs, papers: papers.papers, bus, log: quietLog });
  const batch = new BatchQueue({ db, library, settings, bus, log: quietLog });
  const stack = { dir, bus, settings, paths, db, library, batch };
  stacks.push(stack);
  return stack;
}

before(async () => { await engine.start(); });
after(async () => {
  await engine.stop();
  // Windows will not delete a database file that is still open, so close everything first
  for (const s of stacks) {
    try { s.sync?.dispose(); } catch { /* already disposed */ }
    try { s.db.close(); } catch { /* already closed */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('SigV4 matches the AWS documentation example (GET object)', () => {
  const h = signRequest({
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { Range: 'bytes=0-9' },
    payloadHash: EMPTY_SHA256, accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1', date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(h.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date/);
  assert.match(h.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test('SigV4 pre-signed URL matches the AWS documentation example', () => {
  const url = presignUrl({ host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', expires: 86400, date: new Date('2013-05-24T00:00:00Z') });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});

test('settings validate and encrypt secrets', async () => {
  const s = new Settings(path.join(tmp, 's.json'));
  s.set('print.margin', 99);
  assert.equal(s.get('print.margin'), 20, 'clamped to max');
  s.set('cloud.s3.secretAccessKey', 'top-secret');
  assert.equal(s.publicValues()['cloud.s3.secretAccessKey'], '••••••••');
  assert.equal(s.get('cloud.s3.secretAccessKey'), 'top-secret');
  assert.ok(!fs.readFileSync(path.join(tmp, 's.json'), 'utf8').includes('top-secret'));
});

test('library: folders, import, batch process, compose, sheet render', { skip: !SAMPLES.length && 'set SAMPLES' }, async () => {
  const A = await makeStack('A');
  const folder = A.library.createFolder('Sharma family');
  const imp = await A.library.importFiles(SAMPLES, folder);
  assert.equal(imp.ids.length, SAMPLES.length);
  assert.equal(A.library.folders()[0].photoCount, SAMPLES.length);
  // dedupe: importing the same file again re-uses the stored original
  const again = await A.library.importFiles([SAMPLES[0]], folder);
  const origDir = path.join(A.paths.root, 'originals');
  const stored = fs.readdirSync(origDir).flatMap((d) => fs.readdirSync(path.join(origDir, d)));
  assert.equal(stored.length, SAMPLES.length);

  const done = new Promise((res) => A.bus.on('batch:update', (s) => { if (!A.batch.running && s.queued === 0 && s.running === 0) res(); }));
  A.batch.enqueue([...imp.ids, ...again.ids], { compose: true });
  await done;
  const jobs = A.batch.jobs();
  assert.equal(jobs[0].status, 'done');
  assert.equal(jobs[0].done, SAMPLES.length + 1);
  const twin = A.library.photo(again.ids[0]);
  assert.equal(twin.status, 'done');
  assert.ok(twin.result.reused, 'identical photo re-uses the earlier result instantly');

  const p = A.library.photo(imp.ids[0]);
  assert.ok(p.result.face, 'face measured');
  A.library.saveEdit(p.id, { background: { type: 'solid', color: '#9CC9F0' }, specId: 'in-visa' });
  const c = await A.library.composePhoto(p.id, { dpi: 300 });
  assert.equal(c.width, 600); assert.equal(c.height, 600); // 2x2 in @ 300 DPI

  A.library.saveEdit(p.id, { specId: 'in-passport' });
  const sheet = A.library.saveSheet({ name: 'Order 1', paperId: '4x6', items: imp.ids.map((id) => ({ photoId: id, copies: 4 })) });
  const rendered = await A.library.renderSheet(sheet.id);
  assert.ok(fs.existsSync(A.paths.abs(rendered.files.pdf)));
  assert.equal(rendered.files.pixelSize.join('x'), '1800x1200');
  assert.equal(rendered.files.pages.length, Math.ceil((SAMPLES.length * 4) / 8), '8 passport photos per 4x6 page (2 people x 4 copies = one sheet)');
  assert.ok(A.library.stats().sheets >= 1);
});

test('batch survives a restart (persistent queue)', async () => {
  const B = await makeStack('restart');
  B.batch.globalPause = true;
  B.db.run(`INSERT INTO photos (id,name,original_hash,original_ext,status,created_at,updated_at) VALUES ('x1','a.jpg','h','.jpg','queued',1,1)`);
  B.db.run(`INSERT INTO batch_jobs (id,name,status,options_json,total,created_at,updated_at) VALUES ('j1','t','running','{}',1,1,1)`);
  B.db.run(`INSERT INTO batch_items (id,job_id,photo_id,position,status,updated_at) VALUES ('i1','j1','x1',0,'running',1)`);
  const again = new BatchQueue({ db: B.db, library: B.library, settings: B.settings, bus: B.bus, log: quietLog });
  again.globalPause = true;
  assert.equal(B.db.get("SELECT status FROM batch_items WHERE id='i1'").status, 'queued');
  assert.equal(again.summary().queued, 1);
});

test('cloud sync between two PCs through a synced folder', { skip: !SAMPLES.length && 'set SAMPLES' }, async () => {
  const cloudDir = path.join(tmp, 'GoogleDrive');
  const A = await makeStack('pcA');
  const B = await makeStack('pcB');
  for (const S of [A, B]) {
    S.settings.set('cloud.provider', 'folder');
    S.settings.set('cloud.folderPath', cloudDir);
    S.settings.set('cloud.autoSync', false);
    S.sync = new SyncManager({ db: S.db, paths: S.paths, settings: S.settings, bus: S.bus, log: quietLog });
  }
  const folder = A.library.createFolder('Cloud customers');
  const local = A.library.createFolder('Private');
  const imp = await A.library.importFiles([SAMPLES[0]], folder);
  await A.library.importFiles([SAMPLES[1] || SAMPLES[0]], local);
  await A.library.processPhoto(imp.ids[0]);
  await A.library.composePhoto(imp.ids[0]);
  A.library.setFolderCloud(folder, true);
  const r1 = await A.sync.sync();
  assert.ok(r1.stats.pushed >= 2, 'folder + photo pushed');
  assert.equal(A.sync.status().pending, 0);

  const r2 = await B.sync.sync();
  assert.ok(r2.stats.pulled >= 2);
  const bp = B.library.photo(imp.ids[0]);
  assert.equal(bp.status, 'done');
  assert.ok(fs.existsSync(B.paths.photoFile(bp.id, 'cutout.png')));
  assert.equal(B.library.photos().length, 1, 'private folder stays on PC A');

  await new Promise((r) => setTimeout(r, 5));
  B.library.updatePhoto(bp.id, { customer: 'Rahul Sharma', phone: '98xxxxxx10' });
  await B.sync.sync();
  await A.sync.sync();
  assert.equal(A.library.photo(imp.ids[0]).customer, 'Rahul Sharma', 'edit made on PC B reaches PC A');

  await new Promise((r) => setTimeout(r, 5));
  A.library.deletePhotos([imp.ids[0]]);
  await A.sync.sync();
  await B.sync.sync();
  assert.equal(B.library.photos().length, 0, 'delete propagates');
  A.sync.dispose(); B.sync.dispose();
});

test('image editor: preview, apply (crop + adjust + remove), revert', async () => {
  const A = await makeStack('develop');
  // synthetic 800x600 textured picture with a skin-coloured "finger" poking in from the bottom edge
  const img = path.join(tmp, 'develop-src.jpg');
  const py = [
    'import cv2, numpy as np, sys',
    'rng = np.random.default_rng(3)',
    'yy, xx = np.mgrid[0:600, 0:800].astype(np.float32)',
    'base = np.dstack([90 + 60 * xx / 800, 120 + 40 * yy / 600, 170 - 30 * xx / 800]) + rng.normal(0, 5, (600, 800, 3))',
    'im = np.clip(base, 0, 255).astype(np.uint8)',
    'cv2.ellipse(im, (400, 560), (34, 110), 0, 0, 360, (140, 172, 224), -1, cv2.LINE_AA)',
    'cv2.imwrite(sys.argv[1], im, [cv2.IMWRITE_JPEG_QUALITY, 95])',
  ].join('\n');
  // the engine's own Python (EPHOTO_PYTHON, engine/.venv, or python): on Windows "python3" is only a Store shortcut
  const made = spawnSync(engineCmd.command, ['-c', py, img]);
  assert.equal(made.status, 0, String(made.stderr));
  const imp = await A.library.importFiles([img], A.library.createFolder('Edit'));
  const id = imp.ids[0];

  // preview: a proxy of the original, no retouch yet
  const p0 = await A.library.developPreview(id, []);
  assert.ok(p0.raw.url.startsWith('ephoto://') && p0.raw.width === 800 && p0.raw.height === 600);
  assert.equal(p0.retouched, null);
  assert.deepEqual(p0.full, { width: 800, height: 600 });

  // preview with a Remove stroke: the engine picks and returns the source patch, and gives a retouched proxy
  const stroke = { t: 'heal', r: 60 / 800, p: [[0.5, 0.78], [0.5, 0.97]] };
  const p1 = await A.library.developPreview(id, [stroke]);
  assert.ok(p1.retouched?.url.startsWith('ephoto://'));
  assert.ok(p1.retouch[0].src || p1.retouch[0].fill, 'resolved source is returned for the full-size render');

  // apply: crop 4:5 around the finger, +exposure, remove the finger (using the resolved stroke)
  const geometry = { crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.9 }, angle: 2 };
  const dev = normalizeDevelop({ geometry, adjust: { exposure: 20, contrast: 10 }, retouch: p1.retouch });
  const out = await A.library.applyDevelop(id, dev);
  const G = developGeometry(dev.geometry, 800, 600);
  const edited = A.paths.photoFile(id, 'edited.jpg');
  assert.ok(fs.existsSync(edited), 'edited.jpg was written');
  const meta = await engine.call('image.inspect', { input: edited });
  assert.deepEqual([meta.width, meta.height], [Math.round(G.outW), Math.round(G.outH)]);
  assert.equal(out.photo.edit.develop.adjust.exposure, 20);
  assert.ok(out.photo.urls.edited, 'edited picture is exposed to the UI');
  assert.equal(out.reprocess, !!A.settings.get('ai.autoProcess'), 'a new photo is queued only when auto-process is on');
  assert.equal(A.library.sourcePath(A.library._row(id)), edited, 'processing now starts from the edited picture');

  // saving the photo editor's own settings must not wipe the image edits
  A.library.saveEdit(id, { headScale: 1.05, develop: null });
  assert.equal(A.library.photo(id).edit.develop.adjust.exposure, 20);

  // reverting returns to the original and removes the file
  const back = await A.library.applyDevelop(id, null);
  assert.equal(fs.existsSync(edited), false);
  assert.equal(isIdentityDevelop(back.photo.edit.develop), true, 'no image edits left');
  assert.equal(back.photo.urls.edited ?? null, null);
  assert.deepEqual(back.photo.edit.develop.adjust, { ...DEFAULT_ADJUST, mono: false });

  // too-small crop is refused
  await assert.rejects(A.library.applyDevelop(id, { geometry: { crop: { x: 0, y: 0, w: 0.01, h: 0.01 } } }), /too small/);
});

test('GPU fallback is remembered per model and sent to the engine', async () => {
  const dir = path.join(tmp, 'models');
  const registry = J('shared/models.json');
  const bus = new EventEmitter();
  const updates = [];
  bus.on('models:update', (l) => updates.push(l));
  const mm = new ModelManager({ dir, registry, engine, bus, log: quietLog });
  const portrait = registry.models.find((m) => m.id === 'birefnet-portrait');
  // engine reports the absolute path it was given (Windows may differ only in case)
  const m = mm.blockGpu(path.join(dir, portrait.file), 'the graphics card ran out of memory');
  assert.equal(m.id, 'birefnet-portrait');
  assert.equal(mm.list().find((x) => x.id === 'birefnet-portrait').gpuBlocked, 'the graphics card ran out of memory');
  assert.equal(mm.list().find((x) => x.id === 'birefnet-lite').gpuBlocked, null);
  assert.equal(updates.length, 1);
  assert.equal(mm.blockGpu(path.join(dir, 'unknown.onnx'), 'x'), null);

  // survives a restart of the app
  const again = new ModelManager({ dir, registry, engine, bus, log: quietLog });
  assert.deepEqual(again.gpuBlockedPaths(), [path.join(dir, portrait.file)]);

  // the engine accepts the list and reports it back
  const r = await engine.call('engine.configure', { gpuBlocked: again.gpuBlockedPaths() });
  assert.equal(r.gpuBlocked.length, 1);
  assert.equal((await engine.call('engine.info')).system.gpuBlocked.length, 1);

  // Retry GPU clears it
  again.clearGpuBlock('birefnet-portrait');
  assert.deepEqual(again.gpuBlockedPaths(), []);
  assert.deepEqual((await engine.call('engine.configure', { gpuBlocked: [] })).gpuBlocked, []);
});

test('engine.info tells the app what this PC can handle (hardware class A-D)', async () => {
  const info = await engine.call('engine.info');
  assert.match(info.hardware.tier, /^[ABCD]$/);
  assert.ok(['fast', 'balanced', 'max'].includes(info.hardware.caps.quality));
  assert.match(info.hardware.summary, /^This PC: .*class [ABCD]/);
  const r = await engine.call('engine.configure', { resetAdaptive: true });
  assert.ok(r, 'configure accepts resetAdaptive');
});

test('the "Graphics card" setting reaches the engine and "auto" puts it back', async () => {
  try {
    assert.equal((await engine.call('engine.configure', { gpuAdapter: '1' })).gpuAdapter, 1);
    assert.equal((await engine.call('engine.info')).system.gpuAdapter, 1);
    assert.equal((await engine.call('engine.configure', { gpuAdapter: 'junk' })).gpuAdapter, null, 'anything else means automatic');
  } finally {
    assert.equal((await engine.call('engine.configure', { gpuAdapter: 'auto' })).gpuAdapter, null);
  }
});

test('"Adapt to this PC": lighter installed models are offered as fallbacks, and the setting reaches the engine call', async () => {
  const dir = path.join(tmp, 'models-fallback');
  fs.mkdirSync(dir, { recursive: true });
  const registry = J('shared/models.json');
  const mm = new ModelManager({ dir, registry, engine, bus: new EventEmitter(), log: quietLog });
  const fileOf = (id) => path.join(dir, registry.models.find((m) => m.id === id).file);
  for (const id of ['birefnet-portrait', 'birefnet-lite', 'u2net-human']) fs.writeFileSync(fileOf(id), Buffer.alloc(2 * 1024 * 1024)); // installed() wants > 1 MB

  const primary = mm.resolve('birefnet-portrait');
  assert.deepEqual(mm.fallbacks(primary).map((m) => m.id), ['birefnet-lite', 'u2net-human'], 'closest in size first, only installed ones');
  assert.deepEqual(mm.fallbacks(primary, 1).map((m) => m.id), ['birefnet-lite']);
  assert.equal(mm.fallbacks(primary)[0].path, fileOf('birefnet-lite'));
  assert.deepEqual(mm.fallbacks(mm.resolve('u2net-human')), [], 'nothing lighter is installed');
  assert.deepEqual(mm.fallbacks(null), [], 'classic mode has no fallbacks');

  const A = await makeStack('adapt', mm);
  A.settings.set('ai.model', 'birefnet-portrait');
  let o = A.library.processOptions();
  assert.equal(o.adapt, true, 'on by default');
  assert.deepEqual(o.fallbackModels.map((m) => m.id), ['birefnet-lite', 'u2net-human']);
  A.settings.set('ai.autoTune', false);
  o = A.library.processOptions();
  assert.equal(o.adapt, false);
  assert.deepEqual(o.fallbackModels, [], 'switched off: run exactly what was chosen');
});

test('fine-hair add-on: listed with its role, never used as a background-removal model, sent to the engine only when installed and on', async () => {
  const dir = path.join(tmp, 'models-addon');
  fs.mkdirSync(dir, { recursive: true });
  const registry = J('shared/models.json');
  const bus = new EventEmitter();
  const mm = new ModelManager({ dir, registry, engine, bus, log: quietLog });
  const addOn = registry.matting[0];
  const fileOf = (m) => path.join(dir, m.file);

  assert.equal(mm.list().find((m) => m.id === addOn.id).role, 'matting');
  const upscaleIds = new Set(registry.upscale.map((m) => m.id));
  assert.ok(mm.list().filter((m) => m.id !== addOn.id && !upscaleIds.has(m.id)).every((m) => m.role === 'segment'));
  assert.ok(mm.list().filter((m) => upscaleIds.has(m.id)).every((m) => m.role === 'upscale'), 'upscaling models have their own role');
  assert.equal(mm.resolveMatting(), null, 'not downloaded yet');

  // only the add-on is on disk: the app must still cut out in classic mode, not with the add-on
  fs.writeFileSync(fileOf(addOn), Buffer.alloc(2 * 1024 * 1024));
  assert.equal(mm.resolve('birefnet-portrait'), null, 'the add-on is not a stand-in for a missing segmentation model');
  assert.deepEqual(mm.resolveMatting(), { id: addOn.id, path: fileOf(addOn), kind: 'vitmatte' });

  // with a real model installed it is not offered as a lighter fallback either
  const portrait = registry.models.find((m) => m.id === 'birefnet-portrait');
  fs.writeFileSync(fileOf(portrait), Buffer.alloc(2 * 1024 * 1024));
  assert.deepEqual(mm.fallbacks(mm.resolve('birefnet-portrait')).map((m) => m.id), []);

  // an installed upscaling model is no stand-in for a segmentation model either
  for (const u of registry.upscale) fs.writeFileSync(fileOf(u), Buffer.alloc(2 * 1024 * 1024));
  assert.deepEqual(mm.fallbacks(mm.resolve('birefnet-portrait')).map((m) => m.id), [], 'upscalers are not lighter fallbacks');
  for (const u of registry.upscale) assert.notEqual(mm.resolve(u.id)?.id, u.id, 'an upscaler is never handed out as a background-removal model');

  const A = await makeStack('addon', mm);
  A.settings.set('ai.model', 'birefnet-portrait');
  assert.equal(A.settings.get('ai.matting'), true, 'on by default');
  assert.equal(A.library.processOptions().matte.id, addOn.id);
  A.settings.set('ai.matting', false);
  assert.equal(A.library.processOptions().matte, null, 'switched off in Settings');
  A.settings.set('ai.matting', true);
  fs.rmSync(fileOf(addOn));
  assert.equal(A.library.processOptions().matte, null, 'not installed');

  // a model that failed on this PC's graphics card is remembered for the add-on too
  fs.writeFileSync(fileOf(addOn), Buffer.alloc(2 * 1024 * 1024));
  assert.equal(mm.blockGpu(fileOf(addOn), 'ran out of memory').id, addOn.id);
  assert.deepEqual(mm.gpuBlockedPaths(), [fileOf(addOn)]);

  await mm.remove(addOn.id);
  assert.equal(fs.existsSync(fileOf(addOn)), false, 'remove works for the add-on');
  assert.ok(fs.existsSync(fileOf(portrait)), 'and leaves the other models alone');
});

test('the engine knows the matting kind: a broken file is refused with a message, not a crash', async () => {
  const junk = path.join(tmp, 'junk-matte.onnx');
  fs.writeFileSync(junk, Buffer.alloc(2 * 1024 * 1024));
  await assert.rejects(engine.call('models.verify', { path: junk, kind: 'vitmatte' }), /load|model|onnx/i);
  const info = await engine.call('engine.info');
  assert.equal(typeof info.hardware.caps.matte, 'boolean', 'the hardware class says whether this PC may use the add-on');
  assert.ok(await engine.call('engine.ping'), 'the engine is still alive');
});
