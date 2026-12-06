import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRegistry, engineKinds, KNOWN_LICENSES } from '../../scripts/check-models.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const real = JSON.parse(fs.readFileSync(path.join(root, 'shared', 'models.json'), 'utf8'));
const HASH = 'a'.repeat(64);
const good = (over = {}) => ({ id: 'm1', name: 'M1', kind: 'modnet', url: 'https://example.com/m.onnx', sizeMB: 25, sha256: HASH, license: 'MIT', ...over });
const reg = (models, def = 'm1') => ({ default: def, models });

test('the engine kinds are read from segment.py', () => {
  const kinds = engineKinds();
  assert.ok(kinds && ['birefnet', 'isnet', 'u2net', 'modnet'].every((k) => kinds.includes(k)), String(kinds));
});

test('the real models.json has no errors (a missing hash is only a warning here)', () => {
  const r = checkRegistry(real, { kinds: engineKinds() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.rows.length, real.models.length);
});

test('every model in models.json has a licence the project has looked at, and is described in the README', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  for (const m of real.models) {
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
