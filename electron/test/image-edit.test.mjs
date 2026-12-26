import test from 'node:test';
import assert from 'node:assert/strict';
import { bg, setup } from './support/library.mjs';

test('applying an image edit keeps what was saved while it rendered', async () => {
  const S = await setup();
  S.engine.during['develop.render'] = () => S.library.saveEdit('p1', bg('#123456'));
  await S.library.applyDevelop('p1', { adjust: { exposure: 10 } });
  const edit = S.library.photo('p1').edit;
  assert.equal(edit.background.color, '#123456');
  assert.equal(edit.develop.adjust.exposure, 10);
});
