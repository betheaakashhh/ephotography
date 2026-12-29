// An identical picture may reuse a cut-out only if it would have come out the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup } from './support/library.mjs';

async function twoCopies() {
  const S = await setup();
  S.db.run(`INSERT INTO photos (id,name,original_hash,original_ext,width,height,status,created_at,updated_at) VALUES ('p2','again.jpg','h','.jpg',600,800,'new',2,2)`);
  await S.library.processPhoto('p1', { force: true });
  const runs = () => S.engine.calls.filter((c) => c === 'photo.process').length;
  return { ...S, runs };
}

test('same picture, same settings: reused', async () => {
  const S = await twoCopies();
  assert.equal((await S.library.processPhoto('p2')).reused, 'p1');
  assert.equal(S.runs(), 1);
});

test('different settings, an image-edited source or a brushed mask: processed again', async () => {
  const framing = await twoCopies();
  framing.settings.set('ai.framing', 'full');
  assert.equal((await framing.library.processPhoto('p2')).reused, undefined);

  const edited = await twoCopies();
  fs.writeFileSync(edited.paths.photoFile('p1', 'edited.jpg'), 'x');
  await edited.library.processPhoto('p1', { force: true });
  fs.rmSync(edited.paths.photoFile('p1', 'edited.jpg'));
  assert.equal((await edited.library.processPhoto('p2')).reused, undefined);

  const brushed = await twoCopies();
  brushed.engine.call = ((call) => async (method, p) => (method === 'photo.refineMask' ? {} : call(method, p)))(brushed.engine.call);
  await brushed.library.saveMask('p1', Buffer.from('png'));
  assert.equal((await brushed.library.processPhoto('p2')).reused, undefined);
});
