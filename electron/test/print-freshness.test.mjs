// A print or sheet must always match the photo as it is now.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bg, setup } from './support/library.mjs';

test('a rendered sheet is reused until something on it changes', async () => {
  const S = await setup();
  const id = S.sheet().id;
  await S.library.ensureSheet(id);
  await S.library.ensureSheet(id);
  assert.equal(S.renders(), 1);

  S.library.saveEdit('p1', bg('#ff0000'));
  assert.match(S.page(await S.library.ensureSheet(id)), /#ff0000/);

  S.settings.set('photo.sharpen', 0.9);
  assert.match(S.page(await S.library.ensureSheet(id)), /"sharpen":0.9/);
  assert.equal(S.renders(), 3);
});

test('changing a custom size changes what is printed', async () => {
  const S = await setup();
  const spec = S.library.saveCustomSpec({ name: 'mine', widthMm: 30, heightMm: 40 });
  S.library.saveEdit('p1', { specId: spec.id });
  await S.library.composePhoto('p1', { dpi: 254 });
  assert.equal(S.final().w, 300);
  S.library.saveCustomSpec({ ...spec, widthMm: 50 });
  assert.ok(!fs.existsSync(S.paths.photoFile('p1', 'final.jpg')));
  await S.library.ensureFinal('p1', 254);
  assert.equal(S.final().w, 500);
});

test('removing the background again drops the print made from the old cut-out', async () => {
  const S = await setup();
  await S.library.composePhoto('p1');
  await S.library.processPhoto('p1', { force: true });
  assert.ok(!fs.existsSync(S.paths.photoFile('p1', 'final.jpg')));
});

test('an edit saved while the print is being composed ends up in the print', async () => {
  const S = await setup();
  S.engine.during['photo.compose'] = () => {
    delete S.engine.during['photo.compose'];
    S.library.saveEdit('p1', bg('#00ff00'));
  };
  await S.library.composePhoto('p1');
  assert.equal(S.final().bg, '#00ff00');
});

test('a failed render leaves the previous sheet files in place', async () => {
  const S = await setup();
  const id = S.sheet().id;
  const before = await S.library.renderSheet(id);
  S.engine.during['sheet.render'] = () => {
    throw new Error('disk full');
  };
  await assert.rejects(S.library.renderSheet(id), /disk full/);
  assert.ok(fs.existsSync(S.paths.abs(before.files.pdf)));
  assert.ok(fs.existsSync(S.paths.abs(before.files.pages[0])));
  assert.deepEqual(fs.readdirSync(path.join(S.paths.root, 'tmp')), []);
});

test('a sheet saved while it is being rendered is rendered again', async () => {
  const S = await setup();
  const id = S.sheet().id;
  S.engine.during['sheet.render'] = () => {
    delete S.engine.during['sheet.render'];
    S.library.saveSheet({ id, name: 'order', paperId: '4x6', items: [{ photoId: 'p1', copies: 1 }] });
  };
  const s = await S.library.renderSheet(id);
  assert.equal(S.renders(), 2);
  assert.equal(fs.readFileSync(S.paths.abs(s.files.pages[0]), 'utf8').split('\n').length, 1);
});

test('a sheet keeps its pages when a photo on it has been deleted since', async () => {
  const S = await setup();
  const id = S.sheet().id;
  await S.library.renderSheet(id);
  S.library.deletePhotos(['p1']);
  const s = await S.library.ensureSheet(id);
  assert.ok(fs.existsSync(S.paths.abs(s.files.pages[0])));
  assert.equal(S.renders(), 1);
});
