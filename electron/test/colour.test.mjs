// Printer-aware colour (2.6.0), main-process side, against the real Python engine: the profile store, colour-converted
// exports, the ID-photo lock, soft-proof, the test sheet and the paper-white check.
// Run: node --test electron/test/colour.test.mjs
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
import { ColourService } from '../services/colour.js';
import { ProfileStore } from '../services/profiles.js';
import { engineCommand } from '../services/engine.js';
import { EngineClient } from '../services/engine-client.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const J = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const specs = J('shared/specs.json');
const papers = J('shared/papers.json');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-colour-'));
const engineCmd = engineCommand({ isPackaged: false, appRoot: root });
const engine = new EngineClient({ ...engineCmd, restart: false });
const quietLog = { info() {}, warn() {}, error() {}, engine() {} };
const stacks = [];
const python = (code, ...args) => {
  // the engine's own Python (see engine.js), started inside the engine folder so `ephoto_engine` can be imported
  const r = spawnSync(engineCmd.command, ['-c', code, ...args], { cwd: engineCmd.cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
};

// A printer profile with a smaller gamut, a darker tone curve and a warm paper white (made with the engine's own ICC writer).
const PROFILE_PY = [
  'import sys',
  'from ephoto_engine import icc',
  'W = icc.D50',
  'mix = lambda c, k=0.18: tuple(v * (1 - k) + w * k / 3 for v, w in zip(c, W))',
  'klass = sys.argv[2]',
  'data = icc.build_rgb_profile(sys.argv[3], device_class=klass, red=mix(icc.SRGB_RED), green=mix(icc.SRGB_GREEN), blue=mix(icc.SRGB_BLUE), white=(0.93, 0.965, 0.77), curves=[icc.gamma_curve(1.8)])',
  'open(sys.argv[1], "wb").write(data)',
].join('\n');
const PHOTO_PY = [
  // a finished photo: wall colour = argv[2], a face-coloured oval in the middle; sized for the given millimetres at 300 DPI
  'import sys, numpy as np, cv2',
  'w, h = int(sys.argv[3]), int(sys.argv[4])',
  'wall = [int(v) for v in sys.argv[2].split(",")]',
  'im = np.zeros((h, w, 3), np.uint8); im[:] = wall',
  'cv2.ellipse(im, (w // 2, h // 2), (w // 4, h // 3), 0, 0, 360, (205, 160, 130), -1, cv2.LINE_AA)',
  'cv2.imwrite(sys.argv[1], im[:, :, ::-1], [cv2.IMWRITE_JPEG_QUALITY, 95])',
].join('\n');

const makeProfile = (name, klass = 'prtr', description = 'Test printer glossy') => {
  const f = path.join(tmp, name);
  python(PROFILE_PY, f, klass, description);
  return f;
};

async function makeStack(name) {
  const dir = path.join(tmp, name);
  const bus = new EventEmitter();
  const settings = new Settings(path.join(dir, 'settings.json'));
  const paths = new LibraryPaths(path.join(dir, 'library'));
  const db = await openDatabase(path.join(paths.root, 'ephotography.db'), { preferNative: false });
  const profiles = new ProfileStore({ dir: path.join(dir, 'profiles'), engine, bus, log: quietLog });
  const library = new Library({ db, paths, engine, settings, models: { resolve: () => null, list: () => [] }, profiles, specs: specs.specs, papers: papers.papers, bus, log: quietLog });
  const colour = new ColourService({ engine, settings, profiles, library, paths, papers: papers.papers, log: quietLog });
  const stack = { dir, bus, settings, paths, db, profiles, library, colour };
  stacks.push(stack);
  return stack;
}

/** A finished ("done") photo with a final picture, as if it had been processed: no AI model needed. */
async function finishedPhoto(S, { specId, wall = '255,255,255', name = 'Asha' } = {}) {
  const src = path.join(tmp, `src-${Math.random().toString(36).slice(2)}.jpg`);
  python(PHOTO_PY, src, wall, '640', '480');
  const imp = await S.library.importFiles([src], S.library.createFolder('Colour'));
  const id = imp.ids[0];
  S.library.saveEdit(id, { specId });
  S.db.run("UPDATE photos SET status='done', customer=@name WHERE id=@id", { id, name });
  const spec = S.library.spec(specId);
  const dpi = 300;
  const w = Math.round((spec.widthMm / 25.4) * dpi);
  const h = Math.round((spec.heightMm / 25.4) * dpi);
  fs.mkdirSync(S.paths.photoDir(id), { recursive: true });
  python(PHOTO_PY, S.paths.photoFile(id, 'final.jpg'), wall, String(w), String(h));
  S.db.run("INSERT INTO kv(key,value) VALUES(@k,@v) ON CONFLICT(key) DO UPDATE SET value=@v", { k: `finalDpi:${id}`, v: String(dpi) });
  return id;
}

before(async () => { await engine.start(); });
after(async () => {
  await engine.stop();
  for (const s of stacks) {
    try { s.db.close(); } catch { /* already closed */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const hasIcc = (buf) => buf.includes(Buffer.from('ICC_PROFILE'));

test('profile store: import checks the file with the engine, keeps one copy, lists, renames and removes', async () => {
  const S = await makeStack('profiles');
  const file = makeProfile('glossy.icc');

  const a = await S.profiles.importFile(file);
  assert.equal(a.name, 'Test printer glossy', 'the profile\'s own description becomes its name');
  assert.match(a.id, /^[0-9a-f]{16}$/);
  assert.equal(a.colourSpace, 'RGB');
  assert.equal(a.existing, false);
  assert.equal(a.intents.relative, true, 'which rendering intents the profile supports is kept');
  assert.ok(a.paperWhite && a.paperWhite.L > 90, 'and its paper white');
  assert.deepEqual(fs.readFileSync(S.profiles.pathOf(a.id)), fs.readFileSync(file), 'an exact copy is kept');

  fs.rmSync(file); // the original can go: the copy keeps working
  assert.ok(S.profiles.pathOf(a.id));

  const copy = path.join(tmp, 'again.icc');
  fs.writeFileSync(copy, fs.readFileSync(S.profiles.pathOf(a.id)));
  const b = await S.profiles.importFile(copy);
  assert.equal(b.existing, true, 'the same profile twice is stored once');
  assert.equal(S.profiles.list().length, 1);

  const r = S.profiles.rename(a.id, '  Epson   L3250 glossy  ');
  assert.equal(r.name, 'Epson L3250 glossy');
  assert.equal(S.profiles.get(a.id).name, 'Epson L3250 glossy');

  fs.rmSync(S.profiles.pathOf(a.id)); // deleted by hand behind the app's back
  assert.equal(S.profiles.get(a.id).missing, true);
  assert.equal(S.profiles.pathOf(a.id), null, 'a missing file is not offered to the engine');

  assert.equal(S.profiles.remove(a.id), true);
  assert.equal(S.profiles.list().length, 0);
  assert.equal(S.profiles.remove(a.id), false);
});

test('profile store: files that are not usable printer profiles are refused with the engine\'s own message', async () => {
  const S = await makeStack('profiles-bad');
  const junk = path.join(tmp, 'junk.icc');
  fs.writeFileSync(junk, 'this is not a colour profile at all');
  await assert.rejects(S.profiles.importFile(junk), (e) => /not an ICC colour profile/.test(e.message) && e.data?.code === 'not-icc');
  await assert.rejects(S.profiles.importFile(path.join(tmp, 'no-such-file.icc')), (e) => e.data?.code === 'unreadable');
  const scanner = makeProfile('scanner.icc', 'scnr', 'A scanner');
  await assert.rejects(S.profiles.importFile(scanner), (e) => /not a printer profile/.test(e.message) && e.data?.code === 'wrong-class');
  assert.equal(S.profiles.list().length, 0, 'nothing was stored');
  assert.equal(fs.existsSync(path.join(S.dir, 'profiles')) ? fs.readdirSync(path.join(S.dir, 'profiles')).filter((f) => f.endsWith('.icc')).length : 0, 0);
});

test('profile store: a monitor profile is accepted with a warning (some labs and papers ship those)', async () => {
  const S = await makeStack('profiles-mntr');
  const e = await S.profiles.importFile(makeProfile('monitor.icc', 'mntr', 'Looks like a monitor'));
  assert.ok(e.warning, 'the engine warns that this is not a printer profile');
});

test('profile store survives a damaged manifest', async () => {
  const S = await makeStack('profiles-damaged');
  fs.mkdirSync(path.join(S.dir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(S.dir, 'profiles', 'profiles.json'), '{ not json');
  assert.deepEqual(S.profiles.list(), []);
  const e = await S.profiles.importFile(makeProfile('after-damage.icc'));
  assert.equal(S.profiles.list().length, 1);
  assert.equal(S.profiles.list()[0].id, e.id);
});

test('custom sizes are ID photos unless marked as a regular photo', async () => {
  const S = await makeStack('purpose');
  const old = S.library.saveCustomSpec({ name: 'School card', widthMm: 30, heightMm: 40 });
  assert.equal(old.purpose, 'id');
  const photo = S.library.saveCustomSpec({ name: 'Wallet', widthMm: 50.8, heightMm: 76.2, purpose: 'photo' });
  assert.equal(photo.purpose, 'photo');
  assert.equal(S.library.spec(photo.id).purpose, 'photo');
  assert.equal(S.library.saveCustomSpec({ ...photo, purpose: 'banana' }).purpose, 'id', 'anything but "photo" is an ID photo');
  assert.ok(S.library.allSpecs().filter((s) => !s.custom).every((s) => s.purpose !== 'photo'), 'no built-in size is a regular photo');
});

test('sheet colour: off by default; the ID-photo lock; clear errors', async () => {
  const S = await makeStack('lock');
  const wallet = S.library.saveCustomSpec({ id: 'wallet', name: 'Wallet', widthMm: 50.8, heightMm: 76.2, purpose: 'photo' });
  const idPhoto = await finishedPhoto(S, { specId: 'in-passport' });
  const regular = await finishedPhoto(S, { specId: wallet.id });
  const regularSheet = S.library.saveSheet({ name: 'Regular', paperId: '4x6', items: [{ photoId: regular, copies: 2 }] });
  const idSheet = S.library.saveSheet({ name: 'ID', paperId: '4x6', items: [{ photoId: idPhoto, copies: 2 }] });
  const mixed = S.library.saveSheet({ name: 'Mixed', paperId: '4x6', items: [{ photoId: regular, copies: 1 }, { photoId: idPhoto, copies: 1 }] });

  assert.equal(S.library.sheetColour(regularSheet.id).applied, false, 'nothing changes until the user chooses');
  assert.equal(S.library.sheetColour(regularSheet.id).mode, 'off');

  S.settings.setMany({ 'print.colourMode': 'srgb' });
  const srgb = S.library.sheetColour(regularSheet.id);
  assert.equal(srgb.applied, true);
  assert.deepEqual(srgb.cfg, { adjust: {} });
  assert.equal(S.library.sheetColour(idSheet.id).locked, true);
  assert.equal(S.library.sheetColour(idSheet.id).applied, false);
  assert.match(S.library.sheetColour(idSheet.id).reason, /ID photos/);
  assert.equal(S.library.sheetColour(mixed.id).locked, true, 'one ID photo locks the whole sheet');
  assert.equal(S.library.sheetColour(idSheet.id).cfg, null, 'the engine is never given colour settings for an ID sheet');

  S.settings.setMany({ 'print.colourMode': 'profile' });
  const none = S.library.sheetColour(regularSheet.id);
  assert.equal(none.applied, false);
  assert.match(none.error, /No printer profile is chosen/);
  assert.equal(S.library.sheetColour(idSheet.id).error, null, 'an ID sheet is locked before it is asked for a profile');

  const entry = await S.profiles.importFile(makeProfile('lock.icc'));
  S.settings.setMany({ 'print.colourProfile': entry.id, 'print.colourIntent': 'perceptual', 'print.colourBrightness': 5 });
  const withProfile = S.library.sheetColour(regularSheet.id);
  assert.equal(withProfile.applied, true);
  assert.equal(withProfile.cfg.profile, S.profiles.pathOf(entry.id));
  assert.equal(withProfile.cfg.intent, 'perceptual');
  assert.equal(withProfile.cfg.adjust.brightness, 5);
  assert.match(withProfile.label, /Test printer glossy/);

  fs.rmSync(S.profiles.pathOf(entry.id));
  assert.match(S.library.sheetColour(regularSheet.id).error, /not available any more/);
});

test('colour exports: converted for the profile and tagged; the plain sheet and the ID lock are untouched', async () => {
  const S = await makeStack('export');
  const wallet = S.library.saveCustomSpec({ id: 'wallet', name: 'Wallet', widthMm: 50.8, heightMm: 76.2, purpose: 'photo' });
  const regular = await finishedPhoto(S, { specId: wallet.id });
  const idPhoto = await finishedPhoto(S, { specId: 'in-passport' });
  const sheet = S.library.saveSheet({ name: 'Colour order', paperId: '4x6', items: [{ photoId: regular, copies: 2 }] });
  const idSheet = S.library.saveSheet({ name: 'ID order', paperId: '4x6', items: [{ photoId: idPhoto, copies: 4 }] });
  const entry = await S.profiles.importFile(makeProfile('export.icc'));
  const profileBytes = fs.readFileSync(S.profiles.pathOf(entry.id));
  S.settings.setMany({ 'print.colourMode': 'profile', 'print.colourProfile': entry.id });

  // the library's own copy (preview and the Print button) stays plain sRGB with colour settings on
  const plain = await S.library.renderSheet(sheet.id);
  const plainJpg = fs.readFileSync(S.paths.abs(plain.files.pages[0]));
  assert.equal(hasIcc(plainJpg), false, 'the sheet the Print button prints is not tagged or converted');
  assert.equal(hasIcc(fs.readFileSync(S.paths.abs(plain.files.pdf))), false);

  const pdf = await S.library.renderSheetColour(sheet.id, 'pdf');
  assert.ok(pdf && fs.existsSync(pdf.pdf));
  const pdfBytes = fs.readFileSync(pdf.pdf);
  assert.ok(pdfBytes.includes(Buffer.from('/ICCBased')), 'the PDF carries the profile');
  assert.ok(pdf.colour.applied && pdf.colour.engine.profileEmbedded);
  assert.equal(pdf.colour.cfg, undefined, 'no engine dictionary leaks into the result');
  assert.equal(pdf.colour.engine.mode, 'profile');
  assert.ok(pdf.colour.engine.whiteSendsAs.every((v) => v >= 250), 'paper white still sends (almost) no ink');
  fs.rmSync(pdf.dir, { recursive: true, force: true });

  const jpg = await S.library.renderSheetColour(sheet.id, 'jpg');
  const jpgBytes = fs.readFileSync(jpg.files[0]);
  assert.ok(jpgBytes.includes(profileBytes), 'the JPEG embeds the exact printer profile');
  assert.equal(jpgBytes.equals(plainJpg), false, 'and the pixels are converted');
  assert.equal(jpg.pdf, null);
  fs.rmSync(jpg.dir, { recursive: true, force: true });

  // after the exports the library holds nothing extra
  assert.equal(fs.readdirSync(S.paths.tmp('')).filter((n) => n.startsWith('sheet-colour-')).length, 0);

  // ID sheet: colour settings are never applied
  assert.equal(await S.library.renderSheetColour(idSheet.id, 'pdf'), null);

  // lab route: the file is tagged sRGB and the pixels do not change
  S.settings.setMany({ 'print.colourMode': 'srgb' });
  const lab = await S.library.renderSheetColour(sheet.id, 'jpg');
  assert.ok(hasIcc(fs.readFileSync(lab.files[0])));
  assert.equal(lab.colour.engine.mode, 'srgb');
  fs.rmSync(lab.dir, { recursive: true, force: true });

  // a profile that disappeared stops the export with a clear message instead of exporting something else
  S.settings.setMany({ 'print.colourMode': 'profile' });
  fs.rmSync(S.profiles.pathOf(entry.id));
  await assert.rejects(S.library.renderSheetColour(sheet.id, 'pdf'), /not available any more/);
  assert.equal(fs.readdirSync(S.paths.tmp('')).filter((n) => n.startsWith('sheet-colour-')).length, 0, 'nothing is left behind');
});

test('colour settings off: the export is the plain sheet (renderSheetColour has nothing to do)', async () => {
  const S = await makeStack('export-off');
  const wallet = S.library.saveCustomSpec({ id: 'wallet', name: 'Wallet', widthMm: 50.8, heightMm: 76.2, purpose: 'photo' });
  const regular = await finishedPhoto(S, { specId: wallet.id });
  const sheet = S.library.saveSheet({ name: 'Plain', paperId: '4x6', items: [{ photoId: regular, copies: 2 }] });
  assert.equal(await S.library.renderSheetColour(sheet.id, 'pdf'), null);
});

test('removing the chosen profile switches the colour option off', async () => {
  const S = await makeStack('remove');
  const e = await S.profiles.importFile(makeProfile('remove.icc'));
  S.colour.applyPreset('profile');
  S.settings.set('print.colourProfile', e.id);
  assert.equal(S.settings.get('print.colourMode'), 'profile');
  assert.equal(S.colour.removeProfile(e.id), true);
  assert.equal(S.settings.get('print.colourProfile'), '');
  assert.equal(S.settings.get('print.colourMode'), 'off');
  assert.equal(S.settings.get('print.colourPreset'), 'off');

  // removing a profile that is not the chosen one changes no choice
  const other = await S.profiles.importFile(makeProfile('other.icc', 'prtr', 'Other'));
  S.colour.applyPreset('inktank-glossy');
  assert.equal(S.colour.removeProfile(other.id), true);
  assert.equal(S.settings.get('print.colourMode'), 'trim');
  assert.throws(() => S.colour.applyPreset('does-not-exist'), /Unknown preset/);
});

test('presets fill every colour setting and keep the chosen profile', async () => {
  const S = await makeStack('presets');
  S.settings.set('print.colourProfile', 'abcdef0123456789');
  S.colour.applyPreset('inktank-matte');
  assert.equal(S.settings.get('print.colourMode'), 'trim');
  assert.equal(S.settings.get('print.colourPreset'), 'inktank-matte');
  assert.ok(S.settings.get('print.colourContrast') > 0);
  assert.equal(S.settings.get('print.colourProfile'), 'abcdef0123456789', 'choosing a preset keeps the imported profile chosen');
  S.colour.applyPreset('lab');
  assert.equal(S.settings.get('print.colourMode'), 'srgb');
  assert.equal(S.settings.get('print.colourBrightness'), 0, 'old trim values do not linger');
});

test('soft-proof: a picture in the scratch folder, for the chart or a photo, with the current settings', async () => {
  const S = await makeStack('softproof');
  const entry = await S.profiles.importFile(makeProfile('proof.icc'));
  S.colour.applyPreset('profile');
  S.settings.set('print.colourProfile', entry.id);

  const chart = await S.colour.softproof({ chart: true });
  assert.equal(chart.mode, 'profile');
  assert.equal(chart.source, 'chart');
  assert.match(chart.url, /^ephoto:\/\/lib\/tmp\/colour-proof-\d+\/proof\.jpg\?v=\d+$/);
  assert.ok(fs.existsSync(path.join(S.paths.root, chart.url.replace('ephoto://lib/', '').split('?')[0])));
  assert.ok(chart.width > 100 && chart.height > 100 && Math.max(chart.width, chart.height) <= 1400);

  const wallet = S.library.saveCustomSpec({ id: 'wallet', name: 'Wallet', widthMm: 50.8, heightMm: 76.2, purpose: 'photo' });
  const id = await finishedPhoto(S, { specId: wallet.id });
  const photo = await S.colour.softproof({ photoId: id, simulatePaper: true });
  assert.equal(photo.source, 'photo');
  assert.equal(photo.simulatePaper, true);

  const unprocessed = path.join(tmp, 'x.jpg');
  python(PHOTO_PY, unprocessed, '255,255,255', '100', '100');
  const imp = await S.library.importFiles([unprocessed], null);
  await assert.rejects(S.colour.softproof({ photoId: imp.ids[0] }), /Process this photo first/);

  S.settings.set('print.colourMode', 'off');
  const off = await S.colour.softproof({ chart: true });
  assert.equal(off.mode, 'off', 'with nothing chosen the proof shows the picture as it is');

  // old scratch files are swept
  const old = S.paths.tmp('colour-proof-1');
  fs.mkdirSync(old, { recursive: true });
  fs.utimesSync(old, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
  S.colour.sweep();
  assert.equal(fs.existsSync(old), false);
});

test('colour test sheet: PDF/PNG in the scratch folder, converted for the profile, portrait paper', async () => {
  const S = await makeStack('testsheet');
  const entry = await S.profiles.importFile(makeProfile('chart.icc'));
  S.colour.applyPreset('profile');
  S.settings.set('print.colourProfile', entry.id);

  const pdf = await S.colour.testSheet({ paperId: '4x6', dpi: 300, format: 'pdf' });
  const bytes = fs.readFileSync(pdf.file);
  assert.ok(bytes.subarray(0, 5).toString() === '%PDF-' && bytes.includes(Buffer.from('/ICCBased')));
  assert.equal(pdf.colour.mode, 'profile');
  assert.equal(pdf.paper.id, '4x6');
  fs.rmSync(pdf.dir, { recursive: true, force: true });

  const png = await S.colour.testSheet({ paperId: 'a4', format: 'png' });
  assert.ok(png.file.endsWith('.png') && fs.statSync(png.file).size > 5000);
  fs.rmSync(png.dir, { recursive: true, force: true });

  S.settings.set('print.colourMode', 'off');
  const plain = await S.colour.testSheet({ paperId: '4x6', format: 'pdf' });
  assert.equal(plain.colour.mode, 'off', 'with no settings both halves are the same and nothing is tagged');
  assert.equal(fs.readFileSync(plain.file).includes(Buffer.from('/ICCBased')), false);
  fs.rmSync(plain.dir, { recursive: true, force: true });

  S.settings.setMany({ 'print.colourMode': 'profile', 'print.colourProfile': 'abcdef0123456789' });
  await assert.rejects(S.colour.testSheet({ paperId: '4x6' }), /not available any more/);
});

test('paper-white check: reads the final pictures; ID photos are judged as they are', async () => {
  const S = await makeStack('check');
  const wallet = S.library.saveCustomSpec({ id: 'wallet', name: 'Wallet', widthMm: 50.8, heightMm: 76.2, purpose: 'photo' });
  const white = await finishedPhoto(S, { specId: 'in-passport', wall: '255,255,255', name: 'White wall' });
  const faint = await finishedPhoto(S, { specId: 'in-passport', wall: '240,240,240', name: 'Faint grey wall' });
  const grey = await finishedPhoto(S, { specId: 'in-passport', wall: '215,215,215', name: 'Grey wall' });
  const blue = await finishedPhoto(S, { specId: 'in-passport', wall: '160,200,240', name: 'Blue wall' });
  const r = await S.colour.check([white, faint, grey, blue]);
  const by = Object.fromEntries(r.photos.map((p) => [p.name, p]));
  assert.equal(by['White wall'].verdict, 'ok');
  assert.equal(by['Faint grey wall'].verdict, 'tint');
  assert.equal(by['Grey wall'].verdict, 'grey');
  assert.equal(by['Blue wall'].verdict, 'coloured', 'a coloured background is not judged against paper white');
  assert.equal(r.problems, 2);
  assert.ok(r.photos.every((p) => p.colourApplied === false));

  // a regular photo is judged through the current settings: a trim that darkens the wall is caught
  const reg = await finishedPhoto(S, { specId: wallet.id, wall: '252,252,252', name: 'Regular' });
  S.settings.setMany({ 'print.colourMode': 'trim', 'print.colourBrightness': 0 });
  assert.equal((await S.colour.check([reg])).photos[0].verdict, 'ok');
  S.settings.setMany({ 'print.colourBrightness': -40 });
  const dark = (await S.colour.check([reg])).photos[0];
  assert.equal(dark.colourApplied, true);
  assert.ok(dark.verdict === 'ok' || dark.verdict === 'tint', 'the trim never moves white, so the wall stays near paper white');

  // an ID photo is not changed by the setting: same verdict whatever the trim is
  assert.equal((await S.colour.check([faint])).photos[0].verdict, 'tint');

  await assert.rejects(S.colour.check([]), /at least one photo/);
  await assert.rejects(S.colour.check(['nope']), /not found/);
  const unprocessed = path.join(tmp, 'u.jpg');
  python(PHOTO_PY, unprocessed, '255,255,255', '100', '100');
  const imp = await S.library.importFiles([unprocessed], null);
  assert.equal((await S.colour.check([imp.ids[0]])).photos[0].verdict, 'unprocessed');
});
