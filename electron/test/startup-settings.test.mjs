// A damaged settings file must not silently become "first run".
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Settings } from '../services/settings.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-settings-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const fresh = (name) => path.join(fs.mkdtempSync(path.join(tmp, `${name}-`)), 'settings.json');

test('a damaged file is kept and the last good copy is restored', () => {
  const file = fresh('restore');
  const s = new Settings(file);
  s.set('library.location', '/data/studio');
  s.set('print.margin', 3); // the second save makes .bak hold the first
  fs.writeFileSync(file, '{ "library.loc');
  const again = new Settings(file);
  assert.equal(again.get('library.location'), '/data/studio');
  assert.equal(again.loadProblem.restored, true);
  assert.equal(fs.readFileSync(again.loadProblem.copy, 'utf8'), '{ "library.loc');
  assert.equal(new Settings(file).loadProblem, undefined, 'the file on disk is good again');
});

test('with no good copy it starts on defaults and still keeps the damaged file', () => {
  const file = fresh('defaults');
  fs.writeFileSync(file, '');
  const s = new Settings(file);
  assert.equal(s.loadProblem.restored, false);
  assert.ok(fs.existsSync(s.loadProblem.copy));
});

test('a file that cannot be read is an error, not a first run', () => {
  const file = fresh('unreadable');
  fs.mkdirSync(file); // reading a folder fails with something other than "not found"
  assert.throws(() => new Settings(file), (e) => e.code !== 'ENOENT');
});

test('storing a secret without OS encryption is announced', () => {
  const s = new Settings(fresh('secret'), { isEncryptionAvailable: () => false });
  let warned = 0;
  s.on('insecure-secret', () => warned++);
  s.set('cloud.s3.secretAccessKey', 'top-secret');
  assert.equal(warned, 1);
});
