import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRegistry, engineKinds, engineMatteKinds, engineUpscaleKinds, KNOWN_LICENSES } from '../../scripts/check-models.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const real = JSON.parse(fs.readFileSync(path.join(root, 'shared', 'models.json'), 'utf8'));
const HASH = 'a'.repeat(64);
const good = (over = {}) => ({ id: 'm1', name: 'M1', kind: 'modnet', url: 'https://example.com/m.onnx', sizeMB: 25, sha256: HASH, license: 'MIT', ...over });
const reg = (models, def = 'm1') => ({ default: def, models });

test('the engine kinds are read from segment.py', () => {
  const kinds = engineKinds();
  assert.ok(kinds && ['birefnet', 'isnet', 'u2net', 'modnet'].every((k) => kinds.includes(k)), String(kinds));
});

test('the matting kinds are read from matte.py, and are not segmentation kinds', () => {
  const kinds = engineMatteKinds();
  assert.ok(kinds && kinds.includes('vitmatte'), String(kinds));
  assert.ok(!engineKinds().includes('vitmatte'), 'a matting model cannot be chosen as the cut-out model');
});

test('the upscaling kinds are read from enhance.py, and are neither segmentation nor matting kinds', () => {
  const kinds = engineUpscaleKinds();
  assert.deepEqual(kinds, ['srvgg', 'rrdb']);
  assert.ok(kinds.every((k) => !engineKinds().includes(k) && !engineMatteKinds().includes(k)));
});

test('the real models.json has no errors (a missing hash is only a warning here)', () => {
  const r = checkRegistry(real, { kinds: engineKinds(), matteKinds: engineMatteKinds(), upscaleKinds: engineUpscaleKinds() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.rows.length, real.models.length + real.matting.length + real.upscale.length);
  assert.equal(r.rows.filter((x) => x.addOn).length, real.matting.length + real.upscale.length);
});

test('upscaling models are checked like the others, and must say whether they are the small or the large one', () => {
  const kinds = ['modnet'];
  const upscaleKinds = ['srvgg'];
  const withUp = (m) => ({ ...reg([good()]), upscale: [m] });
  const up = (over = {}) => good({ id: 'u1', kind: 'srvgg', variant: 'small', ...over });
  assert.deepEqual(checkRegistry(withUp(up()), { kinds, upscaleKinds }).errors, []);
  assert.ok(checkRegistry(withUp(up({ kind: 'modnet' })), { kinds, upscaleKinds }).errors.some((e) => /kind/.test(e)), 'a segmentation kind is not an upscaling kind');
  assert.ok(checkRegistry(withUp(up({ variant: undefined })), { kinds, upscaleKinds }).errors.some((e) => /variant/.test(e)));
  assert.ok(checkRegistry(withUp(up({ id: 'm1' })), { kinds, upscaleKinds }).errors.some((e) => /duplicate/.test(e)));
  assert.ok(checkRegistry(withUp(up({ sha256: null })), { kinds, upscaleKinds, strict: true }).errors.some((e) => /u1: no sha256/.test(e)));
});

test('add-ons are checked like models: kind, hash, licence, and ids are unique across both lists', () => {
  const kinds = ['modnet'];
  const matteKinds = ['vitmatte'];
  const withAddOn = (m) => ({ ...reg([good()]), matting: [m] });
  const addOn = (over = {}) => good({ id: 'a1', kind: 'vitmatte', ...over });
  assert.deepEqual(checkRegistry(withAddOn(addOn()), { kinds, matteKinds }).errors, []);
  assert.ok(checkRegistry(withAddOn(addOn({ kind: 'modnet' })), { kinds, matteKinds }).errors.some((e) => /kind/.test(e)), 'a segmentation kind is not a matting kind');
  assert.ok(checkRegistry(withAddOn(addOn({ id: 'm1' })), { kinds, matteKinds }).errors.some((e) => /duplicate/.test(e)));
  assert.ok(checkRegistry(withAddOn(addOn({ sha256: null })), { kinds, matteKinds, strict: true }).errors.some((e) => /a1: no sha256/.test(e)), 'strict mode holds add-ons to the same rule');
  assert.ok(checkRegistry(withAddOn(addOn({ license: '' })), { kinds, matteKinds }).errors.some((e) => /license/.test(e)));
});

test('every model in models.json has a licence the project has looked at, and is described in the README', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  for (const m of [...real.models, ...real.matting, ...real.upscale]) {
    assert.ok(KNOWN_LICENSES.includes(m.license), `${m.id}: licence ${m.license} is not on the known list`);
    assert.ok(readme.includes(m.name), `${m.id}: add "${m.name}" to the model licences table in README.md`);
  }
});

test('strict mode turns a missing hash into an error; normal mode only warns', () => {
  const r = reg([good({ sha256: null })]);
  assert.equal(checkRegistry(r).errors.length, 0);
  assert.match(checkRegistry(r).warnings[0], /no sha256/);
  assert.match(checkRegistry(r, { strict: true }).errors[0], /no sha256/);
  assert.equal(checkRegistry(reg([good()]), { strict: true }).errors.length, 0);
});

test('catches a bad hash, duplicate ids, http urls, missing fields, an unknown kind and a wrong default', () => {
  const kinds = ['modnet', 'birefnet'];
  const bad = (m, re, opts = {}) => assert.ok(checkRegistry(reg([m]), { kinds, ...opts }).errors.some((e) => re.test(e)), re.source);
  bad(good({ sha256: 'ABC' }), /sha256 must be/);
  bad(good({ sha256: 'A'.repeat(64) }), /sha256 must be/);
  bad(good({ url: 'http://example.com/m.onnx' }), /https/);
  bad(good({ license: '' }), /license/);
  bad(good({ sizeMB: 0 }), /sizeMB/);
  bad(good({ kind: 'vitmatte' }), /kind/);
  bad(good({ id: 'Bad Id' }), /id must be/);
  assert.ok(checkRegistry(reg([good(), good()]), { kinds }).errors.some((e) => /duplicate/.test(e)));
  assert.ok(checkRegistry(reg([good()], 'nope'), { kinds }).errors.some((e) => /default/.test(e)));
  assert.ok(checkRegistry({ models: [] }).errors.length >= 1);
});

test('unusual licences and branch urls are warnings to read, not errors', () => {
  const r = checkRegistry(reg([good({ license: 'Custom-Research', url: 'https://huggingface.co/x/y/resolve/main/m.onnx' })]));
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /permissive list/.test(w)));
  assert.ok(r.warnings.some((w) => /resolve\/main/.test(w)));
});
