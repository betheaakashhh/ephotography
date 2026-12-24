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

export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.heif']);
const now = () => Date.now();
export const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);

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
    this.composeChain = new Map(); // photoId -> promise (serialise composes per photo)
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
    this.bus.emit('specs:changed');
    return s;
  }

  deleteCustomSpec(id) {
    const custom = parseJson(this.db.get("SELECT value FROM kv WHERE key='customSpecs'")?.value, []).filter((c) => c.id !== id);
    this.db.run("INSERT INTO kv(key,value) VALUES('customSpecs',@v) ON CONFLICT(key) DO UPDATE SET value=@v", { v: JSON.stringify(custom) });
    this.bus.emit('specs:changed');
  }

  // -------------------------------------------------------------- folders
  folders() {
    const rows = this.db.all(
      `SELECT f.*, (SELECT COUNT(*) FROM photos p WHERE p.folder_id=f.id AND p.deleted=0) AS photo_count
       FROM folders f WHERE f.deleted=0 ORDER BY f.name COLLATE NOCASE`,
    );
    return rows.map((r) => ({ id: r.id, name: r.name, parentId: r.parent_id, color: r.color, cloud: !!r.cloud, photoCount: r.photo_count, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  createFolder(name, parentId = null) {
    const id = newId();
    const t = now();
    this.db.run('INSERT INTO folders (id,name,parent_id,created_at,updated_at) VALUES (@id,@name,@parentId,@t,@t)', {
      id,
      name: String(name || 'New folder').slice(0, 120),
      parentId,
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
    this.db.run('UPDATE folders SET parent_id=@parentId, updated_at=@t WHERE id=@id', { id, parentId, t: now() });
    this._changed();
  }

  deleteFolder(id) {
    // deletes sub-folders and their photos too
    const ids = [id];
    for (let i = 0; i < ids.length; i++) {
      for (const r of this.db.all('SELECT id FROM folders WHERE parent_id=@p AND deleted=0', { p: ids[i] })) ids.push(r.id);
    }
    const photoIds = [];
    for (const fid of ids) for (const r of this.db.all('SELECT id FROM photos WHERE folder_id=@f AND deleted=0', { f: fid })) photoIds.push(r.id);
    this.deletePhotos(photoIds);
    const t = now();
    this.db.tx(() => {
      for (const fid of ids) this.db.run('UPDATE folders SET deleted=1, updated_at=@t WHERE id=@fid', { fid, t });
    });
    this._changed();
  }

  setFolderCloud(id, on) {
    this.db.run('UPDATE folders SET cloud=@on, updated_at=@t WHERE id=@id', { id, on, t: now() });
    // photos inherit availability so they sync with the folder
    this.db.run('UPDATE photos SET cloud=@on, updated_at=@t WHERE folder_id=@id AND deleted=0', { id, on, t: now() });
    this._changed();
    this.bus.emit('sync:dirty');
  }

  // --------------------------------------------------------------- photos
  photoDto(r) {
    if (!r) return null;
    const v = r.updated_at;
    const dir = `photos/${r.id}`;
    const has = (f) => fs.existsSync(this.paths.photoFile(r.id, f));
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
      edit: this.editFor(r),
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

  editFor(r) {
    const stored = parseJson(r.edit_json, {});
    const specId = stored.specId || this.settings.get('photo.defaultSpec');
    const spec = this.spec(specId);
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

  photos({ folderId = undefined, search = '', status = '', limit = 2000 } = {}) {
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
    return this.db.all(`SELECT * FROM photos WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT @limit`, p).map((r) => this.photoDto(r));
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
        if (!fs.existsSync(dest)) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(file, dest);
        }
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
    this._photoChanged(id);
    return this.photo(id);
  }

  movePhotos(ids, folderId) {
    const t = now();
    this.db.tx(() => {
      for (const id of ids) this.db.run('UPDATE photos SET folder_id=@folderId, updated_at=@t WHERE id=@id', { id, folderId, t });
    });
    this._changed();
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

  // final.jpg is a cache of (cut-out + edit + DPI). Drop it whenever an input changes so
  // sheets never print a stale version; renderSheet / export recompose on demand.
  _invalidateFinal(id) {
    fs.rmSync(this.paths.photoFile(id, 'final.jpg'), { force: true });
    this.db.run('DELETE FROM kv WHERE key=@k', { k: `finalDpi:${id}` });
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
  async applyDevelop(id, develop, { onProgress } = {}) {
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
    const stored = parseJson(r.edit_json, {});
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
    this.db.run("UPDATE photos SET status='processing', error=NULL, updated_at=@t WHERE id=@id", { id, t: now() });
    this._photoChanged(id);
    try {
      let result = null;
      const edited = fs.existsSync(this.paths.photoFile(id, 'edited.jpg'));
      if (!force && !edited) {
        const twin = this.db.get(
          `SELECT id, result_json FROM photos WHERE original_hash=@h AND id<>@id AND status='done' AND model=@m AND deleted=0 LIMIT 1`,
          { h: r.original_hash, id, m: modelId },
        );
        const twinRes = twin && parseJson(twin.result_json);
        // a photo cut out with the fine-hair add-on is not the same result as one without it
        const sameMatte = (twinRes?.matteAsked || null) === (opts.matte?.id || null);
        if (twinRes && twinRes.quality === opts.quality && sameMatte && fs.existsSync(this.paths.photoFile(twin.id, 'cutout.png'))) {
          fs.mkdirSync(dir, { recursive: true });
          for (const f of ['work.jpg', 'cutout.png', 'mask.png', 'thumb.jpg']) fs.copyFileSync(this.paths.photoFile(twin.id, f), path.join(dir, f));
          result = { ...twinRes, reused: twin.id };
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
      }
      delete result.paths; // paths are derived from the photo id
      this.db.run("UPDATE photos SET status='done', model=@m, result_json=@res, error=NULL, updated_at=@t WHERE id=@id", {
        id,
        m: result.model || modelId,
        res: result,
        t: now(),
      });
      this._photoChanged(id);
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

  /** Render the print-ready single photo (final.jpg) at the given DPI. */
  async composePhoto(id, { dpi } = {}) {
    const prev = this.composeChain.get(id) || Promise.resolve();
    const job = prev.catch(() => {}).then(() => this._compose(id, dpi || this.settings.get('print.dpi')));
    this.composeChain.set(id, job);
    try {
      return await job;
    } finally {
      if (this.composeChain.get(id) === job) this.composeChain.delete(id);
    }
  }

  async _compose(id, dpi, out) {
    const photo = this.photo(id);
    if (!photo || photo.status !== 'done') throw new Error('Remove the background first');
    const spec = this.spec(photo.edit.specId);
    const { crop, warnings } = this.cropFor(photo, spec);
    const e = photo.edit;
    const target = out || this.paths.photoFile(id, 'final.jpg');
    const res = await this.engine.call('photo.compose', {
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
      out: target,
      format: path.extname(target).slice(1) || 'jpg',
    });
    if (!out) {
      this.db.run('UPDATE photos SET final_rev=final_rev+1 WHERE id=@id', { id });
      this.db.run("INSERT INTO kv(key,value) VALUES(@k,@v) ON CONFLICT(key) DO UPDATE SET value=@v", { k: `finalDpi:${id}`, v: String(dpi) });
      this._photoChanged(id);
    }
    return { ...res, warnings };
  }

  finalDpi(id) {
    return Number(this.db.get('SELECT value FROM kv WHERE key=@k', { k: `finalDpi:${id}` })?.value || 0);
  }

  async exportPhoto(id, dest, { dpi, format } = {}) {
    const ext = (format || path.extname(dest).slice(1) || 'jpg').toLowerCase();
    const file = dest.endsWith(`.${ext}`) ? dest : `${dest}.${ext}`;
    return this._compose(id, dpi || this.settings.get('print.dpi'), file);
  }

  async exportDigital(id, dest) {
    const photo = this.photo(id);
    const spec = this.spec(photo.edit.specId);
    if (!spec.digital) throw new Error(`${spec.name} has no online-upload size`);
    const tmp = this.paths.tmp(`${id}_digital_src.jpg`);
    await this._compose(id, 600, tmp);
    const r = await this.engine.call('photo.exportDigital', { input: tmp, out: dest, ...spec.digital });
    fs.rmSync(tmp, { force: true });
    return r;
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
    this.db.run('UPDATE photos SET updated_at=@t WHERE id=@id', { id, t: now() });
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
      if (!p.urls.final || this.finalDpi(it.photoId) !== s.dpi) await this.composePhoto(it.photoId, { dpi: s.dpi });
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

  async renderSheet(id, { onProgress } = {}) {
    const s = this.sheet(id);
    const { layout, pages } = await this._prepareSheet(s);
    const outDir = this.paths.sheetDir(id);
    fs.rmSync(outDir, { recursive: true, force: true });
    // the sheet kept in the library, previewed and printed with the Print button is always plain sRGB: the Windows
    // printer driver does the colour for it. Colour-converted copies are made for export only (renderSheetColour).
    const r = await this.engine.call('sheet.render', this._sheetRequest(s, layout, pages, outDir, ['jpg', 'pdf']), { onProgress });
    const files = {
      pages: r.files.map((f) => this.paths.rel(f)),
      pdf: r.pdf ? this.paths.rel(r.pdf) : null,
      paperW: layout.paperW,
      paperH: layout.paperH,
      orientation: layout.orientation,
      pixelSize: r.pixelSize,
    };
    this.db.run('UPDATE sheets SET files_json=@f, layout_json=@l, updated_at=@t WHERE id=@id', { id, f: files, l: layout, t: now() });
    this.bus.emit('sheets:changed', id);
    return this.sheet(id);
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
