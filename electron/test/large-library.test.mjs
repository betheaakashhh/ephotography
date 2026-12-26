import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './support/library.mjs';

test('every photo is listed, with the custom sizes read once per list', async () => {
  const S = await setup();
  S.db.tx(() => {
    for (let i = 0; i < 2100; i++) S.db.run(`INSERT INTO photos (id,name,original_hash,original_ext,status,created_at,updated_at) VALUES (@id,'x.jpg','h','.jpg','new',@i,@i)`, { id: `bulk${i}`, i });
  });
  let reads = 0;
  const all = S.library.allSpecs.bind(S.library);
  S.library.allSpecs = () => (reads++, all());
  const list = S.library.photos({});
  assert.equal(list.length, 2101);
  assert.equal(reads, 1);
  assert.equal(S.library.photos({ limit: 10 }).length, 10);
});
