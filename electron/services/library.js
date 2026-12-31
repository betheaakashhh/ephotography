// Library service: folders, photos and print sheets stored locally
// (SQLite + files on disk). Pure Node - no Electron imports - so it is unit-testable.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeCrop, mmToPx } from '../../shared/crop.js';
import { developGeometry, isIdentityDevelop, normalizeDevelop, PROXY_MAX_SIDE } from '../../shared/develop.js';
import { layoutSheet } from '../../shared/layout.js';
import { colourConfig, colourLock, describeColour } from '../../shared/print-colour.js';
import { parseJson } from './db.js';
import { copyFileAtomic, renameReplace } from './fsutil.js';

export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif']);
const now = () => Date.now();
export const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
// size + time of a file: cheap, and it changes whenever the file is rewritten
const fileStamp = (f) => {
  try {
    const st = fs.statSync(f);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
};

export function formatDate(d, fmt) {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = String(d.getFullYear());
  return fmt.replace('DD', dd).replace('MM', mm).replace('YYYY', yyyy);
}

export class Library {
  /**
   * @param {{db, paths, engine, settings, models, specs, papers, bus, log}} deps
   */
  constructor(deps) {
    Object.assign(this, deps);
    this.chains = new Map(); // key -> last queued job (see _serial)
  }

  /** Run one job at a time per key: a photo's composes, a sheet's renders. */
  _serial(key, fn) {
    const job = (this.chains.get(key) || Promise.resolve()).catch(() => {}).then(fn);
    this.chains.set(key, job);
    const forget = () => this.chains.get(key) === job && this.chains.delete(key);
    job.then(forget, forget);
    return job;
  }

  _getKv(key) {
    return this.db.get('SELECT value FROM kv WHERE key=@key', { key })?.value;
  }

  _setKv(key, value) {
    this.db.run('INSERT INTO kv(key,value) VALUES(@key,@value) ON CONFLICT(key) DO UPDATE SET value=@value', { key, value });
  }

  // ---------------------------------------------------------------- specs
  allSpecs() {
    const custom = parseJson(this.db.get("SELECT value FROM kv WHERE key='customSpecs'")?.value, []);
    return [...this.specs, ...custom.map((s) => ({ ...s, custom: true, group: 'Custom' }))];
  }

  spec(id) {
    return this.allSpecs().find((s) => s.id === id) || this.specs[0];
  }

  saveCustomSpec(spec) {
    const custom = parseJson(this.db.get("SELECT value FROM kv WHERE key='customSpecs'")?.value, []);
    const s = {
      id: spec.id || `custom-${newId().slice(0, 6)}`,
      name: String(spec.name || 'Custom size'),
      widthMm: Number(spec.widthMm),
      heightMm: Number(spec.heightMm),
      headRatio: Number(spec.headRatio ?? 0.75),
      topRatio: Number(spec.topRatio ?? 0.08),
      headRange: spec.headRange || null,
      background: spec.background || '#FFFFFF',
      straighten: spec.straighten !== false,
      // 'photo' = a regular photo (colour settings may apply); anything else is an ID photo, which is never colour-adjusted
      purpose: spec.purpose === 'photo' ? 'photo' : 'id',
    };
    if (!(s.widthMm > 5 && s.heightMm > 5 && s.widthMm < 400 && s.heightMm < 400)) throw new Error('Size must be between 5 and 400 mm');
    const i = custom.findIndex((c) => c.id === s.id);
    if (i >= 0) custom[i] = s;
    else custom.push(s);
    this.db.run("INSERT INTO kv(key,value) VALUES('customSpecs',@v) ON CONFLICT(key) DO UPDATE SET value=@v", { v: JSON.stringify(custom) });
    this._invalidateSpec(s.id);
    this.bus.emit('specs:changed');
    return s;
  }

  deleteCustomSpec(id) {
    const custom = parseJson(this.db.get("SELECT value FROM kv WHERE key='customSpecs'")?.value, []).filter((c) => c.id !== id);
    this.db.run("INSERT INTO kv(key,value) VALUES('customSpecs',@v) ON CONFLICT(key) DO UPDATE SET value=@v", { v: JSON.stringify(custom) });
    this._invalidateSpec(id);
    this.bus.emit('specs:changed');
  }

  _invalidateSpec(specId) {
    const fallback = this.settings.get('photo.defaultSpec');
    for (const r of this.db.all('SELECT id, edit_json FROM photos WHERE deleted=0')) {
      if ((parseJson(r.edit_json, {}).specId || fallback) === specId) this._invalidateFinal(r.id);
    }
    this._changed();
  }

  // -------------------------------------------------------------- folders
  folders() {
    const rows = this.db.all(
      `SELECT f.*, (SELECT COUNT(*) FROM photos p WHERE p.folder_id=f.id AND p.deleted=0) AS photo_count
       FROM folders f WHERE f.deleted=0 ORDER BY f.name COLLATE NOCASE`,
    );
    return rows.map((r) => ({ id: r.id, name: r.name, parentId: r.parent_id, color: r.color, cloud: !!r.cloud, photoCount: r.photo_count, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  _folderCloud(id) {
    return !!this.db.get('SELECT cloud FROM folders WHERE id=@id', { id })?.cloud;
  }

  /** A folder and everything under it. Ends even if a sync has merged two moves into a loop. */
  _folderTree(id) {
    const ids = new Set([id]);
    for (const p of ids) for (const r of this.db.all('SELECT id FROM folders WHERE parent_id=@p AND deleted=0', { p })) ids.add(r.id);
    return [...ids];
  }

  // "Available in cloud" covers the whole tree under the folder
  _setTreeCloud(id, on) {
    const t = now();
    this.db.tx(() => {
      for (const f of this._folderTree(id)) {
        this.db.run('UPDATE folders SET cloud=@on, updated_at=@t WHERE id=@f', { f, on, t });
        this.db.run('UPDATE photos SET cloud=@on, updated_at=@t WHERE folder_id=@f AND deleted=0', { f, on, t });
      }
    });
    this.bus.emit('sync:dirty');
  }

  createFolder(name, parentId = null) {
    const id = newId();
    const t = now();
    this.db.run('INSERT INTO folders (id,name,parent_id,cloud,created_at,updated_at) VALUES (@id,@name,@parentId,@cloud,@t,@t)', {
      id,
      name: String(name || 'New folder').slice(0, 120),
      parentId,
      cloud: parentId && this._folderCloud(parentId) ? 1 : 0, // inside a cloud folder = a cloud folder
      t,
    });
    this._changed();
    return id;
  }

  renameFolder(id, name) {
    this.db.run('UPDATE folders SET name=@name, updated_at=@t WHERE id=@id', { id, name: String(name).slice(0, 120), t: now() });
    this._changed();
  }

  moveFolder(id, parentId) {
    if (id === parentId) return;
    if (parentId && this._folderTree(id).includes(parentId)) throw new Error('A folder cannot be moved into one of its own sub-folders');
    this.db.run('UPDATE folders SET parent_id=@parentId, updated_at=@t WHERE id=@id', { id, parentId, t: now() });
    if (parentId && this._folderCloud(parentId)) this._setTreeCloud(id, true);
    this._changed();
  }

  /** Removes the folder and the folders under it. The photos and sheets inside are NOT deleted: they go back to "All photos",
   *  as the confirmation says (their cloud flag stays, like when a photo is moved out of a folder). */
  deleteFolder(id) {
    const ids = this._folderTree(id);
    const t = now();
    this.db.tx(() => {
      for (const f of ids) {
        for (const table of ['photos', 'sheets']) this.db.run(`UPDATE ${table} SET folder_id=NULL, updated_at=@t WHERE folder_id=@f AND deleted=0`, { f, t });
        this.db.run('UPDATE folders SET deleted=1, updated_at=@t WHERE id=@f', { f, t });
      }
    });
    this._changed();
    this.bus.emit('sync:dirty');
  }

  setFolderCloud(id, on) {
    this._setTreeCloud(id, on);
    this._changed();
  }

  // --------------------------------------------------------------- photos
  photoDto(r, specs = this.allSpecs()) {
    if (!r) return null;
    const v = r.updated_at;
    const dir = `photos/${r.id}`;
    // one folder listing per photo instead of a file check per picture
    let files = [];
    try {
      files = fs.readdirSync(this.paths.photoDir(r.id));
    } catch {
      /* nothing made for this photo yet */
    }
    const has = (f) => files.includes(f);
    const url = (rel) => `ephoto://lib/${rel}?v=${v}`;
    const result = parseJson(r.result_json);
    return {
      id: r.id,
      folderId: r.folder_id,
      name: r.name,
      customer: r.customer || '',
      phone: r.phone || '',
      notes: r.notes || '',
      status: r.status,
      error: r.error,
      width: r.width,
      height: r.height,
      model: r.model,
      hash: r.original_hash,
      result,
      edit: this.editFor(r, specs),
      cloud: !!r.cloud,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      urls: {
        original: url(this.paths.rel(this.paths.original(r.original_hash, r.original_ext))),
        thumb: has('thumb.jpg') ? url(`${dir}/thumb.jpg`) : null,
        work: result && has('work.jpg') ? url(`${dir}/work.jpg`) : null,
        cutout: result && has('cutout.png') ? url(`${dir}/cutout.png`) : null,
        mask: result && has('mask.png') ? url(`${dir}/mask.png`) : null,
        edited: has('edited.jpg') ? url(`${dir}/edited.jpg`) : null,
        final: has('final.jpg') ? `ephoto://lib/${dir}/final.jpg?v=${r.final_rev}` : null,
      },
    };
  }

  editFor(r, specs = this.allSpecs()) {
    const stored = parseJson(r.edit_json, {});
    const specId = stored.specId || this.settings.get('photo.defaultSpec');
    const spec = specs.find((s) => s.id === specId) || this.specs[0];
    return {
      specId: spec.id,
      background: stored.background || { type: 'solid', color: this.settings.get('photo.defaultBackground') || spec.background || '#FFFFFF' },
      crop: { headScale: 1, offsetX: 0, offsetY: 0, rotate: 0, straighten: this.settings.get('photo.autoStraighten'), ...(stored.crop || {}) },
      adjust: { brightness: 0, contrast: 0, saturation: 0, warmth: 0, ...(stored.adjust || {}) },
      caption: {
        enabled: !!spec.captionDefault,
        name: r.name.replace(/\.[^.]+$/, ''),
        date: formatDate(new Date(r.created_at), this.settings.get('photo.dateFormat') || 'DD/MM/YYYY'),
        heightRatio: 0.16,
        ...(stored.caption || {}),
      },
      copies: stored.copies || this.settings.get('batch.copies') || 8,
      develop: normalizeDevelop(stored.develop),
    };
  }

  photos({ folderId = undefined, search = '', status = '', limit = -1 } = {}) {
    // limit -1 = everything: the app filters on screen, so a cut-off list would hide photos
    const where = ['deleted=0'];
    const p = { limit };
    if (folderId !== undefined) {
      if (folderId === null) where.push('folder_id IS NULL');
      else {
        where.push('folder_id=@folderId');
        p.folderId = folderId;
      }
    }
    if (search) {
      where.push('(name LIKE @q OR customer LIKE @q OR phone LIKE @q OR notes LIKE @q)');
      p.q = `%${search}%`;
    }
    if (status) {
      where.push('status=@status');
      p.status = status;
    }
    const specs = this.allSpecs(); // once for the whole list, not once per photo
    return this.db.all(`SELECT * FROM photos WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT @limit`, p).map((r) => this.photoDto(r, specs));
  }

  photo(id) {
    return this.photoDto(this.db.get('SELECT * FROM photos WHERE id=@id', { id }));
  }

  _row(id) {
    const r = this.db.get('SELECT * FROM photos WHERE id=@id AND deleted=0', { id });
    if (!r) throw new Error('Photo not found');
    return r;
  }

  /** Expand files + folders into image paths (recursive, one level of sanity limits). */
  collectImages(inputs, max = 5000) {
    const out = [];
    const walk = (p, depth) => {
      if (out.length >= max) return;
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        return;
      }
      if (st.isDirectory()) {
        if (depth > 4) return;
        for (const name of fs.readdirSync(p)) if (!name.startsWith('.')) walk(path.join(p, name), depth + 1);
      } else if (IMAGE_EXT.has(path.extname(p).toLowerCase())) out.push(p);
    };
    for (const p of inputs) walk(p, 0);
    return out;
  }

  async importFiles(inputs, folderId = null, { onProgress } = {}) {
    const files = this.collectImages(inputs);
    const ids = [];
    const errors = [];
    for (const [i, file] of files.entries()) {
      try {
        const id = newId();
        const dir = this.paths.photoDir(id);
        fs.mkdirSync(dir, { recursive: true });
        const info = await this.engine.call('image.inspect', { input: file, thumb: path.join(dir, 'thumb.jpg'), size: 320 });
        const ext = path.extname(file).toLowerCase().replace('.jpeg', '.jpg');
        const dest = this.paths.original(info.hash, ext);
        // a different size is a copy that was cut short earlier: importing the file again repairs it
        if (!fs.existsSync(dest) || fs.statSync(dest).size !== fs.statSync(file).size) copyFileAtomic(file, dest);
        const t = now() + i; // keep import order stable
        this.db.run(
          `INSERT INTO photos (id,folder_id,name,original_hash,original_ext,width,height,status,created_at,updated_at)
           VALUES (@id,@folderId,@name,@hash,@ext,@w,@h,'new',@t,@t)`,
          { id, folderId, name: path.basename(file), hash: info.hash, ext, w: info.width, h: info.height, t },
        );
        if (folderId && this.db.get('SELECT cloud FROM folders WHERE id=@folderId', { folderId })?.cloud) {
          this.db.run('UPDATE photos SET cloud=1 WHERE id=@id', { id });
        }
        ids.push(id);
      } catch (e) {
        errors.push({ file, error: e.message });
        this.log?.warn?.(`Import failed for ${file}: ${e.message}`);
      }
      onProgress?.({ done: i + 1, total: files.length });
    }
    this._changed();
    return { ids, errors, total: files.length };
  }

  updatePhoto(id, patch) {
    const allowed = ['name', 'customer', 'phone', 'notes'];
    const sets = [];
    const p = { id, t: now() };
    for (const k of allowed)
      if (k in patch) {
        sets.push(`${k}=@${k}`);
        p[k] = String(patch[k] ?? '').slice(0, 500);
      }
    if (!sets.length) return this.photo(id);
    this.db.run(`UPDATE photos SET ${sets.join(',')}, updated_at=@t WHERE id=@id`, p);
    if ('name' in patch) this._invalidateFinal(id); // the caption prints the name by default
    this._photoChanged(id);
    return this.photo(id);
  }

  movePhotos(ids, folderId) {
    const t = now();
    // moved into a cloud folder = available in cloud. Moving out keeps the flag, so no cloud copy is removed.
    const cloud = !!folderId && this._folderCloud(folderId);
    this.db.tx(() => {
      for (const id of ids) {
        this.db.run('UPDATE photos SET folder_id=@folderId, updated_at=@t WHERE id=@id', { id, folderId, t });
        if (cloud) this.db.run('UPDATE photos SET cloud=1 WHERE id=@id', { id });
      }
    });
    this._changed();
    if (cloud) this.bus.emit('sync:dirty');
  }

  deletePhotos(ids) {
    const t = now();
    for (const id of ids) {
      const r = this.db.get('SELECT original_hash, original_ext FROM photos WHERE id=@id', { id });
      this.db.run('UPDATE photos SET deleted=1, updated_at=@t WHERE id=@id', { id, t });
      fs.rmSync(this.paths.photoDir(id), { recursive: true, force: true });
      if (r) {
        const still = this.db.get('SELECT 1 AS x FROM photos WHERE original_hash=@h AND deleted=0 LIMIT 1', { h: r.original_hash });
        if (!still) fs.rmSync(this.paths.original(r.original_hash, r.original_ext), { force: true });
      }
    }
    this._changed();
    this.bus.emit('sync:dirty');
  }

  setPhotosCloud(ids, on) {
    const t = now();
    this.db.tx(() => {
      for (const id of ids) this.db.run('UPDATE photos SET cloud=@on, updated_at=@t WHERE id=@id', { id, on, t });
    });
    this._changed();
    this.bus.emit('sync:dirty');
  }

  saveEdit(id, edit) {
    const r = this._row(id);
    // image-editor edits only change through applyDevelop (they need a re-render), so a photo
    // editor that still holds an older copy can never overwrite them
    const { develop: _ignored, ...patch } = edit || {};
    const merged = { ...parseJson(r.edit_json, {}), ...patch };
    this.db.run('UPDATE photos SET edit_json=@e, updated_at=@t WHERE id=@id', { id, e: merged, t: now() });
    this._invalidateFinal(id);
    this._photoChanged(id);
    return this.photo(id);
  }

  // final.jpg is a cache of (cut-out + size + edit + settings + DPI). Drop it when an input changes so the UI shows
  // no outdated print. Printing also compares signatures, which covers what is not caught here (settings, sync).
  _invalidateFinal(id) {
    fs.rmSync(this.paths.photoFile(id, 'final.jpg'), { force: true });
    this.db.run('DELETE FROM kv WHERE key=@a OR key=@b', { a: `finalDpi:${id}`, b: `finalSig:${id}` });
  }

  // --------------------------------------------------------- image editor
  /** What background removal reads: the image-editor result if there is one, else the original. */
  sourcePath(r) {
    const edited = this.paths.photoFile(r.id, 'edited.jpg');
    return fs.existsSync(edited) ? edited : this.paths.original(r.original_hash, r.original_ext);
  }

  /** Editor proxy of the ORIGINAL (~2400 px) with the retouch strokes applied by the engine. */
  async developPreview(id, retouch = []) {
    const r = this._row(id);
    const dir = this.paths.photoDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const res = await this.engine.call('develop.preview', {
      input: this.paths.original(r.original_hash, r.original_ext),
      rawOut: path.join(dir, 'proxy.jpg'),
      retouchedOut: path.join(dir, 'proxy-retouch.jpg'),
      maxSide: PROXY_MAX_SIDE,
      retouch: normalizeDevelop({ retouch }).retouch,
    });
    const stamp = (f) => `ephoto://lib/photos/${id}/${f}?v=${Math.round(fs.statSync(path.join(dir, f)).mtimeMs)}`;
    return {
      raw: { url: stamp('proxy.jpg'), width: res.raw.width, height: res.raw.height },
      retouched: res.retouched ? { url: stamp('proxy-retouch.jpg') } : null,
      full: res.full,
      retouch: res.retouch,
    };
  }

  /**
   * Save an image-editor edit: render it at full size into edited.jpg (or remove it when the edit
   * is empty). Returns whether background removal has to run again.
   */
  applyDevelop(id, develop, opts) {
    // one at a time, so the edited.jpg on disk and the saved settings always come from the same call
    return this._serial(`develop:${id}`, () => this._applyDevelop(id, develop, opts));
  }

  async _applyDevelop(id, develop, { onProgress } = {}) {
    const r = this._row(id);
    const d = normalizeDevelop(develop);
    const edited = this.paths.photoFile(id, 'edited.jpg');
    fs.mkdirSync(this.paths.photoDir(id), { recursive: true });
    if (isIdentityDevelop(d)) fs.rmSync(edited, { force: true });
    else {
      const G = developGeometry(d.geometry, r.width, r.height);
      if (G.outW < 16 || G.outH < 16) throw new Error('The crop is too small');
      await this.engine.call(
        'develop.render',
        {
          input: this.paths.original(r.original_hash, r.original_ext),
          out: edited,
          W: r.width,
          H: r.height,
          M: G.M,
          outW: G.outW,
          outH: G.outH,
          adjust: d.adjust,
          retouch: d.retouch,
          proxyLong: PROXY_MAX_SIDE,
          quality: 95,
        },
        { onProgress },
      );
    }
    // read again: the photo may have been edited while the engine was rendering
    const stored = parseJson(this._row(id).edit_json, {});
    this.db.run('UPDATE photos SET edit_json=@e, updated_at=@t WHERE id=@id', { id, e: { ...stored, develop: isIdentityDevelop(d) ? undefined : d }, t: now() });
    this._invalidateFinal(id);
    if (r.status !== 'done') {
      // not processed yet: the gallery thumbnail should show the edited picture
      await this.engine.call('image.inspect', { input: this.sourcePath(r), thumb: this.paths.photoFile(id, 'thumb.jpg'), size: 320 }).catch(() => {});
    }
    this._photoChanged(id);
    this.bus.emit('sync:dirty');
    const reprocess = r.status === 'done' || r.status === 'error' || (r.status === 'new' && !!this.settings.get('ai.autoProcess'));
    return { photo: this.photo(id), reprocess };
  }

  // ------------------------------------------------------------ processing
  processOptions() {
    const model = this.models.resolve(this.settings.get('ai.model'));
    const adapt = !!this.settings.get('ai.autoTune');
    // the fine-hair add-on: sent only when it is installed and the setting is on; the engine uses it in Maximum quality
    const matte = this.settings.get('ai.matting') ? this.models.resolveMatting() : null;
    return {
      model,
      matte,
      // "Adapt to this PC": the engine caps the settings to the PC, retries a photo that runs out of memory one
      // step lighter and, if needed, with these lighter installed models (engine/ephoto_engine/adaptive.py)
      adapt,
      fallbackModels: adapt ? this.models.fallbacks(model) : [],
      device: this.settings.get('ai.device'),
      quality: this.settings.get('ai.quality'),
      framing: this.settings.get('ai.framing'),
      threads: this.settings.get('ai.threads') || undefined,
      // only sent when on: the engine turns the hair pass on by itself in "max" quality
      hairPass: this.settings.get('ai.hairPass') ? true : undefined,
      refine: {
        hardness: this.settings.get('refine.hardness'),
        hairKeep: this.settings.get('refine.keepHair'),
        fillHoles: this.settings.get('refine.fillHoles'),
        removeIslands: this.settings.get('refine.removeIslands'),
      },
    };
  }

  /** Run background removal for one photo. Reuses results of identical photos (same hash + settings). */
  async processPhoto(id, { onProgress, signal, force = false } = {}) {
    const r = this._row(id);
    const opts = this.processOptions();
    const modelId = opts.model?.id || 'classic';
    const dir = this.paths.photoDir(id);
    // the settings that change what photo.process makes of the same picture
    const optionsKey = JSON.stringify([modelId, opts.matte?.id || null, opts.quality, opts.framing, opts.refine, !!opts.hairPass, opts.adapt]);
    this.db.run("UPDATE photos SET status='processing', error=NULL, updated_at=@t WHERE id=@id", { id, t: now() });
    this._photoChanged(id);
    try {
      let result = null;
      const edited = fs.existsSync(this.paths.photoFile(id, 'edited.jpg'));
      if (!force && !edited) {
        const twins = this.db.all(
          `SELECT id, result_json FROM photos WHERE original_hash=@h AND id<>@id AND status='done' AND model=@m AND deleted=0`,
          { h: r.original_hash, id, m: modelId },
        );
        const files = ['work.jpg', 'cutout.png', 'mask.png', 'thumb.jpg'];
        for (const twin of twins) {
          const res = parseJson(twin.result_json);
          // only a cut-out made from the untouched original with the same settings, and not brushed by hand since
          if (res?.optionsKey !== optionsKey || res.fromEdited || res.manualMask) continue;
          if (!files.every((f) => fs.existsSync(this.paths.photoFile(twin.id, f)))) continue;
          fs.mkdirSync(dir, { recursive: true });
          for (const f of files) fs.copyFileSync(this.paths.photoFile(twin.id, f), path.join(dir, f));
          result = { ...res, reused: twin.id };
          break;
        }
      }
      if (!result) {
        const call = this.engine.call(
          'photo.process',
          {
            input: this.sourcePath(r),
            outDir: dir,
            model: opts.model,
            adapt: opts.adapt,
            fallbackModels: opts.fallbackModels,
            matte: opts.matte,
            device: opts.device,
            quality: opts.quality,
            framing: opts.framing,
            threads: opts.threads,
            hairPass: opts.hairPass,
            refine: opts.refine,
          },
          { onProgress, signal },
        );
        result = await call;
        result.quality = opts.quality;
        result.matteAsked = opts.matte?.id || null;
        result.optionsKey = optionsKey;
        result.fromEdited = edited;
      }
      delete result.paths; // paths are derived from the photo id
      this.db.run("UPDATE photos SET status='done', model=@m, result_json=@res, error=NULL, updated_at=@t WHERE id=@id", {
        id,
        m: result.model || modelId,
        res: result,
        t: now(),
      });
      this._invalidateFinal(id); // made from the previous cut-out
      this._photoChanged(id);
      this.bus.emit('sync:dirty');
      return result;
    } catch (e) {
      const cancelled = e.code === -32800;
      this.db.run('UPDATE photos SET status=@s, error=@err, updated_at=@t WHERE id=@id', {
        id,
        s: cancelled ? 'new' : 'error',
        err: cancelled ? null : e.message,
        t: now(),
      });
      this._photoChanged(id);
      throw e;
    }
  }

  cropFor(photo, spec) {
    const e = photo.edit;
    return computeCrop(photo.result?.face || null, photo.result?.work || { width: photo.width, height: photo.height }, spec, {
      ...e.crop,
      captionRatio: e.caption.enabled ? e.caption.heightRatio : 0,
    });
  }

  /** Everything photo.compose needs except where to write, from the photo as it is now. */
  _composeRequest(id, dpi) {
    const photo = this.photo(id);
    if (!photo || photo.status !== 'done') throw new Error('Remove the background first');
    const spec = this.spec(photo.edit.specId);
    const { crop, warnings } = this.cropFor(photo, spec);
    const e = photo.edit;
    const request = {
      cutout: this.paths.photoFile(id, 'cutout.png'),
      work: this.paths.photoFile(id, 'work.jpg'),
      crop,
      dpi,
      outW: mmToPx(spec.widthMm, dpi),
      outH: mmToPx(spec.heightMm, dpi),
      background: e.background,
      adjust: e.adjust,
      caption: e.caption,
      sharpen: { amount: this.settings.get('photo.sharpen'), radius: 0.8 },
    };
    return { request, warnings };
  }

  // changes whenever anything that goes into the print changes: the request, or the cut-out files themselves
  _composeSignature({ cutout, work, ...request }) {
    return sha1(JSON.stringify([request, fileStamp(cutout), fileStamp(work)]));
  }

  /** Render the print-ready single photo (final.jpg) at the given DPI. */
  composePhoto(id, { dpi } = {}) {
    const at = dpi || this.settings.get('print.dpi');
    return this._serial(`compose:${id}`, () => this._composeFinal(id, at));
  }

  async _composeFinal(id, dpi) {
    const final = this.paths.photoFile(id, 'final.jpg');
    const tmp = this.paths.tmp(`final-${id}-${newId()}.jpg`);
    try {
      for (let attempt = 1; ; attempt++) {
        const { request, warnings } = this._composeRequest(id, dpi);
        const signature = this._composeSignature(request);
        const res = await this.engine.call('photo.compose', { ...request, out: tmp, format: 'jpg' });
        // edited while it was being composed: compose again instead of publishing an outdated print
        if (attempt < 3 && this._composeSignature(this._composeRequest(id, dpi).request) !== signature) continue;
        renameReplace(tmp, final);
        this.db.run('UPDATE photos SET final_rev=final_rev+1 WHERE id=@id', { id });
        this._setKv(`finalDpi:${id}`, String(dpi));
        this._setKv(`finalSig:${id}`, signature);
        this._photoChanged(id);
        this.bus.emit('photo:files-changed', id);
        return { ...res, path: final, warnings };
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  finalDpi(id) {
    return Number(this._getKv(`finalDpi:${id}`) || 0);
  }

  /** A final.jpg at this DPI that matches the photo as it is now; composes one if there is none. */
  async ensureFinal(id, dpi) {
    const file = this.paths.photoFile(id, 'final.jpg');
    if (fs.existsSync(file)) {
      const { request } = this._composeRequest(id, dpi);
      // without the cut-out it cannot be composed again, so the resolution is all there is to check
      const current = fileStamp(request.cutout) && fileStamp(request.work) ? this._getKv(`finalSig:${id}`) === this._composeSignature(request) : this.finalDpi(id) === dpi;
      if (current) return file;
    }
    await this.composePhoto(id, { dpi });
    return file;
  }

  /** Compose to a file of the user's choice. Queued with final.jpg, so the two never overlap. */
  _composeTo(id, dpi, out) {
    return this._serial(`compose:${id}`, async () => {
      const { request, warnings } = this._composeRequest(id, dpi);
      const res = await this.engine.call('photo.compose', { ...request, out, format: path.extname(out).slice(1) || 'jpg' });
      return { ...res, warnings };
    });
  }

  /** The size in pixels the finished photo has at a print DPI, without rendering it (Enhance to 2K plans from this). */
  finishedSize(id, dpi) {
    const photo = this.photo(id);
    if (!photo) throw new Error('Photo not found');
    const spec = this.spec(photo.edit.specId);
    const d = Number(dpi || this.settings.get('print.dpi'));
    return { width: mmToPx(spec.widthMm, d), height: mmToPx(spec.heightMm, d), dpi: d, spec, ready: photo.status === 'done' };
  }

  async exportPhoto(id, dest, { dpi, format } = {}) {
    const ext = (format || path.extname(dest).slice(1) || 'jpg').toLowerCase();
    const file = dest.endsWith(`.${ext}`) ? dest : `${dest}.${ext}`;
    return this._composeTo(id, dpi || this.settings.get('print.dpi'), file);
  }

  async exportDigital(id, dest) {
    const photo = this.photo(id);
    const spec = this.spec(photo.edit.specId);
    if (!spec.digital) throw new Error(`${spec.name} has no online-upload size`);
    const tmp = this.paths.tmp(`${id}_digital_${newId()}.jpg`);
    try {
      await this._composeTo(id, 600, tmp);
      return await this.engine.call('photo.exportDigital', { input: tmp, out: dest, ...spec.digital });
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  async exportCutout(id, dest) {
    fs.copyFileSync(this.paths.photoFile(id, 'cutout.png'), dest);
    return { path: dest };
  }

  /** Save the brush-edited mask from the editor and recompute clean edges. */
  async saveMask(id, pngBuffer) {
    const maskPath = this.paths.photoFile(id, 'mask.png');
    fs.writeFileSync(maskPath, pngBuffer);
    await this.engine.call('photo.refineMask', { work: this.paths.photoFile(id, 'work.jpg'), mask: maskPath, outDir: this.paths.photoDir(id) });
    this._invalidateFinal(id);
    const result = parseJson(this._row(id).result_json);
    this.db.run('UPDATE photos SET result_json=@res, updated_at=@t WHERE id=@id', { id, res: result && { ...result, manualMask: true }, t: now() });
    this._photoChanged(id);
    return this.photo(id);
  }

  // --------------------------------------------------------------- sheets
  sheetDto(r) {
    if (!r) return null;
    const files = parseJson(r.files_json, null);
    return {
      id: r.id,
      folderId: r.folder_id,
      name: r.name,
      customer: r.customer || '',
      paperId: r.paper_id,
      dpi: r.dpi,
      options: parseJson(r.options_json, {}),
      items: parseJson(r.items_json, []),
      layout: parseJson(r.layout_json, null),
      files: files && {
        ...files,
        pageUrls: (files.pages || []).map((p) => `ephoto://lib/${p}?v=${r.updated_at}`),
      },
      amount: r.amount,
      printedCount: r.printed_count,
      cloud: !!r.cloud,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  sheets({ limit = 500 } = {}) {
    return this.db.all('SELECT * FROM sheets WHERE deleted=0 ORDER BY updated_at DESC LIMIT @limit', { limit }).map((r) => this.sheetDto(r));
  }

  sheet(id) {
    return this.sheetDto(this.db.get('SELECT * FROM sheets WHERE id=@id', { id }));
  }

  sheetDefaults() {
    return {
      margin: this.settings.get('print.margin'),
      gap: this.settings.get('print.gap'),
      cutGuides: this.settings.get('print.cutGuides'),
      align: this.settings.get('print.align'),
      orientation: 'auto',
      footer: this.settings.get('print.footer'),
    };
  }

  saveSheet({ id, name, customer, folderId = null, paperId, dpi, options, items }) {
    const t = now();
    const isNew = !id;
    id = id || newId();
    const opts = { ...this.sheetDefaults(), ...(options || {}) };
    const clean = (items || []).filter((it) => it.photoId && it.copies > 0).map((it) => ({ photoId: it.photoId, copies: Math.min(500, Math.floor(it.copies)) }));
    const price = this.settings.get('profile.pricePerSheet');
    const layout = this.computeLayout(paperId, opts, clean);
    const amount = price ? price * Math.max(1, layout.pages.length) : null;
    const p = {
      id,
      name: name || `Sheet ${new Date(t).toLocaleDateString('en-IN')}`,
      customer: customer || '',
      folderId,
      paperId: paperId || this.settings.get('print.paper'),
      dpi: Number(dpi || this.settings.get('print.dpi')),
      opts,
      items: clean,
      layout,
      amount,
      t,
    };
    if (isNew) {
      this.db.run(
        `INSERT INTO sheets (id,folder_id,name,customer,paper_id,dpi,options_json,items_json,layout_json,amount,created_at,updated_at)
         VALUES (@id,@folderId,@name,@customer,@paperId,@dpi,@opts,@items,@layout,@amount,@t,@t)`,
        p,
      );
    } else {
      this.db.run(
        `UPDATE sheets SET name=@name, customer=@customer, folder_id=@folderId, paper_id=@paperId, dpi=@dpi, options_json=@opts,
         items_json=@items, layout_json=@layout, amount=@amount, files_json=NULL, updated_at=@t WHERE id=@id`,
        p,
      );
    }
    this.bus.emit('sheets:changed', id);
    return this.sheet(id);
  }

  computeLayout(paperId, options, items) {
    const paper = this.papers.find((p) => p.id === paperId) || this.papers[0];
    const layItems = items.map((it) => {
      const row = this.db.get('SELECT edit_json, name, created_at FROM photos WHERE id=@id', { id: it.photoId });
      const spec = this.spec(parseJson(row?.edit_json, {}).specId || this.settings.get('photo.defaultSpec'));
      return { w: spec.widthMm, h: spec.heightMm, copies: it.copies, photoId: it.photoId };
    });
    return layoutSheet({ paper, items: layItems, margin: options.margin, gap: options.gap, orientation: options.orientation, align: options.align });
  }

  /** Make sure every photo on the sheet has a final at the sheet DPI, and work out the pages. */
  async _prepareSheet(s) {
    if (!s) throw new Error('Sheet not found');
    if (!s.items.length) throw new Error('Add at least one photo');
    for (const it of s.items) {
      const p = this.photo(it.photoId);
      if (!p || p.status !== 'done') throw new Error(`"${p?.name || it.photoId}" is not processed yet`);
      await this.ensureFinal(it.photoId, s.dpi);
    }
    const layout = this.computeLayout(s.paperId, s.options, s.items);
    const pages = layout.pages.map((pg) => ({
      placements: pg.placements.map((pl) => ({ ...pl, src: this.paths.photoFile(s.items[pl.item].photoId, 'final.jpg') })),
    }));
    return { layout, pages };
  }

  _sheetRequest(s, layout, pages, outDir, formats) {
    const studio = this.settings.get('profile.studioName');
    return {
      paper: { w: layout.paperW, h: layout.paperH },
      dpi: s.dpi,
      pages,
      cutGuides: s.options.cutGuides,
      outDir,
      baseName: 'sheet',
      formats,
      footer: s.options.footer && studio ? studio : null,
      title: s.name,
    };
  }

  // changes when a page would come out differently: layout, sheet options, or any photo on it
  _sheetSignature(s, layout, pages) {
    const sources = pages.flatMap((pg) => pg.placements.map((pl) => fileStamp(pl.src)));
    return sha1(JSON.stringify([this._sheetRequest(s, layout, pages, '', []), sources]));
  }

  renderSheet(id, opts) {
    return this._serial(`sheet:${id}`, () => this._renderSheet(id, opts));
  }

  async _renderSheet(id, { onProgress } = {}) {
    const inputs = (s) => JSON.stringify([s.name, s.paperId, s.dpi, s.options, s.items]);
    const tmp = this.paths.tmp(`render-${id}-${newId()}`);
    try {
      for (let attempt = 1; ; attempt++) {
        const s = this.sheet(id);
        const { layout, pages } = await this._prepareSheet(s);
        const signature = this._sheetSignature(s, layout, pages);
        // the sheet kept in the library, previewed and printed with the Print button is always plain sRGB: the Windows
        // printer driver does the colour for it. Colour-converted copies are made for export only (renderSheetColour).
        const r = await this.engine.call('sheet.render', this._sheetRequest(s, layout, pages, tmp, ['jpg', 'pdf']), { onProgress });
        const row = this.db.get('SELECT deleted FROM sheets WHERE id=@id', { id });
        if (!row || row.deleted) throw new Error('Sheet not found');
        if (attempt < 3 && inputs(this.sheet(id)) !== inputs(s)) continue; // saved again while rendering
        const published = this._publishSheetFiles(id, r);
        const files = {
          pages: published.pages.map((f) => this.paths.rel(f)),
          pdf: published.pdf ? this.paths.rel(published.pdf) : null,
          paperW: layout.paperW,
          paperH: layout.paperH,
          orientation: layout.orientation,
          pixelSize: r.pixelSize,
          sig: signature,
        };
        this.db.run('UPDATE sheets SET files_json=@f, layout_json=@l, updated_at=@t WHERE id=@id', { id, f: files, l: layout, t: now() });
        this.bus.emit('sheets:changed', id);
        return this.sheet(id);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Move a finished render into the sheet's folder. The old files stay until the new ones exist.
  _publishSheetFiles(id, rendered) {
    const dir = this.paths.sheetDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const move = (from) => {
      const to = path.join(dir, path.basename(from));
      renameReplace(from, to);
      return to;
    };
    try {
      const pages = rendered.files.map(move);
      const pdf = rendered.pdf ? move(rendered.pdf) : null;
      const keep = new Set([...pages, pdf].filter(Boolean).map((f) => path.basename(f)));
      for (const f of fs.readdirSync(dir)) if (!keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
      return { pages, pdf };
    } catch (e) {
      // half replaced: forget the files so that the next print renders again
      this.db.run('UPDATE sheets SET files_json=NULL WHERE id=@id', { id });
      throw e;
    }
  }

  // can this photo's print be composed on this PC?
  _canCompose(photoId) {
    const row = this.db.get('SELECT 1 AS x FROM photos WHERE id=@photoId AND deleted=0', { photoId });
    return !!row && ['cutout.png', 'work.jpg'].every((f) => fs.existsSync(this.paths.photoFile(photoId, f)));
  }

  /**
   * The rendered sheet, rendered again if it no longer matches its photos. A sheet whose photos are not on this PC
   * (synced without them, or deleted since) keeps the pages it has.
   */
  async ensureSheet(id) {
    const s = this.sheet(id);
    if (!s) throw new Error('Sheet not found');
    const rendered = s.files?.pages?.length && [...s.files.pages, s.files.pdf].filter(Boolean).every((f) => fs.existsSync(this.paths.abs(f)));
    if (!rendered) return this.renderSheet(id);
    if (!s.items.every((it) => this._canCompose(it.photoId))) return s;
    const { layout, pages } = await this._serial(`sheet:${id}`, () => this._prepareSheet(s));
    return s.files.sig === this._sheetSignature(s, layout, pages) ? s : this.renderSheet(id);
  }

  // ---------------------------------------------------------- print colour
  /** Sizes (specs) of the photos on a sheet. */
  _sheetSpecs(items) {
    return items.map((it) => {
      const row = this.db.get('SELECT edit_json FROM photos WHERE id=@id', { id: it.photoId });
      return this.spec(parseJson(row?.edit_json, {}).specId || this.settings.get('photo.defaultSpec'));
    });
  }

  /**
   * What the colour settings do for this sheet's exports.
   * @returns {{mode, applied: boolean, locked: boolean, reason: string|null, error: string|null, cfg: object|null, label: string, profileName: string|null}}
   */
  sheetColour(sheetOrId) {
    const s = typeof sheetOrId === 'string' ? this.sheet(sheetOrId) : sheetOrId;
    const mode = this.settings.get('print.colourMode') || 'off';
    const out = { mode, applied: false, locked: false, reason: null, error: null, cfg: null, label: describeColour('off'), profileName: null };
    if (mode === 'off' || !s) return out;
    const lock = colourLock(this._sheetSpecs(s.items));
    if (lock.locked) return { ...out, locked: true, reason: lock.reason, label: 'Plain sRGB (ID photos are never colour-adjusted)' };
    const profileId = this.settings.get('print.colourProfile');
    const entry = mode === 'profile' && profileId ? this.profiles?.get(profileId) : null;
    const r = colourConfig((k) => this.settings.get(k), mode === 'profile' ? this.profiles?.pathOf(profileId) || null : null);
    if (!r.ok) return { ...out, error: r.error };
    return { ...out, applied: !!r.cfg, cfg: r.cfg, profileName: entry?.name || null, label: describeColour(mode, entry?.name) };
  }

  /**
   * A colour-converted copy of the sheet for export, made in a scratch folder (the caller copies it where the user chose
   * and then deletes `dir`). Returns null when the colour settings do not apply to this sheet: export the plain files then.
   */
  async renderSheetColour(id, format, { onProgress } = {}) {
    const s = this.sheet(id);
    const info = this.sheetColour(s);
    if (info.error) throw new Error(info.error);
    if (!info.cfg) return null;
    const { layout, pages } = await this._prepareSheet(s);
    const dir = this.paths.tmp(`sheet-colour-${id}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      const r = await this.engine.call('sheet.render', { ...this._sheetRequest(s, layout, pages, dir, [format]), colour: info.cfg }, { onProgress });
      const { cfg, ...rest } = info;
      return { dir, files: r.files, pdf: r.pdf || null, colour: { ...rest, engine: r.colour || null } };
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  markPrinted(id, copies = 1) {
    this.db.run('UPDATE sheets SET printed_count=printed_count+@c, updated_at=@t WHERE id=@id', { id, c: copies, t: now() });
    this.bus.emit('sheets:changed', id);
  }

  deleteSheet(id) {
    this.db.run('UPDATE sheets SET deleted=1, updated_at=@t WHERE id=@id', { id, t: now() });
    fs.rmSync(this.paths.sheetDir(id), { recursive: true, force: true });
    this.bus.emit('sheets:changed', id);
    this.bus.emit('sync:dirty');
  }

  setSheetCloud(id, on) {
    this.db.run('UPDATE sheets SET cloud=@on, updated_at=@t WHERE id=@id', { id, on, t: now() });
    this.bus.emit('sheets:changed', id);
    this.bus.emit('sync:dirty');
  }

  // ---------------------------------------------------------------- stats
  stats() {
    const q = (sql) => this.db.get(sql)?.n || 0;
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    return {
      photos: q('SELECT COUNT(*) AS n FROM photos WHERE deleted=0'),
      processed: q("SELECT COUNT(*) AS n FROM photos WHERE deleted=0 AND status='done'"),
      sheets: q('SELECT COUNT(*) AS n FROM sheets WHERE deleted=0'),
      todayPhotos: this.db.get('SELECT COUNT(*) AS n FROM photos WHERE deleted=0 AND created_at>=@t', { t: startOfDay.getTime() })?.n || 0,
      todaySheets: this.db.get('SELECT COUNT(*) AS n FROM sheets WHERE deleted=0 AND created_at>=@t', { t: startOfDay.getTime() })?.n || 0,
      todayAmount: this.db.get('SELECT COALESCE(SUM(amount),0) AS n FROM sheets WHERE deleted=0 AND printed_count>0 AND updated_at>=@t', { t: startOfDay.getTime() })?.n || 0,
      cloud: q('SELECT COUNT(*) AS n FROM photos WHERE deleted=0 AND cloud=1'),
    };
  }

  _changed() {
    this.bus.emit('library:changed');
  }

  _photoChanged(id) {
    this.bus.emit('photo:updated', id);
  }
}
