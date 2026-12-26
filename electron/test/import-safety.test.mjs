import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from './support/library.mjs';

test('importing a photo again repairs a stored original that was cut short', async () => {
  const S = await setup();
  S.engine.call = async () => ({ hash: 'f'.repeat(64), width: 10, height: 10 });
  const src = path.join(S.dir, 'in.jpg');
  fs.writeFileSync(src, 'the whole picture');
  const stored = S.paths.original('f'.repeat(64), '.jpg');
  await S.library.importFiles([src]);
  fs.writeFileSync(stored, 'the wh');
  await S.library.importFiles([src]);
  assert.equal(fs.readFileSync(stored, 'utf8'), 'the whole picture');
  assert.deepEqual(fs.readdirSync(path.dirname(stored)), [path.basename(stored)], 'no temp files left');
});
