import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './support/library.mjs';

const flags = (S) => S.db.get("SELECT cloud FROM photos WHERE id='p1'").cloud;

test('"available in cloud" covers sub-folders and whatever is moved in later', async () => {
  const S = await setup();
  const top = S.library.createFolder('top');
  const sub = S.library.createFolder('sub', top);
  S.library.movePhotos(['p1'], sub);
  S.library.setFolderCloud(top, true);
  assert.equal(flags(S), 1, 'a photo in a sub-folder');
  assert.ok(S.library._folderCloud(sub));
  assert.ok(S.library._folderCloud(S.library.createFolder('later', sub)));

  S.library.setFolderCloud(top, false);
  assert.equal(flags(S), 0);
  const cloud = S.library.createFolder('cloud');
  S.library.setFolderCloud(cloud, true);
  S.library.movePhotos(['p1'], cloud);
  assert.equal(flags(S), 1, 'a photo moved in');
  S.library.moveFolder(top, cloud);
  assert.ok(S.library._folderCloud(sub), 'a folder moved in');
});

test('a folder cannot be moved into itself, and an existing loop does not hang delete', async () => {
  const S = await setup();
  const a = S.library.createFolder('a');
  const b = S.library.createFolder('b', a);
  assert.throws(() => S.library.moveFolder(a, b), /own sub-folders/);
  S.db.run('UPDATE folders SET parent_id=@b WHERE id=@a', { a, b }); // as two synced moves could leave it
  S.library.deleteFolder(a);
  assert.equal(S.db.get('SELECT COUNT(*) AS n FROM folders WHERE deleted=0').n, 0);
});
