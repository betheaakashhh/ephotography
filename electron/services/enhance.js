// Enhance to 2K (2.7.0), app side: which photos and files, which model, where the result goes.
// The engine does the enlarging (engine/ephoto_engine/enhance.py). This service:
//   - picks the upscaling model (settings + what is downloaded + what this PC's class may run),
//   - applies the ID lock (a library photo whose size is an ID size is never enhanced),
//   - prepares the picture: a library photo's finished result is composed fresh at the print DPI into a scratch
//     folder (the library's own files are never touched), a file from disk is used as it is,
//   - runs one item after another, reports progress, can be cancelled, and copies each result to where the person
//     chose. The scratch folder is deleted afterwards, also when something goes wrong.
import fs from 'node:fs';
import path from 'node:path';
import { describeResult, enhanceLock, suggestedName, TARGETS, uniqueName } from '../../shared/enhance.js';
import { isUpscale } from '../../shared/model-roles.js';

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.tif', '.tiff']);
const SCRATCH_PREFIX = 'enhance-';
const LIBRARY_FOLDERS = ['photos', 'originals', 'sheets', 'tmp'];

/** First folder of a path inside the data folder. Windows and macOS do not tell `Photos` from `photos` (and Windows drops a
 *  trailing dot or space), so there the guard compares in that way too. */
export function topFolder(rel, { caseFold = process.platform !== 'linux', sep = path.sep } = {}) {
  const first = String(rel).split(sep)[0];
  return caseFold ? first.toLowerCase().replace(/[. ]+$/, '') : first;
}
const STALE_MS = 30 * 60 * 1000;

/** Removes a file or folder; a file another program holds (antivirus, a preview) is retried, and a failure is only logged. */
function removeQuietly(p, log) {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    log?.warn?.(`Enhance: could not remove ${p}: ${e.message}`);
  }
}

/** The same file? Windows and macOS file names do not care about upper/lower case. */
function samePath(a, b) {
  const norm = (x) => (process.platform === 'linux' ? path.resolve(x) : path.resolve(x).toLowerCase());
  return norm(a) === norm(b);
}

/** Copies through a temporary name and renames, so that a full disk or a removed stick never leaves half a picture behind. */
function copyAtomic(from, to) {
  const part = `${to}.part`;
  try {
    fs.copyFileSync(from, part);
    fs.renameSync(part, to);
  } catch (e) {
    removeQuietly(part);
    throw e;
  }
}

export class EnhanceService {
  /**
   * @param {object} o
   * @param {object} o.engine EngineClient   @param {object} o.settings   @param {object} o.models ModelManager
   * @param {object} o.library Library       @param {object} o.paths      @param {object} o.bus  @param {object} [o.log]
   * @param {() => (object|null)} [o.getHardware] the engine's hardware report (null until the engine has started)
   */
  constructor({ engine, settings, models, library, paths, bus, log, getHardware }) {
    Object.assign(this, { engine, settings, models, library, paths, bus, log });
    this.getHardware = getHardware || (() => null);
    this.busy = false;
    this.cancelled = false;
    this.call = null;
  }

  // ----------------------------------------------------------------- status
  bigAllowed() {
    const caps = this.getHardware()?.caps;
    return caps && 'enhanceBig' in caps ? !!caps.enhanceBig : true; // unknown until the engine reports: the engine refuses what cannot run
  }

  choice() {
    return this.models.resolveUpscale(this.settings.get('enhance.model') || 'auto', this.bigAllowed());
  }

  /** What the Enhance tab needs to draw itself. */
  status() {
    const c = this.choice();
    const hw = this.getHardware();
    return {
      targets: TARGETS,
      models: this.models.list().filter(isUpscale).map((m) => ({ id: m.id, name: m.name, variant: m.variant || 'small', sizeMB: m.sizeMB, installed: m.installed })),
      model: c.model ? { id: c.model.id, name: c.model.name, variant: c.model.variant } : null,
      why: c.why,
      note: c.note,
      bigAllowed: this.bigAllowed(),
      tier: hw?.tier || null,
      busy: this.busy,
      target: this.settings.get('enhance.target') || '2k',
      format: this.settings.get('enhance.format') || 'jpg',
    };
  }

  // -------------------------------------------------------------- one item
  /** What an item is, without running anything: name, lock, size on disk or from the size entry. */
  describe(item) {
    if (item?.photoId) {
      const p = this.library.photo(item.photoId);
      if (!p) return { ok: false, name: 'Photo', error: 'Photo not found' };
      const spec = this.library.spec(p.edit.specId);
      const lock = enhanceLock(spec);
      const name = p.customer || p.name || 'photo';
      if (lock.locked) return { ok: false, locked: true, name, error: lock.reason, specName: spec?.name };
      if (p.status !== 'done') return { ok: false, name, error: 'Remove the background first: this photo has no finished result yet.' };
      return { ok: true, name, photo: p };
    }
    const file = item?.path;
    if (!file || !fs.existsSync(file)) return { ok: false, name: file ? path.basename(file) : 'File', error: 'The file is not there any more.' };
    if (!IMAGE_EXT.has(path.extname(file).toLowerCase())) return { ok: false, name: path.basename(file), error: 'This is not a picture file Enhance can open (JPG, PNG, WebP, BMP or TIFF).' };
    // the library's own pictures go in by photo, so that the ID lock applies; a loose copy of one would walk around it
    if (this._inLibraryFolders(file)) return { ok: false, name: path.basename(file), error: "This file is inside the app's library. Add the photo from the library list instead." };
    return { ok: true, name: path.basename(file, path.extname(file)), file };
  }

  _inLibraryFolders(file) {
    const root = this.paths.root;
    if (!root) return false;
    const rel = path.relative(root, path.resolve(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return LIBRARY_FOLDERS.includes(topFolder(rel));
  }

  /** Throws the reason when a run cannot start, so that nobody is asked where to save for nothing. */
  ready(items) {
    if (this.busy) throw new Error('Enhance to 2K is already running.');
    if (!Array.isArray(items) || !items.length) throw new Error('Choose at least one photo or file.');
    const c = this.choice();
    if (!c.model) throw new Error(c.why);
    if (items.length === 1) {
      const d = this.describe(items[0]);
      if (!d.ok) throw new Error(d.error);
    }
  }

  /** The size the result would have, and whether it fits in memory: {srcW, srcH, outW, outH, noop, reason, blocked, fits, ...} */
  async plan(item, target) {
    const d = this.describe(item);
    if (!d.ok) return { ok: false, locked: !!d.locked, error: d.error, name: d.name };
    const kind = this.choice().model?.kind || 'srvgg';
    const params = { target, model: { kind } };
    if (d.photo) {
      const f = this.library.finishedSize(item.photoId);
      Object.assign(params, { width: f.width, height: f.height });
    } else {
      params.input = d.file;
    }
    const r = await this.engine.call('enhance.plan', params);
    return { ok: true, name: d.name, ...r };
  }

  /** A before/after of the model on one window of the picture. Returns two ephoto:// urls. */
  async preview(item, { target, x = 0.5, y = 0.4 } = {}) {
    const d = this.describe(item);
    if (!d.ok) throw new Error(d.error);
    const c = this.choice();
    if (!c.model) throw new Error(c.why);
    const dir = this._scratch();
    try {
      const input = await this._source(d, item, dir, 0);
      const info = await this.engine.call('enhance.plan', { input, target, model: { kind: c.model.kind } });
      if (info.noop) return { noop: true, reason: info.reason };
      // show it at the scale the real result will have, so what is judged is what is made
      const r = await this.engine.call('enhance.preview', {
        input,
        outDir: dir,
        name: 'pv',
        x,
        y,
        scale: Math.min(info.scale, 4),
        model: { path: c.model.path, kind: c.model.kind },
        device: this.settings.get('ai.device') || 'auto',
        threads: this.settings.get('ai.threads') || undefined,
      });
      // the pictures outlive this call (the screen shows them), so they go to a folder of their own, kept tidy
      const keep = this.paths.tmp(`${SCRATCH_PREFIX}preview`);
      fs.mkdirSync(keep, { recursive: true });
      for (const n of fs.readdirSync(keep)) {
        try {
          if (Date.now() - fs.statSync(path.join(keep, n)).mtimeMs > 10 * 60 * 1000) fs.rmSync(path.join(keep, n), { force: true });
        } catch {
          /* already gone */
        }
      }
      const stamp = Date.now();
      const out = {};
      for (const k of ['before', 'after']) {
        const to = path.join(keep, `${k}-${stamp}.png`);
        fs.copyFileSync(r[k], to);
        out[k] = `ephoto://lib/${this.paths.rel(to)}?v=${stamp}`;
      }
      return { noop: false, ...out, width: r.width, height: r.height, scale: r.scale, ms: r.ms, model: c.model.name, gpuFallback: r.gpuFallback };
    } finally {
      removeQuietly(dir, this.log);
    }
  }

  // ------------------------------------------------------------------- run
  /**
   * Enhance items one after another.
   * @param {{items: Array<{photoId?: string, path?: string}>, target: string, format?: 'jpg'|'png',
   *          dest: {file?: string, dir?: string}}} o  one item -> dest.file, several -> dest.dir
   * @returns {Promise<{results: object[], done: number, skipped: number, failed: number, cancelled: boolean}>}
   */
  async run({ items, target, format = 'jpg', dest }) {
    if (this.busy) throw new Error('Enhance to 2K is already running.');
    if (!Array.isArray(items) || !items.length) throw new Error('Choose at least one photo or file.');
    if (!TARGETS.some((t) => t.id === target)) throw new Error('Choose a size: 2x, 2K or 4K.');
    const c = this.choice();
    if (!c.model) throw new Error(c.why);
    if (!dest?.file && !dest?.dir) throw new Error('Choose where to save the result.');
    format = format === 'png' ? 'png' : 'jpg';
    this.busy = true;
    this.cancelled = false;
    let scratch = null;
    const results = [];
    const emit = (index, name, phase, pct = 0) => this.bus?.emit('enhance:progress', { index, count: items.length, name, phase, pct });
    try {
      scratch = this._scratch();
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const d = this.describe(item);
        if (this.cancelled) {
          results.push({ index: i, name: d.name, status: 'cancelled' });
          continue;
        }
        if (!d.ok) {
          results.push({ index: i, name: d.name, status: d.locked ? 'locked' : 'failed', message: d.error });
          emit(i, d.name, 'done', 100);
          continue;
        }
        const out = path.join(scratch, `out-${i}.${format}`);
        try {
          emit(i, d.name, 'preparing', 0);
          const input = await this._source(d, item, scratch, i);
          if (this.cancelled) {
            results.push({ index: i, name: d.name, status: 'cancelled' });
            continue;
          }
          // where the result goes is known now: a result that would replace its own source is refused before the long work, not after
          const to = this._destination(dest, d.name, target, format, items.length);
          if (d.file && samePath(to, d.file)) throw new Error('The result would be saved over the original picture. Choose another name or folder.');
          this.call = this.engine.call(
            'enhance.run',
            {
              input,
              output: out,
              target,
              format,
              model: { path: c.model.path, kind: c.model.kind },
              device: this.settings.get('ai.device') || 'auto',
              threads: this.settings.get('ai.threads') || undefined,
            },
            { onProgress: (p) => emit(i, d.name, 'enhancing', p.pct ?? 0) },
          );
          const r = await this.call;
          this.call = null;
          if (r.noop) {
            results.push({ index: i, name: d.name, status: 'skipped', message: r.reason, result: r });
            emit(i, d.name, 'done', 100);
            continue;
          }
          emit(i, d.name, 'saving', 100);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          copyAtomic(out, to);
          results.push({ index: i, name: d.name, status: 'done', output: to, message: describeResult(r), result: r });
          this.log?.info?.(`Enhance: ${d.name} -> ${to} (${describeResult(r)})`);
        } catch (e) {
          this.call = null;
          if (this.cancelled) results.push({ index: i, name: d.name, status: 'cancelled' });
          else {
            this.log?.warn?.(`Enhance: ${d.name} failed: ${e.message}`);
            results.push({ index: i, name: d.name, status: 'failed', message: e.message, code: e.data?.code || e.code });
          }
        } finally {
          // one item at a time on disk: a long batch of 4K results must not fill the system drive
          removeQuietly(out, this.log);
          if (d.photo) removeQuietly(path.join(scratch, `src-${i}.jpg`), this.log);
        }
        emit(i, d.name, 'done', 100);
      }
    } finally {
      this.busy = false;
      this.call = null;
      if (scratch) removeQuietly(scratch, this.log);
    }
    const count = (s) => results.filter((r) => r.status === s).length;
    return { results, done: count('done'), skipped: count('skipped') + count('locked'), failed: count('failed'), cancelled: this.cancelled };
  }

  /** Stops the current item and skips the rest. */
  cancel() {
    if (!this.busy) return false;
    this.cancelled = true;
    this.call?.cancel?.();
    return true;
  }

  // ---------------------------------------------------------------- helpers
  /** The picture the engine reads: a library photo's finished result (composed fresh at the print DPI), or the file. */
  async _source(d, item, dir, index) {
    if (!d.photo) return d.file;
    const file = path.join(dir, `src-${index}.jpg`);
    await this.library.exportPhoto(item.photoId, file, { dpi: this.settings.get('print.dpi'), format: 'jpg' });
    return file;
  }

  _destination(dest, name, target, format, count) {
    if (count === 1 && dest.file) return dest.file;
    const dir = dest.dir || path.dirname(dest.file);
    return path.join(dir, uniqueName(suggestedName(name, target, format), (n) => fs.existsSync(path.join(dir, n))));
  }

  _scratch() {
    const dir = this.paths.tmp(`${SCRATCH_PREFIX}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Deletes old scratch folders (a crash can leave one behind). Safe to call at any time; skips one in use. */
  sweep({ all = false } = {}) {
    if (this.busy) return;
    const tmp = this.paths.tmp('');
    try {
      for (const n of fs.readdirSync(tmp)) {
        if (!n.startsWith(SCRATCH_PREFIX)) continue;
        const p = path.join(tmp, n);
        // at start-up everything goes, also the preview crops of a customer's photo that nobody needs any more
        if (all || Date.now() - fs.statSync(p).mtimeMs > STALE_MS) removeQuietly(p, this.log);
      }
    } catch {
      /* nothing to sweep */
    }
  }
}

