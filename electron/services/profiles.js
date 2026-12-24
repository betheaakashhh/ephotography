// Printer colour profiles (ICC) the user imported. Pure Node - no Electron imports - so it is unit-testable.
//
// A profile is copied into <userData>/profiles/<id>.icc (the id is the start of its SHA-256), so the file keeps working
// if the original is moved or deleted, and the same profile imported twice is stored once. The engine does all the
// checking (colour.inspect): only RGB printer profiles that can be printed to are accepted.
//
// The profiles are kept next to the app's settings, not in the library: the library folder can be moved or synced to
// the cloud, and a printer profile belongs to the printer on this PC.
import fs from 'node:fs';
import path from 'node:path';

const nameOf = (info, file) => String(info?.description || path.basename(file, path.extname(file))).replace(/\s+/g, ' ').trim().slice(0, 80) || 'Printer profile';

export class ProfileStore {
  /** @param {{dir: string, engine: {call: Function}, bus?: {emit: Function}, log?: object}} deps */
  constructor({ dir, engine, bus, log }) {
    Object.assign(this, { dir, engine, bus, log });
    this.manifestFile = path.join(dir, 'profiles.json');
  }

  _read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.manifestFile, 'utf8'));
      return Array.isArray(data) ? data.filter((e) => e && /^[0-9a-f]{16}$/.test(e.id)) : [];
    } catch {
      return [];
    }
  }

  _write(list) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.manifestFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
    fs.renameSync(tmp, this.manifestFile);
  }

  _file(id) {
    return path.join(this.dir, `${id}.icc`);
  }

  /** Imported profiles, newest first. `missing` is true when the stored copy was deleted by hand. */
  list() {
    return this._read()
      .map((e) => ({ ...e, missing: !fs.existsSync(this._file(e.id)) }))
      .sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
  }

  get(id) {
    return this.list().find((e) => e.id === id) || null;
  }

  /** Absolute path of the stored profile, or null when there is none (unknown id, or its file is gone). */
  pathOf(id) {
    if (!id || !/^[0-9a-f]{16}$/.test(String(id))) return null;
    const f = this._file(id);
    return fs.existsSync(f) && this._read().some((e) => e.id === id) ? f : null;
  }

  /**
   * Check a profile file with the engine and keep a copy. Rejects with the engine's own message (and `.data.code`)
   * when the file is not a usable RGB printer profile.
   */
  async importFile(file) {
    const src = path.resolve(String(file));
    const info = await this.engine.call('colour.inspect', { path: src });
    const id = String(info.sha256 || '').slice(0, 16);
    if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('The engine did not identify this profile.');
    const list = this._read();
    const dest = this._file(id);
    const known = list.find((e) => e.id === id);
    if (known && fs.existsSync(dest)) return { ...known, missing: false, existing: true };
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${dest}.tmp`;
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest);
    const entry = {
      id,
      name: known?.name || nameOf(info, src),
      fileName: path.basename(src),
      description: info.description || '',
      colourSpace: info.colourSpace || 'RGB',
      deviceClass: info.deviceClass || '',
      version: info.version || '',
      sizeBytes: info.sizeBytes || fs.statSync(dest).size,
      sha256: info.sha256,
      intents: info.intents || {}, // {perceptual: true, relative: true, ...}: which rendering intents the profile has data for
      paperWhite: info.paperWhite || null,
      warning: info.warning || null,
      importedAt: Date.now(),
    };
    this._write([...list.filter((e) => e.id !== id), entry]);
    this.log?.info?.(`Printer profile imported: ${entry.name}`);
    this.bus?.emit?.('profiles:changed');
    return { ...entry, missing: false, existing: false };
  }

  rename(id, name) {
    const list = this._read();
    const e = list.find((x) => x.id === id);
    if (!e) throw new Error('Profile not found');
    e.name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 80) || e.name;
    this._write(list);
    this.bus?.emit?.('profiles:changed');
    return { ...e, missing: !fs.existsSync(this._file(id)) };
  }

  remove(id) {
    const list = this._read();
    const e = list.find((x) => x.id === id);
    if (!e) return false;
    this._write(list.filter((x) => x.id !== id));
    fs.rmSync(this._file(id), { force: true });
    this.log?.info?.(`Printer profile removed: ${e.name}`);
    this.bus?.emit?.('profiles:changed');
    return true;
  }
}
