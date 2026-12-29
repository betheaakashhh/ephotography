// AI model manager: download (resumable), verify, import from USB, delete.
// Downloads use the injected fetch (Electron `net.fetch` in the app - it honours
// the system proxy and Windows certificate store, which Python often does not).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { chooseModel } from '../../shared/enhance.js';
import { allModels } from '../../shared/model-roles.js';
import { abortable } from './fsutil.js';

export class ModelManager {
  constructor({ dir, registry, engine, bus, fetchImpl, log, settings, stallMs = 60_000 }) {
    Object.assign(this, { dir, registry, engine, bus, log, settings, stallMs });
    this.fetch = fetchImpl || globalThis.fetch;
    this.active = new Map(); // id -> { ctrl, received, total, speed }
    fs.mkdirSync(dir, { recursive: true });
    this.gpuFile = path.join(dir, 'gpu-blocked.json');
    this.gpuBlocked = readJson(this.gpuFile, {}); // id -> { reason, at }
  }

  /** Every model the registry knows: background-removal networks first, then the optional add-ons (roles 'matting' and 'upscale'). */
  all() {
    return allModels(this.registry);
  }

  /** One registry entry (either kind) by id. */
  find(id) {
    return this.all().find((x) => x.id === id);
  }

  // ---------------------------------------------------- GPU -> CPU memory
  // A model that failed on this PC's GPU (e.g. DirectML "not enough memory" on an
  // integrated GPU) runs on CPU from then on, so it doesn't fail again on every launch.
  gpuBlockedPaths() {
    return this.all().filter((m) => this.gpuBlocked[m.id]).map((m) => this.file(m));
  }

  /** Called when the engine reports a GPU fallback. Returns the model entry (or null). */
  blockGpu(modelPath, reason) {
    const norm = (p) => path.resolve(p).toLowerCase();
    const m = this.all().find((x) => norm(this.file(x)) === norm(modelPath));
    if (!m) return null;
    this.gpuBlocked[m.id] = { reason, at: new Date().toISOString() };
    this._saveGpu();
    this.bus.emit('models:update', this.list());
    return m;
  }

  clearGpuBlock(id) {
    if (id) delete this.gpuBlocked[id];
    else this.gpuBlocked = {};
    this._saveGpu();
    this.bus.emit('models:update', this.list());
  }

  _saveGpu() {
    try {
      fs.writeFileSync(this.gpuFile, JSON.stringify(this.gpuBlocked, null, 2));
    } catch (e) {
      this.log?.warn?.(`Could not save GPU settings: ${e.message}`);
    }
  }

  file(m) {
    return path.join(this.dir, m.file);
  }

  installed(m) {
    try {
      const st = fs.statSync(this.file(m));
      return st.size > 1024 * 1024 ? st.size : 0;
    } catch {
      return 0;
    }
  }

  /** Every kind, each with `role` ('segment', 'matting' or 'upscale'); the app splits them (shared/model-roles.js). */
  list() {
    return this.all().map((m) => {
      const a = this.active.get(m.id);
      const size = this.installed(m);
      return {
        ...m,
        installed: !!size,
        bytes: size,
        downloading: !!a,
        received: a?.received || 0,
        total: a?.total || m.sizeMB * 1024 * 1024,
        speed: a?.speed || 0,
        gpuBlocked: this.gpuBlocked[m.id]?.reason || null,
      };
    });
  }

  /** {id,path,kind} for the engine, or null => classic (model-free) mode */
  resolve(id) {
    if (!id || id === 'classic') return null;
    const m = this.registry.models.find((x) => x.id === id);
    if (m && this.installed(m)) return { id: m.id, path: this.file(m), kind: m.kind };
    // fall back to any installed model so processing still uses AI
    const any = this.registry.models.find((x) => this.installed(x));
    return any ? { id: any.id, path: this.file(any), kind: any.kind } : null;
  }

  /** {id,path,kind} of the installed fine-hair matting add-on, or null. Never used as a background-removal model. */
  resolveMatting() {
    const m = (this.registry.matting || []).find((x) => this.installed(x));
    return m ? { id: m.id, path: this.file(m), kind: m.kind } : null;
  }

  /**
   * The upscaling model Enhance to 2K runs, or null (with the reason in `why`). Never a background-removal model.
   * @param {string} pref the Enhance model setting: 'auto', 'small' or 'big'
   * @param {boolean} bigAllowed this PC's class may run the large model
   * @returns {{model: {id,name,path,kind,variant}|null, why: string|null, note: string|null}}
   */
  resolveUpscale(pref = 'auto', bigAllowed = true) {
    const pick = (variant) => {
      const m = (this.registry.upscale || []).find((x) => (x.variant === 'large') === (variant === 'large') && this.installed(x));
      return m ? { id: m.id, name: m.name, path: this.file(m), kind: m.kind, variant: m.variant } : null;
    };
    return chooseModel({ pref, small: pick('small'), big: pick('large'), bigAllowed });
  }

  /**
   * Lighter installed models to try when the chosen one runs out of memory, closest in size first.
   * @param {{id:string}|null} primary the model that resolve() returned
   */
  fallbacks(primary, max = 2) {
    const p = primary && this.registry.models.find((x) => x.id === primary.id);
    if (!p) return [];
    return this.registry.models
      .filter((m) => m.id !== p.id && m.sizeMB < p.sizeMB && this.installed(m))
      .sort((a, b) => b.sizeMB - a.sizeMB)
      .slice(0, max)
      .map((m) => ({ id: m.id, path: this.file(m), kind: m.kind }));
  }

  async download(id) {
    const m = this.find(id);
    if (!m) throw new Error(`Unknown model ${id}`);
    if (this.active.has(id)) return;
    const ctrl = new AbortController();
    const state = { ctrl, received: 0, total: 0, speed: 0 };
    this.active.set(id, state);
    const part = `${this.file(m)}.part`;
    this._emit();
    // a connection can go quiet without ever closing: give up then, keeping the partial file to resume from
    let idle = null;
    let stalled = false;
    const alive = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        stalled = true;
        ctrl.abort();
      }, this.stallMs);
    };
    try {
      await this._fetchTo(m, part, state, alive);
      clearTimeout(idle);
      if (m.sha256) {
        const got = await sha256File(part);
        if (got !== m.sha256) {
          fs.rmSync(part, { force: true });
          throw new Error('Downloaded file is corrupted (checksum mismatch) - please retry');
        }
      }
      fs.renameSync(part, this.file(m));
      await this.verify(id);
      this.bus.emit('notify', { level: 'info', message: `${m.name} installed` });
    } catch (err) {
      const e = stalled ? new Error('The download stalled - press Download again to resume') : err;
      if (e.name === 'AbortError') this.log?.info?.(`Download of ${id} paused`);
      else {
        this.log?.error?.(`Model download failed: ${e.message}`);
        this.bus.emit('notify', { level: 'error', message: `${m.name}: ${e.message}` });
        throw e;
      }
    } finally {
      clearTimeout(idle);
      this.active.delete(id);
      this._emit();
    }
  }

  // Download, or resume, into `part`.
  async _fetchTo(m, part, state, alive) {
    const { signal } = state.ctrl;
    for (let attempt = 1; ; attempt++) {
      let start = 0;
      try {
        start = fs.statSync(part).size;
      } catch {
        start = 0;
      }
      alive();
      const headers = start ? { Range: `bytes=${start}-` } : {};
      const res = await abortable(this.fetch(m.url, { headers, signal, redirect: 'follow' }), signal);
      if (res.status === 416 && start && attempt === 1) {
        // Nothing left to request: either the file is complete (the app closed before installing it) or it is junk.
        res.body?.cancel?.().catch(() => {});
        if (m.sha256 && (await sha256File(part)) === m.sha256) return;
        fs.rmSync(part, { force: true });
        continue;
      }
      if (!(res.status === 200 || res.status === 206)) throw new Error(`Download failed: HTTP ${res.status}`);
      if (res.status === 200) start = 0; // server ignored Range
      state.total = start + Number(res.headers.get('content-length') || 0);
      state.received = start;
      const out = fs.createWriteStream(part, { flags: start ? 'a' : 'w' });
      let lastT = Date.now();
      let lastB = start;
      const body = Readable.fromWeb(res.body);
      body.on('data', (chunk) => {
        alive();
        state.received += chunk.length;
        const t = Date.now();
        if (t - lastT > 500) {
          state.speed = ((state.received - lastB) * 1000) / (t - lastT);
          lastT = t;
          lastB = state.received;
          this._emit();
        }
      });
      await pipeline(body, out, { signal });
      return;
    }
  }

  cancel(id) {
    this.active.get(id)?.ctrl.abort();
  }

  async verify(id) {
    const m = this.find(id);
    const device = this.settings?.get('ai.device') || 'auto';
    const r = await this.engine.call('models.verify', { path: this.file(m), kind: m.kind, device }, { timeout: 10 * 60 * 1000 });
    this.log?.info?.(`Model ${id} ready on ${r.providers.join(', ')} (warm-up ${r.warmupMs} ms)`);
    return r;
  }

  /** Offline install: copy a model file the user got from a USB stick / another PC. */
  async importFile(id, src) {
    const m = this.find(id);
    if (!m) throw new Error(`Unknown model ${id}`);
    const tmp = `${this.file(m)}.import`;
    fs.copyFileSync(src, tmp);
    if (m.sha256 && (await sha256File(tmp)) !== m.sha256) {
      fs.rmSync(tmp, { force: true });
      throw new Error('This file does not match the expected model');
    }
    fs.renameSync(tmp, this.file(m));
    try {
      await this.verify(id);
    } catch (e) {
      fs.rmSync(this.file(m), { force: true });
      throw new Error(`Not a valid ${m.name} model: ${e.message}`);
    } finally {
      this._emit();
    }
  }

  async remove(id) {
    const m = this.find(id);
    if (!m) return;
    await this.engine.call('engine.unload').catch(() => {});
    fs.rmSync(this.file(m), { force: true });
    fs.rmSync(`${this.file(m)}.part`, { force: true });
    this._emit();
  }

  _emit() {
    this.bus.emit('models:update', this.list());
  }
}

export async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
