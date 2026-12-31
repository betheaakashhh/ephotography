// Cloud sync must treat what it finds in the cloud as untrusted, keep going past one bad item
// and never delete what may still be needed. No engine needed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { openDatabase } from '../services/db.js';
import { LibraryPaths } from '../services/paths.js';
import { Settings } from '../services/settings.js';
import { SyncManager } from '../services/sync/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-sync-'));
const stacks = [];
after(() => {
  for (const s of stacks) {
    s.sync.dispose();
    s.db.close();
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function makeStack(name) {
  const dir = path.join(tmp, name);
  const cloud = path.join(dir, 'cloud');
  const settings = new Settings(path.join(dir, 'settings.json'));
  settings.set('cloud.provider', 'folder');
  settings.set('cloud.folderPath', cloud);
  settings.set('cloud.autoSync', false);
  const paths = new LibraryPaths(path.join(dir, 'deep', 'er', 'library'));
  const db = await openDatabase(path.join(paths.root, 'e.db'), { preferNative: false });
  const bus = new EventEmitter();
  const sync = new SyncManager({ db, paths, settings, bus });
  const v1 = path.join(cloud, 'ephotography', 'v1');
  const write = (rel, content) => {
    const f = path.join(v1, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content));
    return f;
  };
  const stack = { dir, paths, db, bus, sync, v1, write };
  stacks.push(stack);
  return stack;
}

const HASH = 'a'.repeat(64);
const photo = (data = {}, files = {}) => ({ updatedAt: 1000, device: 'other', data: { name: 'n.jpg', original_hash: HASH, original_ext: '.jpg', status: 'new', created_at: 1, ...data }, files });

test('records that would write outside the library are refused and reported', async () => {
  const S = await makeStack('evil');
  S.write('blobs/x.jpg', 'payload');
  S.write('meta/photos/aaa.json', photo({ original_hash: '../../../../escaped', original_ext: '.txt' }, { original: 'blobs/x.jpg' }));
  S.write('meta/photos/bbb.json', photo({}, { derived: ['..\\..\\escaped.jpg'] }));
  S.write('meta/photos/ccc.json', photo({}, { derived: ['../../escaped.jpg'] }));
  S.write('meta/sheets/ddd.json', { updatedAt: 1000, data: { name: 's' }, files: { derived: ['../../../escaped.pdf'] } });
  S.write('meta/photos/good.json', photo());
  const r = await S.sync.sync();
  assert.equal(r.stats.failed, 4);
  assert.match(r.error, /4 item\(s\) not synced/);
  assert.equal(r.stats.pulled, 1, 'the good record still arrives');
  assert.equal(S.db.get('SELECT COUNT(*) AS n FROM photos').n, 1);
  const found = fs.readdirSync(S.dir, { recursive: true }).filter((f) => String(f).includes('escaped'));
  assert.deepEqual(found, []);
  assert.ok(!fs.existsSync(path.join(tmp, 'escaped.txt')) && !fs.existsSync('/escaped.txt'));
});

test('a column added by a newer version is ignored instead of stopping the sync', async () => {
  const S = await makeStack('newer');
  S.write('meta/photos/new1.json', photo({ rating_from_the_future: 5 }));
  const r = await S.sync.sync();
  assert.equal(r.stats.failed, 0);
  assert.equal(r.stats.pulled, 1);
});

test('a record that could not be applied is not overwritten by the local, older copy', async () => {
  const S = await makeStack('noclobber');
  S.db.run(`INSERT INTO photos (id,name,original_hash,original_ext,status,cloud,created_at,updated_at) VALUES ('p1','old.jpg','${HASH}','.jpg','new',1,1,500)`);
  const remote = photo({ name: 'newer.jpg' }, { derived: ['cutout.png'] }); // the file it lists is missing: download fails
  const meta = S.write('meta/photos/p1.json', remote);
  const r = await S.sync.sync();
  assert.equal(r.stats.failed, 1);
  assert.equal(JSON.parse(fs.readFileSync(meta, 'utf8')).data.name, 'newer.jpg');
});

test('a final picture composed after the last push is uploaded on the next one', async () => {
  const S = await makeStack('refinal');
  S.db.run(`INSERT INTO photos (id,name,original_hash,original_ext,status,cloud,created_at,updated_at) VALUES ('p1','a.jpg','${HASH}','.jpg','done',1,1,500)`);
  fs.mkdirSync(S.paths.photoDir('p1'), { recursive: true });
  await S.sync.sync();
  assert.equal(S.sync.status().pending, 0);
  fs.writeFileSync(S.paths.photoFile('p1', 'final.jpg'), 'print');
  S.bus.emit('photo:files-changed', 'p1');
  assert.equal(S.sync.status().pending, 1);
  await S.sync.sync();
  assert.ok(fs.existsSync(path.join(S.v1, 'files', 'photos', 'p1', 'final.jpg')));
});

test('a second caller of sync() waits for the run already in progress', async () => {
  const S = await makeStack('shared');
  const first = S.sync.sync();
  const second = S.sync.sync();
  assert.equal(first, second);
  assert.ok((await second).stats, 'the second caller gets the finished result');
  assert.equal(S.sync.status().syncing, false);
});

test('cleanup keeps recently uploaded blobs and stops if a record cannot be read', async () => {
  const S = await makeStack('cleanup');
  S.write('meta/photos/keep.json', photo({}, { original: 'blobs/used.jpg' }));
  S.write('blobs/used.jpg', 'x');
  S.write('blobs/young.jpg', 'x');
  assert.deepEqual(await S.sync.cleanup(), { removed: 0 }, 'a blob may be uploaded before its record');

  S.write('meta/photos/broken.json', '{ not json');
  await assert.rejects(S.sync.cleanup(), /nothing was deleted/);

  fs.rmSync(path.join(S.v1, 'meta', 'photos', 'broken.json'));
  const later = Date.now() + 25 * 3600 * 1000;
  const realNow = Date.now;
  Date.now = () => later;
  try {
    assert.deepEqual(await S.sync.cleanup(), { removed: 1 });
  } finally {
    Date.now = realNow;
  }
  assert.ok(fs.existsSync(path.join(S.v1, 'blobs', 'used.jpg')));
});

// ------------------------------------------------------------ second review round
const localPhoto = (S, id = 'p1') => {
  S.db.run(`INSERT INTO photos (id,name,original_hash,original_ext,status,cloud,created_at,updated_at) VALUES ('${id}','a.jpg','${HASH}','.jpg','done',1,1,500)`);
  fs.mkdirSync(S.paths.photoDir(id), { recursive: true });
  fs.writeFileSync(S.paths.photoFile(id, 'final.jpg'), 'print');
  const orig = S.paths.original(HASH, '.jpg');
  fs.mkdirSync(path.dirname(orig), { recursive: true });
  fs.writeFileSync(orig, 'original');
};

test('a new backup folder gets everything, not only records without their pictures', async () => {
  const S = await makeStack('newplace');
  localPhoto(S);
  await S.sync.sync();
  assert.ok(fs.existsSync(path.join(S.v1, 'files', 'photos', 'p1', 'final.jpg')));
  assert.equal(S.sync.status().pending, 0);

  const second = path.join(S.dir, 'cloud2');
  S.sync.settings.set('cloud.folderPath', second);
  const r = await S.sync.sync();
  const v1b = path.join(second, 'ephotography', 'v1');
  assert.equal(r.stats.pushed, 1);
  assert.ok(fs.existsSync(path.join(v1b, 'meta', 'photos', 'p1.json')), 'the record');
  assert.equal(fs.readFileSync(path.join(v1b, 'files', 'photos', 'p1', 'final.jpg'), 'utf8'), 'print', 'its picture');
  assert.ok(fs.existsSync(path.join(v1b, 'blobs', `${HASH}.jpg`)), 'and its original');
  assert.equal((await S.sync.sync()).stats.pushed, 0, 'and then it is quiet again');
});

test('turning "Upload original photos" on uploads the originals of photos that were already synced', async () => {
  const S = await makeStack('originals');
  S.sync.settings.set('cloud.syncOriginals', false);
  localPhoto(S);
  await S.sync.sync();
  assert.ok(!fs.existsSync(path.join(S.v1, 'blobs', `${HASH}.jpg`)));
  S.sync.settings.set('cloud.syncOriginals', true);
  await S.sync.sync();
  assert.ok(fs.existsSync(path.join(S.v1, 'blobs', `${HASH}.jpg`)));
});

test('the first run on an existing library only remembers the place and uploads nothing again', async () => {
  const S = await makeStack('upgrade');
  localPhoto(S);
  await S.sync.sync();
  S.db.run("DELETE FROM kv WHERE key='sync.target'"); // as before this version existed
  assert.equal((await S.sync.sync()).stats.pushed, 0);
  assert.ok(S.db.get("SELECT value FROM kv WHERE key='sync.target'"), 'the place is remembered now');
});

test('cleanup ignores files that are not records (desktop.ini, .DS_Store, Thumbs.db) but still stops for a broken record', async () => {
  const S = await makeStack('junk');
  S.write('meta/photos/keep.json', photo({}, { original: 'blobs/used.jpg' }));
  S.write('meta/photos/desktop.ini', '[.ShellClassInfo]');
  S.write('meta/photos/Thumbs.db', 'x');
  S.write('meta/.DS_Store', 'x');
  S.write('blobs/used.jpg', 'x');
  S.write('blobs/old.jpg', 'x');
  const later = Date.now() + 25 * 3600 * 1000;
  const realNow = Date.now;
  Date.now = () => later;
  try {
    assert.deepEqual(await S.sync.cleanup(), { removed: 1 });
    S.write('meta/photos/broken.json', '{ not json');
    await assert.rejects(S.sync.cleanup(), /nothing was deleted/);
  } finally {
    Date.now = realNow;
  }
  assert.ok(fs.existsSync(path.join(S.v1, 'blobs', 'used.jpg')));
});
