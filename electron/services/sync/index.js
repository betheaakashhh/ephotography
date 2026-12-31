// Optional cloud sync - the library is local-first; only items the user marks
// "Available in cloud" (or items inside such a folder) are uploaded.
//
// Remote layout (under <prefix>/v1/):
//   meta/<entity>/<id>.json    record + list of files, {deleted|removed} tombstones
//   blobs/<sha256>.<ext>       original photos, content-addressed (never uploaded twice)
//   files/<entity>/<id>/<f>    cut-outs, print-ready photos, sheet PDFs
//   devices/<deviceId>.json    which PCs use this cloud space
//
// Conflict rule: last writer wins, by record `updated_at` (good enough for a
// studio where one PC edits a given customer's photo at a time).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJson } from '../db.js';
import { IMAGE_EXT } from '../library.js';
import { classifyFolder, detectSyncRoots, PROVIDERS } from './detect.js';
import { FolderProvider, S3Provider } from './providers.js';

const ENTITIES = ['folders', 'photos', 'sheets'];
const RECORD_KEY = /\/meta\/(folders|photos|sheets)\/([A-Za-z0-9_-]+)\.json$/; // what a record is called in the cloud
const TABLE = { folders: 'folders', photos: 'photos', sheets: 'sheets' };
const PHOTO_FILES = ['work.jpg', 'cutout.png', 'mask.png', 'thumb.jpg', 'final.jpg', 'edited.jpg'];
const MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.pdf': 'application/pdf', '.json': 'application/json' };
const CLEANUP_GRACE_MS = 24 * 3600 * 1000;
const SHEET_FILE = /^sheet(_p\d+)?\.(jpg|pdf)$/;
const HASH = /^[0-9a-f]{64}$/;
const now = () => Date.now();
const pageNo = (name) => Number(/_p(\d+)/.exec(name)?.[1] || 0);

async function pool(items, n, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(n, queue.length) }, async () => {
    try {
      while (queue.length) await fn(queue.shift());
    } catch (e) {
      queue.length = 0;
      throw e;
    }
  });
  // wait for every worker, so nothing is still uploading after sync() has finished
  const failed = (await Promise.allSettled(workers)).find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

const badRecord = (why) => Object.assign(new Error(why), { badRecord: true });

// Records come from a folder or bucket that other people may be able to write to, and some of their values become
// file paths. Nothing is downloaded or stored unless the names are ones this app could have written itself.
function checkRecord(entity, rec) {
  if (!Number.isFinite(rec.updatedAt)) throw badRecord('bad timestamp');
  if (rec.deleted || rec.removed) return;
  const { data } = rec;
  const derived = rec.files?.derived ?? [];
  if (!data || typeof data !== 'object' || !Array.isArray(derived)) throw badRecord('incomplete record');
  if (entity === 'photos') {
    if (!HASH.test(data.original_hash) || !IMAGE_EXT.has(data.original_ext)) throw badRecord('unsafe original name');
    const blob = rec.files?.original;
    if (blob && blob !== `blobs/${data.original_hash}${data.original_ext}`) throw badRecord('unsafe original key');
  }
  const allowed = (f) => (entity === 'photos' ? PHOTO_FILES.includes(f) : entity === 'sheets' && typeof f === 'string' && SHEET_FILE.test(f));
  if (!derived.every(allowed)) throw badRecord('unsafe file name');
}

export class SyncManager {
  constructor({ db, paths, settings, bus, log, fetchImpl }) {
    Object.assign(this, { db, paths, settings, bus, log, fetchImpl });
    this.syncing = false;
    this.lastSync = Number(this._kv('sync.last') || 0) || null;
    this.lastError = null;
    this.timer = null;
    this.current = null; // the running sync, if any
    this.onFilesChanged = (id) => this._filesChanged('photos', id);
    bus.on('photo:files-changed', this.onFilesChanged);
    this.deviceId = this._kv('deviceId') || this._setKv('deviceId', crypto.randomUUID());
    bus.on('sync:dirty', () => this.schedule());
    settings.on('change', (k) => {
      if (k.startsWith('cloud.')) {
        this.provider = null;
        this._emit();
      }
    });
    this.interval = setInterval(() => this.settings.get('cloud.autoSync') && this.sync({ quiet: true }).catch(() => {}), 10 * 60 * 1000);
    this.interval.unref?.();
  }

  // ------------------------------------------------------------------ setup
  configured() {
    return this.settings.get('cloud.provider') !== 'none';
  }

  getProvider() {
    if (this.provider) return this.provider;
    const kind = this.settings.get('cloud.provider');
    if (kind === 'folder') this.provider = new FolderProvider({ root: this.settings.get('cloud.folderPath') });
    else if (kind === 's3')
      this.provider = new S3Provider({
        endpoint: this.settings.get('cloud.s3.endpoint'),
        region: this.settings.get('cloud.s3.region'),
        bucket: this.settings.get('cloud.s3.bucket'),
        accessKeyId: this.settings.get('cloud.s3.accessKeyId'),
        secretAccessKey: this.settings.get('cloud.s3.secretAccessKey'),
        pathStyle: this.settings.get('cloud.s3.pathStyle'),
        fetchImpl: this.fetchImpl,
      });
    else throw new Error('Cloud sync is off - choose a provider in Settings → Cloud');
    return this.provider;
  }

  key(...parts) {
    const prefix = (this.settings.get('cloud.prefix') || 'ephotography').replace(/[^A-Za-z0-9._-]/g, '_');
    return [prefix, 'v1', ...parts].join('/');
  }

  async test() {
    this.provider = null;
    return this.getProvider().test();
  }

  // ------------------------------------------------- synced-folder helpers
  /** Google Drive / OneDrive / Dropbox folders on this PC + which one the chosen folder is in. */
  async detect(force = false) {
    if (force || !this._detected || Date.now() - this._detected.at > 10_000) {
      this._detected = { at: Date.now(), data: await detectSyncRoots() };
    }
    const { roots, installed } = this._detected.data;
    const folder = this.settings.get('cloud.folderPath');
    return { roots, installed, providers: PROVIDERS, folder, syncedBy: classifyFolder(folder, roots), prefix: this._prefix(), platform: process.platform };
  }

  async inspectFolder(folder) {
    const d = await this.detect();
    return { folder, syncedBy: classifyFolder(folder, d.roots), location: folder ? path.join(folder, this._prefix()) : null };
  }

  /** One-click setup: use `folder` (e.g. G:\My Drive) as the synced folder and create <prefix>/v1 in it. */
  async useFolder(folder) {
    if (!folder) throw new Error('Choose a folder first');
    if (!fs.existsSync(folder)) throw new Error(`${folder} does not exist - is the cloud app signed in and running?`);
    this.settings.setMany({ 'cloud.provider': 'folder', 'cloud.folderPath': folder });
    this.provider = null;
    const r = await this.test();
    const location = path.join(folder, this._prefix());
    fs.mkdirSync(path.join(location, 'v1'), { recursive: true }); // visible right away in Drive / OneDrive
    const d = await this.detect(true);
    this._emit();
    this.log?.info?.(`Cloud: using ${location}${d.syncedBy ? ` (synced by ${d.syncedBy.label})` : ' (not inside a synced folder)'}`);
    return { ...r, location, syncedBy: classifyFolder(folder, d.roots) };
  }

  _prefix() {
    return this.settings.get('cloud.prefix') || 'ephotography';
  }

  status() {
    let pending = 0;
    for (const e of ENTITIES) {
      pending +=
        this.db.get(
          `SELECT COUNT(*) AS n FROM ${TABLE[e]} t LEFT JOIN sync_state s ON s.entity=@e AND s.id=t.id
           WHERE (t.cloud=1 OR s.id IS NOT NULL) AND (s.synced_rev IS NULL OR s.synced_rev <> t.updated_at)`,
          { e },
        )?.n || 0;
    }
    return {
      provider: this.settings.get('cloud.provider'),
      configured: this.configured(),
      syncing: this.syncing,
      lastSync: this.lastSync,
      error: this.lastError,
      pending,
      deviceId: this.deviceId,
    };
  }

  schedule(delay = 8000) {
    if (!this.configured() || !this.settings.get('cloud.autoSync')) return this._emit();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync({ quiet: true }).catch(() => {}), delay);
    this._emit();
  }

  // ------------------------------------------------------------------- sync
  /** Resolves when the sync has finished; a second caller waits for the one already running. */
  sync(opts) {
    if (this.current) return this.current;
    if (!this.configured()) return Promise.resolve(this.status());
    this.current = this._sync(opts).finally(() => (this.current = null));
    return this.current;
  }

  async _sync({ quiet = false } = {}) {
    this.syncing = true;
    this.lastError = null;
    this._emit();
    const stats = { pulled: 0, pushed: 0, removed: 0, failed: 0, firstError: null };
    try {
      const prov = this.getProvider();
      this._noteTarget();
      await prov.put(this.key('devices', `${this.deviceId}.json`), Buffer.from(JSON.stringify({ deviceId: this.deviceId, host: os.hostname(), studio: this.settings.get('profile.studioName'), seen: now() })), MIME['.json']);
      const skip = await this._pull(prov, stats);
      await this._push(prov, stats, skip);
      if (stats.failed) this.lastError = `${stats.failed} item(s) not synced - ${stats.firstError}`;
      this.lastSync = now();
      this._setKv('sync.last', String(this.lastSync));
      if (!quiet || stats.pulled || stats.pushed) this.log?.info?.(`Cloud sync: ${stats.pushed} up, ${stats.pulled} down, ${stats.removed} removed`);
      if (stats.pulled) this.bus.emit('library:changed');
      return { ...this.status(), stats };
    } catch (e) {
      this.lastError = e.message;
      this.log?.error?.(`Cloud sync failed: ${e.message}`);
      if (!quiet) throw e;
      return this.status();
    } finally {
      this.syncing = false;
      this._emit();
    }
  }

  /** Where the library is backed up to. When that changes (another folder or bucket, another remote folder name, or "Upload original
   *  photos" turned on) everything is pushed again: the records are marked as done for the OLD place, and without this a new place
   *  would get nothing now and only records without their pictures later. The first run on a library only remembers the place,
   *  so updating the app does not start a full upload. */
  _noteTarget() {
    const target = JSON.stringify(['provider', 'folderPath', 's3.endpoint', 's3.bucket', 'prefix', 'syncOriginals'].map((k) => this.settings.get(`cloud.${k}`)));
    const known = this._kv('sync.target');
    if (known === target) return;
    if (known != null) {
      this.db.tx(() => {
        this.db.run("DELETE FROM kv WHERE key LIKE 'syncfiles:%'");
        for (const e of ENTITIES) {
          this.db.run(
            `UPDATE sync_state SET synced_rev=NULL, remote_rev=NULL WHERE entity=@e AND id IN (SELECT id FROM ${TABLE[e]} WHERE cloud=1)`,
            { e },
          );
        }
        this._setKv('sync.target', target);
      });
      this.log?.info?.('Cloud: the backup location changed, everything will be uploaded again');
    } else this._setKv('sync.target', target);
  }

  async _pull(prov, stats) {
    const listing = await prov.list(this.key('meta'));
    const todo = [];
    for (const obj of listing) {
      const m = RECORD_KEY.exec(obj.key);
      if (!m) continue;
      const [, entity, id] = m;
      const st = this.db.get('SELECT * FROM sync_state WHERE entity=@entity AND id=@id', { entity, id });
      if (st && st.remote_rev === Math.round(obj.mtime)) continue; // unchanged since we last saw it
      todo.push({ entity, id, key: obj.key, mtime: Math.round(obj.mtime) });
    }
    // folders first so photos can reference them
    todo.sort((a, b) => ENTITIES.indexOf(a.entity) - ENTITIES.indexOf(b.entity));
    const skip = new Set(); // records we could not apply: pushing over them would destroy the other PC's version
    let inARow = 0;
    for (const t of todo) {
      try {
        const buf = await prov.get(t.key);
        if (!buf) continue;
        const rec = parseJson(buf.toString('utf8'));
        if (!rec) continue;
        await this._applyRemote(prov, t.entity, t.id, rec, stats);
        this._setState(t.entity, t.id, { remote_rev: t.mtime });
        inARow = 0;
      } catch (e) {
        skip.add(`${t.entity}/${t.id}`);
        this._failed(stats, t.entity, t.id, e);
        // several failures in a row that are not about one record: the storage itself is failing
        if (!e.badRecord && ++inARow >= 5) throw e;
      }
    }
    return skip;
  }

  _failed(stats, entity, id, e) {
    stats.failed++;
    stats.firstError ||= `${entity}/${id}: ${e.message}`;
    this.log?.warn?.(`Cloud: could not sync ${entity}/${id}: ${e.message}`);
  }

  _columns(table) {
    return new Set(this.db.all(`PRAGMA table_info(${table})`).map((c) => c.name));
  }

  async _applyRemote(prov, entity, id, rec, stats) {
    const table = TABLE[entity];
    const local = this.db.get(`SELECT * FROM ${table} WHERE id=@id`, { id });
    const st = this.db.get('SELECT * FROM sync_state WHERE entity=@entity AND id=@id', { entity, id });
    if (rec.device === this.deviceId && st?.synced_rev === rec.updatedAt) return; // our own write
    if (local && local.updated_at >= rec.updatedAt) return; // local is newer -> push will win
    checkRecord(entity, rec);

    if (rec.deleted) {
      if (local && !local.deleted) {
        this.db.run(`UPDATE ${table} SET deleted=1, updated_at=@t WHERE id=@id`, { id, t: rec.updatedAt });
        if (entity === 'photos') fs.rmSync(this.paths.photoDir(id), { recursive: true, force: true });
        if (entity === 'sheets') fs.rmSync(this.paths.sheetDir(id), { recursive: true, force: true });
        stats.removed++;
      }
      this._setState(entity, id, { synced_rev: rec.updatedAt });
      return;
    }
    if (rec.removed) {
      if (local) this.db.run(`UPDATE ${table} SET cloud=0 WHERE id=@id`, { id });
      this._setState(entity, id, { synced_rev: local?.updated_at ?? rec.updatedAt });
      return;
    }

    // download files first, then write the record (so the UI never shows a record without its images)
    const data = { ...rec.data };
    const derived = rec.files?.derived ?? [];
    if (entity === 'photos') {
      const orig = this.paths.original(data.original_hash, data.original_ext);
      if (rec.files?.original && !fs.existsSync(orig)) await prov.download(this.key(rec.files.original), orig);
      for (const f of derived) await prov.download(this.key('files', 'photos', id, f), this.paths.photoFile(id, f));
      // files the other PC no longer has are out of date here: the print cache, and a reverted image edit
      const develop = parseJson(data.edit_json, {})?.develop;
      if (!derived.includes('final.jpg')) fs.rmSync(this.paths.photoFile(id, 'final.jpg'), { force: true });
      if (!derived.includes('edited.jpg') && !develop) fs.rmSync(this.paths.photoFile(id, 'edited.jpg'), { force: true });
      this.db.run('DELETE FROM kv WHERE key=@a OR key=@b', { a: `finalSig:${id}`, b: `finalDpi:${id}` });
    }
    if (entity === 'sheets') {
      const dir = this.paths.sheetDir(id);
      for (const f of derived) await prov.download(this.key('files', 'sheets', id, f), path.join(dir, f));
      if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (SHEET_FILE.test(f) && !derived.includes(f)) fs.rmSync(path.join(dir, f), { force: true });
      if (data.files_json) {
        // rebuilt, not copied: these values go into file paths and the print page
        const f = parseJson(data.files_json, {}) || {};
        data.files_json = JSON.stringify({
          pages: derived.filter((n) => n.endsWith('.jpg')).sort((a, b) => pageNo(a) - pageNo(b)).map((n) => `sheets/${id}/${n}`),
          pdf: derived.includes('sheet.pdf') ? `sheets/${id}/sheet.pdf` : null,
          paperW: Number(f.paperW) || 0,
          paperH: Number(f.paperH) || 0,
          orientation: f.orientation === 'landscape' ? 'landscape' : 'portrait',
          pixelSize: Array.isArray(f.pixelSize) ? f.pixelSize.map(Number) : null,
          sig: typeof f.sig === 'string' ? f.sig : null,
        });
      }
    }
    // a newer app version may send columns this one does not have
    const known = this._columns(table);
    const cols = Object.keys(data).filter((c) => known.has(c));
    const row = { ...data, id, cloud: 1, deleted: 0, updated_at: rec.updatedAt };
    const allCols = [...new Set([...cols, 'id', 'cloud', 'deleted', 'updated_at'])];
    this.db.run(
      `INSERT INTO ${table} (${allCols.join(',')}) VALUES (${allCols.map((c) => '@' + c).join(',')})
       ON CONFLICT(id) DO UPDATE SET ${allCols.filter((c) => c !== 'id').map((c) => `${c}=excluded.${c}`).join(',')}`,
      row,
    );
    this._setState(entity, id, { synced_rev: rec.updatedAt });
    stats.pulled++;
  }

  async _push(prov, stats, skip = new Set()) {
    let inARow = 0;
    for (const entity of ENTITIES) {
      const rows = this.db.all(
        `SELECT t.*, s.synced_rev FROM ${TABLE[entity]} t LEFT JOIN sync_state s ON s.entity=@entity AND s.id=t.id
         WHERE (t.cloud=1 OR s.id IS NOT NULL) AND (s.synced_rev IS NULL OR s.synced_rev <> t.updated_at)`,
        { entity },
      );
      await pool(rows.filter((r) => !skip.has(`${entity}/${r.id}`)), 4, async (row) => {
        try {
          await this._pushRow(prov, entity, row, stats);
          inARow = 0;
        } catch (e) {
          this._failed(stats, entity, row.id, e);
          if (++inARow >= 5) throw e;
        }
      });
    }
  }

  async _pushRow(prov, entity, row, stats) {
    const metaKey = this.key('meta', entity, `${row.id}.json`);
    if (row.deleted || !row.cloud) {
      if (row.synced_rev == null && !row.cloud) return; // never synced, nothing to tell the cloud
      await prov.put(metaKey, Buffer.from(JSON.stringify({ entity, id: row.id, updatedAt: row.updated_at, device: this.deviceId, deleted: !!row.deleted, removed: !row.deleted })), MIME['.json']);
      await this._removeFiles(prov, entity, row.id);
      this._setState(entity, row.id, { synced_rev: row.updated_at });
      stats.removed++;
      return;
    }
    const files = await this._uploadFiles(prov, entity, row);
    const data = { ...row };
    delete data.synced_rev;
    delete data.cloud;
    delete data.deleted;
    if (entity === 'photos' && ['processing', 'queued'].includes(data.status)) data.status = data.result_json ? 'done' : 'new';
    await prov.put(metaKey, Buffer.from(JSON.stringify({ entity, id: row.id, updatedAt: row.updated_at, device: this.deviceId, data, files })), MIME['.json']);
    this._setState(entity, row.id, { synced_rev: row.updated_at });
    stats.pushed++;
  }

  async _uploadFiles(prov, entity, row) {
    const sigKey = `syncfiles:${entity}:${row.id}`;
    const prev = parseJson(this._kv(sigKey), {});
    const sigs = {};
    const files = { derived: [] };
    const upload = async (local, remoteKey, name) => {
      if (!fs.existsSync(local)) return false;
      const st = fs.statSync(local);
      const sig = `${st.size}:${Math.round(st.mtimeMs)}`;
      sigs[name] = sig;
      if (prev[name] !== sig) await prov.put(remoteKey, local, MIME[path.extname(local)] || 'application/octet-stream');
      return true;
    };
    if (entity === 'photos') {
      if (this.settings.get('cloud.syncOriginals')) {
        const blob = `blobs/${row.original_hash}${row.original_ext}`;
        const orig = this.paths.original(row.original_hash, row.original_ext);
        // ask the cloud every time: a blob can have been cleaned up since this PC last uploaded it
        let there = await prov.exists(this.key(blob));
        if (!there && fs.existsSync(orig)) {
          await prov.put(this.key(blob), orig, MIME[row.original_ext] || 'image/jpeg');
          there = true;
        }
        if (there) files.original = blob;
      }
      for (const f of PHOTO_FILES) if (await upload(this.paths.photoFile(row.id, f), this.key('files', 'photos', row.id, f), f)) files.derived.push(f);
    } else if (entity === 'sheets') {
      // what the sheet was last rendered to, not whatever an older render left in the folder
      const rendered = parseJson(row.files_json, null);
      const names = rendered ? [...(rendered.pages || []), rendered.pdf].filter(Boolean).map((f) => path.basename(f)) : [];
      const dir = this.paths.sheetDir(row.id);
      for (const f of names) {
        if (SHEET_FILE.test(f) && (await upload(path.join(dir, f), this.key('files', 'sheets', row.id, f), f))) files.derived.push(f);
      }
    }
    this._setKv(sigKey, JSON.stringify(sigs));
    return files;
  }

  async _removeFiles(prov, entity, id) {
    const objs = await prov.list(this.key('files', entity, id)).catch(() => []);
    for (const o of objs) await prov.remove(o.key);
    this.db.run('DELETE FROM kv WHERE key=@k', { k: `syncfiles:${entity}:${id}` });
  }

  /** Make one sheet/photo available and return a link to send to the customer. */
  async shareLink(entity, id) {
    const table = TABLE[entity];
    const row = this.db.get(`SELECT * FROM ${table} WHERE id=@id`, { id });
    if (!row) throw new Error('Not found');
    if (!row.cloud) this.db.run(`UPDATE ${table} SET cloud=1, updated_at=@t WHERE id=@id`, { id, t: now() });
    // a sync that is already running may have passed this item: let it finish, then run one that includes it
    await this.current?.catch(() => {});
    await this.sync();
    const prov = this.getProvider();
    const file = entity === 'sheets' ? 'sheet.pdf' : 'final.jpg';
    const key = this.key('files', entity, id, file);
    if (!(await prov.exists(key))) throw new Error(this.lastError || 'The file is not in the cloud yet - run Cloud sync and try again');
    const hours = this.settings.get('cloud.linkHours') || 72;
    const url = prov.shareUrl(key, hours * 3600);
    return url ? { url, expiresInHours: hours } : { path: prov.reveal?.(key) };
  }

  /** Delete cloud blobs no longer referenced by any record (saves storage). */
  async cleanup() {
    await this.current?.catch(() => {});
    const prov = this.getProvider();
    // only real records: a desktop.ini, .DS_Store or Thumbs.db that a folder sync leaves behind is not one
    const metas = (await prov.list(this.key('meta'))).filter((m) => RECORD_KEY.test(m.key));
    // no records at all more likely means they are not there yet than that every blob is garbage
    if (!metas.length) return { removed: 0 };
    const used = new Set();
    for (const r of this.db.all('SELECT original_hash, original_ext FROM photos WHERE deleted=0 AND cloud=1')) used.add(this.key(`blobs/${r.original_hash}${r.original_ext}`));
    for (const m of metas) {
      const rec = parseJson((await prov.get(m.key))?.toString('utf8'));
      // an unreadable record may reference anything: delete nothing
      if (!rec) throw new Error(`Cleanup stopped, nothing was deleted: ${m.key} could not be read`);
      if (rec.files?.original) used.add(this.key(rec.files.original));
    }
    // another PC uploads a blob before its record, so young blobs are left alone
    const cutoff = now() - CLEANUP_GRACE_MS;
    let removed = 0;
    for (const b of await prov.list(this.key('blobs'))) {
      const when = b.modified || b.mtime;
      if (used.has(b.key) || !(when > 0 && when < cutoff)) continue;
      await prov.remove(b.key);
      removed++;
    }
    return { removed };
  }

  // final.jpg was (re)made without the record itself changing: mark the record as not pushed, so the file goes up
  _filesChanged(entity, id) {
    const r = this.db.run(
      `UPDATE sync_state SET synced_rev=NULL WHERE entity=@entity AND id=@id
       AND id IN (SELECT id FROM ${TABLE[entity]} WHERE cloud=1 AND deleted=0)`,
      { entity, id },
    );
    if (r.changes) this.schedule();
  }

  // ---------------------------------------------------------------- helpers
  _setState(entity, id, patch) {
    const cur = this.db.get('SELECT * FROM sync_state WHERE entity=@entity AND id=@id', { entity, id }) || {};
    const next = { synced_rev: cur.synced_rev ?? null, remote_rev: cur.remote_rev ?? null, ...patch };
    this.db.run(
      `INSERT INTO sync_state (entity,id,synced_rev,remote_rev,last_synced_at) VALUES (@entity,@id,@s,@r,@t)
       ON CONFLICT(entity,id) DO UPDATE SET synced_rev=@s, remote_rev=@r, last_synced_at=@t`,
      { entity, id, s: next.synced_rev, r: next.remote_rev, t: now() },
    );
  }

  _kv(k) {
    return this.db.get('SELECT value FROM kv WHERE key=@k', { k })?.value;
  }

  _setKv(k, v) {
    this.db.run('INSERT INTO kv(key,value) VALUES(@k,@v) ON CONFLICT(key) DO UPDATE SET value=@v', { k, v });
    return v;
  }

  _emit() {
    this.bus.emit('sync:update', this.status());
  }

  dispose() {
    this.bus.removeListener?.('photo:files-changed', this.onFilesChanged);
    clearInterval(this.interval);
    clearTimeout(this.timer);
  }
}
