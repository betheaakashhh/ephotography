// Enhance to 2K (2.7.0), main-process side, against the real Python engine and a real (tiny) ONNX network that
// enlarges by pixel repetition, so the right answer is known. It proves the wiring: model choice, the ID lock, how a
// library photo and a file are prepared, where results go, cancel and clean-up. It does not show how Real-ESRGAN looks.
// Run: node --test electron/test/enhance.test.mjs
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
import { EnhanceService, topFolder } from '../services/enhance.js';
import { ModelManager } from '../services/models.js';
import { engineCommand } from '../services/engine.js';
import { EngineClient } from '../services/engine-client.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const J = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const specs = J('shared/specs.json');
const papers = J('shared/papers.json');
const registry = J('shared/models.json');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-enhance-'));
const engineCmd = engineCommand({ isPackaged: false, appRoot: root });
const engine = new EngineClient({ ...engineCmd, restart: false });
const quietLog = { info() {}, warn() {}, error() {}, engine() {} };
const stacks = [];
const python = (code, ...args) => {
  const r = spawnSync(engineCmd.command, ['-c', code, ...args], { cwd: engineCmd.cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
};

const MODEL_PY = ['import sys', 'sys.path.insert(0, "tests")', 'import onnx_min', 'onnx_min.nearest_upscaler(sys.argv[1])'].join('\n');
const PHOTO_PY = [
  // a picture: wall colour, a face-coloured oval; argv: out, width, height
  'import sys, numpy as np, cv2',
  'w, h = int(sys.argv[2]), int(sys.argv[3])',
  'rng = np.random.default_rng(5)',
  'im = np.zeros((h, w, 3), np.uint8); im[:] = (235, 235, 235)',
  'cv2.ellipse(im, (w // 2, h // 2), (w // 4, h // 3), 0, 0, 360, (205, 160, 130), -1, cv2.LINE_AA)',
  'im = np.clip(im.astype(np.int16) + rng.integers(-6, 7, im.shape), 0, 255).astype(np.uint8)',
  'cv2.imwrite(sys.argv[1], im[:, :, ::-1], [cv2.IMWRITE_JPEG_QUALITY, 95])',
].join('\n');
const CUTOUT_PY = [
  // the cut-out a finished photo has: the picture plus an alpha that keeps the oval
  'import sys, numpy as np, cv2',
  'w, h = int(sys.argv[2]), int(sys.argv[3])',
  'im = np.zeros((h, w, 3), np.uint8); im[:] = (130, 160, 205)',
  'a = np.zeros((h, w), np.uint8); cv2.ellipse(a, (w // 2, h // 2), (w // 3, h // 2 - 2), 0, 0, 360, 255, -1, cv2.LINE_AA)',
  'cv2.imwrite(sys.argv[1], np.dstack([im, a]))',
].join('\n');
const size = (file) => {
  const out = python('import sys\nfrom PIL import Image\nwith Image.open(sys.argv[1]) as im: print(im.size[0], im.size[1], im.mode)', file).trim().split(' ');
  return { w: +out[0], h: +out[1], mode: out[2] };
};

const modelFile = path.join(tmp, 'nearest.onnx');
let upscaleModel; // what the manager would hand out: {id,name,path,kind,variant}

async function makeStack(name, { engineImpl = engine, model = upscaleModel, bigAllowed = true, pref } = {}) {
  const dir = path.join(tmp, name);
  const bus = new EventEmitter();
  const settings = new Settings(path.join(dir, 'settings.json'));
  if (pref) settings.set('enhance.model', pref);
  const paths = new LibraryPaths(path.join(dir, 'library'));
  const db = await openDatabase(path.join(paths.root, 'ephotography.db'), { preferNative: false });
  const library = new Library({ db, paths, engine: engineImpl, settings, models: { resolve: () => null, list: () => [] }, profiles: null, specs: specs.specs, papers: papers.papers, bus, log: quietLog });
  const models = {
    list: () => [{ ...registry.upscale[0], role: 'upscale', installed: !!model }],
    resolveUpscale: () => (model ? { model, why: null, note: null } : { model: null, why: 'No upscaling model is downloaded yet.', note: null }),
  };
  const events = [];
  bus.on('enhance:progress', (e) => events.push(e));
  const enhance = new EnhanceService({ engine: engineImpl, settings, models, library, paths, bus, log: quietLog, getHardware: () => ({ tier: 'A', caps: { enhanceBig: bigAllowed } }) });
  const stack = { dir, bus, settings, paths, db, library, enhance, events };
  stacks.push(stack);
  return stack;
}

/** A finished photo (status done, cut-out and work picture present) at the given size entry. */
async function finishedPhoto(S, specId, { customer = 'Asha' } = {}) {
  const src = path.join(tmp, `src-${Math.random().toString(36).slice(2)}.jpg`);
  python(PHOTO_PY, src, '640', '480');
  const imp = await S.library.importFiles([src], S.library.createFolder('E'));
  const id = imp.ids[0];
  S.library.saveEdit(id, { specId });
  S.db.run("UPDATE photos SET status='done', customer=@c WHERE id=@id", { id, c: customer });
  fs.mkdirSync(S.paths.photoDir(id), { recursive: true });
  python(PHOTO_PY, S.paths.photoFile(id, 'work.jpg'), '640', '480');
  python(CUTOUT_PY, S.paths.photoFile(id, 'cutout.png'), '640', '480');
  return id;
}

const scratchLeft = (S) => fs.readdirSync(S.paths.tmp('')).filter((n) => n.startsWith('enhance-') && n !== 'enhance-preview');
const picture = (name, w, h) => {
  const f = path.join(tmp, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  python(PHOTO_PY, f, String(w), String(h));
  return f;
};

before(async () => {
  python(MODEL_PY, modelFile);
  upscaleModel = { id: 'test-up', name: 'Test upscaler', path: modelFile, kind: 'srvgg', variant: 'small' };
  await engine.start();
});

after(async () => {
  await engine.stop();
  for (const s of stacks) {
    try {
      s.db.close?.();
    } catch {
      /* already closed */
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const fakeEngine = (impl) => ({
  call: (method, params, opts) => {
    let cancel = () => {};
    const p = new Promise((resolve, reject) => {
      cancel = () => reject(Object.assign(new Error('cancelled'), { code: -32800 }));
      impl(method, params, opts, resolve, reject);
    });
    p.cancel = () => cancel();
    return p;
  },
});

test('the model manager picks the model by the setting, by what is downloaded and by what this PC may run', () => {
  const dir = path.join(tmp, 'models-pick');
  fs.mkdirSync(dir, { recursive: true });
  const mm = new ModelManager({ dir, registry, engine: null, bus: new EventEmitter(), settings: new Settings(path.join(dir, 's.json')), log: quietLog });
  const [small, big] = [registry.upscale.find((m) => m.variant === 'small'), registry.upscale.find((m) => m.variant === 'large')];
  const put = (m) => fs.writeFileSync(path.join(dir, m.file), Buffer.alloc(2 * 1024 * 1024));
  assert.equal(mm.resolveUpscale('auto', true).model, null);
  assert.match(mm.resolveUpscale('auto', true).why, /No upscaling model/);
  put(small);
  let c = mm.resolveUpscale('auto', true);
  assert.equal(c.model.id, small.id);
  assert.equal(c.model.kind, small.kind);
  assert.equal(c.model.path, path.join(dir, small.file));
  put(big);
  assert.equal(mm.resolveUpscale('auto', true).model.id, big.id, 'a strong PC takes the large model');
  c = mm.resolveUpscale('auto', false);
  assert.equal(c.model.id, small.id, 'a basic PC keeps the small one');
  assert.match(c.note, /class A and B/);
  assert.equal(mm.resolveUpscale('small', true).model.id, small.id);
  assert.equal(mm.resolveUpscale('big', true).model.id, big.id);
  assert.match(mm.resolveUpscale('big', false).why, /class A and B/);
  // an upscaler is never a background-removal model
  assert.equal(mm.resolve(small.id), null);
  assert.equal(mm.resolve(big.id), null);
});

test('status says which model will be used and why not, and how this PC is classed', async () => {
  const S = await makeStack('status');
  const s = S.enhance.status();
  assert.equal(s.model.id, 'test-up');
  assert.equal(s.model.variant, 'small');
  assert.equal(s.why, null);
  assert.equal(s.tier, 'A');
  assert.equal(s.bigAllowed, true);
  assert.equal(s.busy, false);
  assert.deepEqual(s.targets.map((t) => t.id), ['2x', '2k', '4k']);
  assert.equal(s.target, '2k');
  assert.equal(s.format, 'jpg');
  assert.equal(s.models.length, 1);
  const none = await makeStack('status-none', { model: null });
  const n = none.enhance.status();
  assert.equal(n.model, null);
  assert.match(n.why, /No upscaling model/);
  const basic = await makeStack('status-basic', { bigAllowed: false });
  assert.equal(basic.enhance.status().bigAllowed, false);
  const unknown = await makeStack('status-unknown');
  unknown.enhance.getHardware = () => null;
  assert.equal(unknown.enhance.status().bigAllowed, true, 'until the engine reports, the engine itself refuses what cannot run');
  assert.equal(unknown.enhance.status().tier, null);
});

test('ID photos are locked: the reason names the size, nothing is made, nothing is left behind', async () => {
  const S = await makeStack('lock');
  const idSpec = specs.specs[0];
  const id = await finishedPhoto(S, idSpec.id);
  const d = S.enhance.describe({ photoId: id });
  assert.equal(d.locked, true);
  assert.match(d.error, new RegExp(idSpec.name.replace(/[()]/g, '.')));
  assert.match(d.error, /ID photos/);
  const p = await S.enhance.plan({ photoId: id }, '2k');
  assert.equal(p.ok, false);
  assert.equal(p.locked, true);
  const dest = path.join(tmp, 'locked.jpg');
  const r = await S.enhance.run({ items: [{ photoId: id }], target: '2k', dest: { file: dest } });
  assert.equal(r.results[0].status, 'locked');
  assert.equal(r.done, 0);
  assert.equal(r.skipped, 1);
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(scratchLeft(S), []);
  // an old custom size (saved before the flag existed) is an ID size too
  const old = S.library.saveCustomSpec({ name: 'Old custom', widthMm: 35, heightMm: 45 });
  const id2 = await finishedPhoto(S, old.id);
  assert.equal(S.enhance.describe({ photoId: id2 }).locked, true);
});

test('a regular-photo size can be enhanced; a photo that is not finished yet says what to do', async () => {
  const S = await makeStack('regular');
  const card = S.library.saveCustomSpec({ name: 'Card', widthMm: 100, heightMm: 150, purpose: 'photo' });
  const id = await finishedPhoto(S, card.id);
  const d = S.enhance.describe({ photoId: id });
  assert.equal(d.ok, true);
  assert.equal(d.name, 'Asha');
  const p = await S.enhance.plan({ photoId: id }, '2k');
  assert.equal(p.ok, true);
  assert.deepEqual([p.srcW, p.srcH, p.outW, p.outH], [1181, 1772, 1365, 2048], 'planned from the size entry at the print DPI, before anything is rendered');
  // a photo whose background has not been removed yet
  const src = path.join(tmp, 'new.jpg');
  python(PHOTO_PY, src, '200', '150');
  const imp = await S.library.importFiles([src], S.library.createFolder('N'));
  S.library.saveEdit(imp.ids[0], { specId: card.id });
  const raw = S.enhance.describe({ photoId: imp.ids[0] });
  assert.equal(raw.ok, false);
  assert.match(raw.error, /Remove the background first/);
  assert.equal(S.enhance.describe({ photoId: 'nope' }).ok, false);
});

test('a library photo is composed fresh at the print DPI, enlarged, and saved where the person chose; the library is untouched', async () => {
  const S = await makeStack('libphoto');
  S.settings.set('print.dpi', 300);
  const card = S.library.saveCustomSpec({ name: 'Card', widthMm: 100, heightMm: 150, purpose: 'photo' });
  const id = await finishedPhoto(S, card.id);
  const listing = () => fs.readdirSync(S.paths.photoDir(id)).sort();
  const before = listing();
  const dest = path.join(tmp, 'libphoto-out', 'Asha 2K.jpg');
  const r = await S.enhance.run({ items: [{ photoId: id }], target: '2k', dest: { file: dest } });
  assert.equal(r.results[0].status, 'done', JSON.stringify(r.results));
  assert.deepEqual(size(dest), { w: 1365, h: 2048, mode: 'RGB' });
  assert.equal(r.results[0].output, dest);
  assert.match(r.results[0].message, /1181 × 1772 → 1365 × 2048/);
  assert.deepEqual(listing(), before, 'nothing is added to or removed from the photo in the library');
  assert.equal(S.library.photo(id).status, 'done');
  assert.deepEqual(scratchLeft(S), []);
  assert.ok(S.events.some((e) => e.phase === 'enhancing' && e.name === 'Asha'));
  assert.equal(S.events.at(-1).phase, 'done');
});

test('a file from disk: PNG in, PNG out with its transparency; a result is never written over the source', async () => {
  const S = await makeStack('file');
  const src = path.join(tmp, 'cut.png');
  python(CUTOUT_PY, src, '120', '90');
  const dest = path.join(tmp, 'cut 2x.png');
  const r = await S.enhance.run({ items: [{ path: src }], target: '2x', format: 'png', dest: { file: dest } });
  assert.equal(r.results[0].status, 'done', JSON.stringify(r.results));
  assert.deepEqual(size(dest), { w: 240, h: 180, mode: 'RGBA' });
  assert.deepEqual(size(src), { w: 120, h: 90, mode: 'RGBA' }, 'the source is as it was');
});

test('several items go to a folder with names that do not overwrite; locked, too-big-already and missing ones are reported, not fatal', async () => {
  const S = await makeStack('many');
  const locked = await finishedPhoto(S, specs.specs[0].id);
  const a1 = picture('many/a.jpg', 100, 100);
  const a2 = picture('many2/a.jpg', 120, 80);
  const wide = picture('wide.jpg', 2100, 60);
  const items = [{ photoId: locked }, { path: a1 }, { path: a2 }, { path: wide }, { path: path.join(tmp, 'gone.jpg') }];
  const dir = path.join(tmp, 'many-out');
  const r = await S.enhance.run({ items, target: '2k', dest: { dir } });
  assert.deepEqual(r.results.map((x) => x.status), ['locked', 'done', 'done', 'skipped', 'failed']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a 2K (2).jpg', 'a 2K.jpg']);
  assert.equal(size(path.join(dir, 'a 2K.jpg')).w, 2048);
  assert.deepEqual([r.done, r.skipped, r.failed], [2, 2, 1]);
  assert.match(r.results[3].message, /2100/);
  assert.match(r.results[4].message, /not there any more/);
  assert.deepEqual(scratchLeft(S), []);
});

test('a picture that is too big for the sizes allowed is a plain message and the run goes on', async () => {
  const S = await makeStack('toobig');
  const huge = picture('huge.jpg', 4300, 60);
  const fine = picture('fine.jpg', 100, 100);
  const dir = path.join(tmp, 'toobig-out');
  const r = await S.enhance.run({ items: [{ path: huge }, { path: fine }], target: '2x', dest: { dir } });
  assert.deepEqual(r.results.map((x) => x.status), ['failed', 'done']);
  assert.equal(r.results[0].code, 'too-big');
  assert.match(r.results[0].message, /8192/);
  assert.equal(S.enhance.status().busy, false);
});

test('plan reports the size and the memory the engine expects for a file', async () => {
  const S = await makeStack('plan');
  const f = picture('plan.jpg', 800, 600);
  const p = await S.enhance.plan({ path: f }, '2k');
  assert.equal(p.ok, true);
  assert.deepEqual([p.srcW, p.srcH, p.outW, p.outH], [800, 600, 2048, 1536]);
  assert.equal(p.noop, false);
  assert.ok(p.needGiB > 0 && p.tile >= 64);
  assert.equal(typeof p.fits, 'boolean');
  const big = await S.enhance.plan({ path: picture('plan-big.jpg', 2100, 80) }, '2k');
  assert.equal(big.noop, true);
  const missing = await S.enhance.plan({ path: path.join(tmp, 'nope.jpg') }, '2k');
  assert.equal(missing.ok, false);
  const txt = path.join(tmp, 'x.txt');
  fs.writeFileSync(txt, 'hello');
  assert.match((await S.enhance.plan({ path: txt }, '2k')).error, /not a picture file/);
});

test('the preview gives a before and an after the screen can load, of the same size', async () => {
  const S = await makeStack('preview');
  const f = picture('pv.jpg', 400, 300);
  const r = await S.enhance.preview({ path: f }, { target: '2x', x: 0.5, y: 0.4 });
  assert.equal(r.noop, false);
  const file = (u) => S.paths.abs(decodeURIComponent(u.replace('ephoto://lib/', '').split('?')[0]));
  const b = size(file(r.before));
  const a = size(file(r.after));
  assert.deepEqual([b.w, b.h], [a.w, a.h]);
  assert.equal(a.w, r.width);
  assert.equal(r.scale, 2);
  assert.equal(r.model, 'Test upscaler');
  assert.deepEqual(scratchLeft(S), [], 'the working folder of the call is gone; only the kept crops remain');
  assert.equal(fs.existsSync(file(r.after)), true, 'the pictures outlive the call, for the screen to show');
  const big = await S.enhance.preview({ path: picture('pv-big.jpg', 2100, 80) }, { target: '2k' });
  assert.equal(big.noop, true);
  assert.match(big.reason, /2100/);
  await assert.rejects(S.enhance.preview({ path: path.join(tmp, 'nope.jpg') }, { target: '2k' }), /not there/);
});


test('cancel stops the current item, skips the rest, and leaves nothing behind', async () => {
  let started;
  const running = new Promise((res) => { started = res; });
  const fake = fakeEngine((method, params, opts, resolve) => {
    if (method === 'enhance.run') started();
    else resolve({}); // never reached for plan
  });
  const S = await makeStack('cancel', { engineImpl: fake });
  const items = [{ path: picture('c1.jpg', 100, 100) }, { path: picture('c2.jpg', 100, 100) }, { path: picture('c3.jpg', 100, 100) }];
  const run = S.enhance.run({ items, target: '2x', dest: { dir: path.join(tmp, 'cancel-out') } });
  await running;
  assert.equal(S.enhance.status().busy, true);
  await assert.rejects(S.enhance.run({ items, target: '2x', dest: { dir: tmp } }), /already running/);
  assert.equal(S.enhance.cancel(), true);
  const r = await run;
  assert.deepEqual(r.results.map((x) => x.status), ['cancelled', 'cancelled', 'cancelled']);
  assert.equal(r.cancelled, true);
  assert.equal(r.done, 0);
  assert.equal(S.enhance.cancel(), false, 'nothing to cancel any more');
  assert.equal(S.enhance.status().busy, false);
  assert.deepEqual(scratchLeft(S), []);
});

test('an engine error on one item is reported with its code and the next item still runs', async () => {
  let n = 0;
  const fake = fakeEngine((method, params, opts, resolve, reject) => {
    n += 1;
    if (n === 1) reject(Object.assign(new Error('This size needs about 9 GB of free memory.'), { data: { code: 'not-enough-memory' } }));
    else {
      fs.writeFileSync(params.output, 'x');
      resolve({ noop: false, width: 10, height: 10, srcWidth: 5, srcHeight: 5, seconds: 0.1 });
    }
  });
  const S = await makeStack('failure', { engineImpl: fake });
  const dir = path.join(tmp, 'failure-out');
  const r = await S.enhance.run({ items: [{ path: picture('f1.jpg', 100, 100) }, { path: picture('f2.jpg', 100, 100) }], target: '2x', dest: { dir } });
  assert.deepEqual(r.results.map((x) => x.status), ['failed', 'done']);
  assert.equal(r.results[0].code, 'not-enough-memory');
  assert.match(r.results[0].message, /free memory/);
  assert.equal(r.failed, 1);
  assert.equal(S.enhance.status().busy, false, 'a failure does not leave the tool stuck');
  assert.deepEqual(scratchLeft(S), []);
});

test('bad requests are refused before anything starts', async () => {
  const S = await makeStack('bad');
  const f = picture('b.jpg', 100, 100);
  await assert.rejects(S.enhance.run({ items: [], target: '2k', dest: { dir: tmp } }), /at least one/);
  await assert.rejects(S.enhance.run({ items: [{ path: f }], target: '8k', dest: { dir: tmp } }), /Choose a size/);
  await assert.rejects(S.enhance.run({ items: [{ path: f }], target: '2k' }), /where to save/);
  assert.equal(S.enhance.status().busy, false);
});

test('sweep removes old scratch folders and leaves recent ones and other files alone', async () => {
  const S = await makeStack('sweep');
  const old = S.paths.tmp('enhance-old');
  const fresh = S.paths.tmp('enhance-fresh');
  const other = S.paths.tmp('colour-x');
  for (const d of [old, fresh, other]) fs.mkdirSync(d, { recursive: true });
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(old, past, past);
  fs.utimesSync(other, past, past);
  S.enhance.sweep();
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(other), true, 'only its own folders');
});

// ------------------------------------------------- fixes after the independent review of 2.7.0
const okEngine = (seen = []) =>
  fakeEngine((method, params, opts, resolve) => {
    if (method === 'enhance.run') {
      seen.push({ output: params.output, siblings: fs.readdirSync(path.dirname(params.output)) });
      fs.writeFileSync(params.output, 'x');
      resolve({ noop: false, width: 10, height: 10, srcWidth: 5, srcHeight: 5, seconds: 0.1 });
    } else resolve({});
  });

test('a scratch folder that cannot be made is an error message, not a tool that says "already running" for ever', async () => {
  const S = await makeStack('stuck', { engineImpl: okEngine() });
  const real = S.paths.tmp;
  S.paths.tmp = () => { throw new Error('ENOTDIR: the temp folder is not there'); };
  await assert.rejects(S.enhance.run({ items: [{ path: picture('s1.jpg', 50, 50) }], target: '2x', dest: { dir: tmp } }), /ENOTDIR/);
  assert.equal(S.enhance.status().busy, false);
  S.paths.tmp = real;
  const r = await S.enhance.run({ items: [{ path: picture('s2.jpg', 50, 50) }], target: '2x', dest: { dir: path.join(tmp, 'stuck-out') } });
  assert.equal(r.results[0].status, 'done', 'and the next run works');
});

test('a clean-up that fails (a file another program holds) does not throw away the outcome of the run', async () => {
  const S = await makeStack('rmfail', { engineImpl: okEngine() });
  const realRm = fs.rmSync;
  fs.rmSync = (p, o) => { if (String(p).includes('enhance-')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return realRm(p, o); };
  let r;
  try {
    r = await S.enhance.run({ items: [{ path: picture('r1.jpg', 50, 50) }], target: '2x', dest: { dir: path.join(tmp, 'rmfail-out') } });
  } finally {
    fs.rmSync = realRm;
  }
  assert.equal(r.results[0].status, 'done');
  assert.equal(r.done, 1);
  assert.equal(S.enhance.status().busy, false);
  for (const n of scratchLeft(S)) realRm(S.paths.tmp(n), { recursive: true, force: true });
});

test('scratch files go one item at a time: a long batch does not keep every enlarged result on the system drive', async () => {
  const seen = [];
  const S = await makeStack('perItem', { engineImpl: okEngine(seen) });
  const items = [1, 2, 3].map((i) => ({ path: picture(`p${i}.jpg`, 50, 50) }));
  const r = await S.enhance.run({ items, target: '2x', dest: { dir: path.join(tmp, 'perItem-out') } });
  assert.equal(r.done, 3);
  assert.deepEqual(seen[2].siblings, [], 'when the third starts, nothing of the first two is left');
  assert.deepEqual(scratchLeft(S), []);
});

test('Stop while a library photo is still being prepared ends the run before the engine is asked', async () => {
  const seen = [];
  const S = await makeStack('stopPrep');
  const card = S.library.saveCustomSpec({ name: 'Card', widthMm: 100, heightMm: 150, purpose: 'photo' });
  const id = await finishedPhoto(S, card.id);
  S.enhance.engine = okEngine(seen); // the real engine made the photo; from here on the engine is a stand-in that records calls
  const realSource = S.enhance._source.bind(S.enhance);
  S.enhance._source = async (...a) => {
    const f = await realSource(...a);
    S.enhance.cancel(); // the person pressed Stop during the export
    return f;
  };
  const dest = path.join(tmp, 'stopPrep.jpg');
  const r = await S.enhance.run({ items: [{ photoId: id }], target: '2k', dest: { file: dest } });
  assert.equal(r.results[0].status, 'cancelled');
  assert.equal(seen.length, 0, 'no enlarging was started');
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(scratchLeft(S), []);
});

test('a result is never saved over the picture it came from, and no half-written file is left beside a result', async () => {
  const S = await makeStack('overwrite', { engineImpl: okEngine() });
  const src = picture('keep.jpg', 60, 60);
  const before = fs.readFileSync(src);
  const r = await S.enhance.run({ items: [{ path: src }], target: '2x', dest: { file: src } });
  assert.equal(r.results[0].status, 'failed');
  assert.match(r.results[0].message, /over the original/);
  assert.deepEqual(fs.readFileSync(src), before, 'the original is untouched');
  const outDir = path.join(tmp, 'overwrite-out');
  const r2 = await S.enhance.run({ items: [{ path: src }], target: '2x', dest: { dir: outDir } });
  assert.equal(r2.results[0].status, 'done');
  assert.deepEqual(fs.readdirSync(outDir).filter((n) => n.endsWith('.part')), []);
});

test('a loose copy of a library picture is not a way round the ID lock: library files go in by photo only', async () => {
  const S = await makeStack('libpath');
  const id = await finishedPhoto(S, specs.specs[0].id);
  const inside = S.paths.photoFile(id, 'work.jpg');
  assert.equal(fs.existsSync(inside), true);
  const d = S.enhance.describe({ path: inside });
  assert.equal(d.ok, false);
  assert.match(d.error, /inside the app's library/);
  const p = await S.enhance.plan({ path: inside }, '2k');
  assert.equal(p.ok, false);
  const exported = path.join(S.paths.root, 'exports', 'mine.jpg'); // the person's own exports folder is theirs
  python(PHOTO_PY, exported, '100', '100');
  assert.equal(S.enhance.describe({ path: exported }).ok, true);
});

test('ready() says why a run cannot start before anybody is asked where to save', async () => {
  const S = await makeStack('ready');
  assert.throws(() => S.enhance.ready([]), /at least one/);
  const id = await finishedPhoto(S, specs.specs[0].id);
  assert.throws(() => S.enhance.ready([{ photoId: id }]), /ID photos/);
  assert.doesNotThrow(() => S.enhance.ready([{ path: picture('rd.jpg', 50, 50) }]));
  const none = await makeStack('ready-none', { model: null });
  assert.throws(() => none.enhance.ready([{ path: picture('rd2.jpg', 50, 50) }]), /No upscaling model/);
});

test('sweep at start-up also drops the preview crops of the last session', async () => {
  const S = await makeStack('sweepAll');
  const preview = S.paths.tmp('enhance-preview');
  fs.mkdirSync(preview, { recursive: true });
  fs.writeFileSync(path.join(preview, 'before-1.png'), 'x');
  S.enhance.sweep();
  assert.equal(fs.existsSync(preview), true, 'a normal sweep keeps what is recent');
  S.enhance.sweep({ all: true });
  assert.equal(fs.existsSync(preview), false);
});
// ------------------------------------------------- fixes after the second independent review of 2.7.0
test('the library-folder guard compares names the way the system does: Windows and macOS ignore case, Windows drops a trailing dot', () => {
  assert.equal(topFolder('Photos/x/final.jpg', { caseFold: false, sep: '/' }), 'Photos', 'on Linux "Photos" is another folder');
  assert.equal(topFolder('PHOTOS\\x\\final.jpg', { caseFold: true, sep: '\\' }), 'photos');
  assert.equal(topFolder('photos.\\x.jpg', { caseFold: true, sep: '\\' }), 'photos');
  assert.equal(topFolder('Originals \\x.jpg', { caseFold: true, sep: '\\' }), 'originals');
  assert.equal(topFolder('exports\\mine.jpg', { caseFold: true, sep: '\\' }), 'exports');
});

test('a result that would replace its own source is refused before the engine is asked, and the CPU-thread setting reaches the engine', async () => {
  const calls = [];
  const S = await makeStack('early', {
    engineImpl: fakeEngine((method, params, opts, resolve) => {
      calls.push({ method, params });
      if (method === 'enhance.run') {
        fs.writeFileSync(params.output, 'x');
        resolve({ noop: false, width: 10, height: 10, srcWidth: 5, srcHeight: 5, seconds: 0.1 });
      } else resolve({});
    }),
  });
  S.settings.set('ai.threads', 3);
  const src = picture('same.jpg', 60, 60);
  const r = await S.enhance.run({ items: [{ path: src }], target: '2x', dest: { file: src } });
  assert.equal(r.results[0].status, 'failed');
  assert.match(r.results[0].message, /over the original/);
  assert.equal(calls.filter((c) => c.method === 'enhance.run').length, 0, 'no long work was started');
  const r2 = await S.enhance.run({ items: [{ path: src }], target: '2x', dest: { dir: path.join(tmp, 'early-out') } });
  assert.equal(r2.results[0].status, 'done');
  assert.equal(calls.find((c) => c.method === 'enhance.run').params.threads, 3);
});
