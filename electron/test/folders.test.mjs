import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('deleting a folder keeps its photos and sheets: they go back to "All photos"', async () => {
  const S = await setup();
  const top = S.library.createFolder('top');
  const sub = S.library.createFolder('sub', top);
  S.library.movePhotos(['p1'], sub);
  const t = Date.now();
  S.db.run(
    `INSERT INTO sheets (id,folder_id,name,paper_id,dpi,options_json,items_json,layout_json,created_at,updated_at)
     VALUES ('s1',@f,'sheet','a4',300,'{}','[]','{}',@t,@t)`,
    { f: top, t },
  );
  const events = [];
  S.library.bus.on('sync:dirty', () => events.push('dirty'));
  S.library.deleteFolder(top);
  const p = S.db.get("SELECT folder_id, deleted, updated_at FROM photos WHERE id='p1'");
  assert.equal(p.deleted, 0, 'the photo is not deleted');
  assert.equal(p.folder_id, null, 'it is back in "All photos"');
  assert.ok(p.updated_at >= t, 'and the change is marked so that sync sees it');
  const sh = S.db.get("SELECT folder_id, deleted FROM sheets WHERE id='s1'");
  assert.deepEqual({ ...sh }, { folder_id: null, deleted: 0 });
  assert.equal(S.db.get('SELECT COUNT(*) AS n FROM folders WHERE deleted=0').n, 0, 'both folders are gone');
  assert.ok(events.length >= 1, 'sync is told');
  assert.equal(S.library.photos({ folderId: null }).some((x) => x.id === 'p1'), true, 'it shows in All photos');
});
