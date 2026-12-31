// Settings store: JSON file in userData, validated against shared/settings-schema.js.
// Secrets are encrypted with the OS keychain via an injected `crypto` adapter
// (Electron safeStorage in the app, a no-op in tests).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { copyFileAtomic, writeFileAtomic } from './fsutil.js';
import { SETTINGS_SCHEMA, coerceSetting, defaultSettings } from '../../shared/settings-schema.js';

const SECRET_KEYS = new Set(SETTINGS_SCHEMA.filter((s) => s.type === 'secret').map((s) => s.key));

export class Settings extends EventEmitter {
  constructor(file, crypto = null) {
    super();
    this.file = file;
    this.crypto = crypto;
    this.values = defaultSettings();
    this.load();
  }

  load() {
    let data = this._read(this.file);
    if (data === null) return; // first run
    if (data instanceof Error) {
      // Damaged file. Running on defaults and saving over it would lose the cloud keys and the library location,
      // so keep a copy and go back to the last good save if there is one.
      const copy = `${this.file}.corrupt-${Date.now()}`;
      copyFileAtomic(this.file, copy);
      const backup = this._read(`${this.file}.bak`);
      const restored = !!backup && !(backup instanceof Error);
      this.loadProblem = { copy, restored, message: data.message };
      data = restored ? backup : {};
    }
    for (const [k, v] of Object.entries(data)) {
      if (!(k in this.values)) continue;
      this.values[k] = SECRET_KEYS.has(k) ? v : coerceSetting(k, v);
    }
    if (this.loadProblem) this.save({ keepBackup: true });
  }

  // null = no file; an Error = not valid settings; anything unreadable (permissions, locked) throws
  _read(file) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not a settings object');
      return data;
    } catch (e) {
      return e;
    }
  }

  save({ keepBackup = false } = {}) {
    if (!keepBackup && fs.existsSync(this.file)) this._backup();
    writeFileAtomic(this.file, JSON.stringify(this.values, null, 2));
  }

  /** The file being replaced is the last good one: keep it as .bak. A secret that was changed or removed must not live on in the
   *  backup, so the backup carries the secrets as they are now and everything else as it was. A file that is not valid settings
   *  is not a good copy: the older .bak stays. */
  _backup() {
    const bak = `${this.file}.bak`;
    const old = this._read(this.file);
    if (!old || old instanceof Error) return;
    for (const k of SECRET_KEYS) if (k in old) old[k] = this.values[k] ?? '';
    writeFileAtomic(bak, JSON.stringify(old, null, 2));
  }

  get(key) {
    const v = this.values[key];
    if (SECRET_KEYS.has(key)) return v ? this._decrypt(v) : '';
    return v;
  }

  // what the renderer sees: secrets replaced by a marker
  publicValues() {
    const out = { ...this.values };
    for (const k of SECRET_KEYS) out[k] = this.values[k] ? '••••••••' : '';
    return out;
  }

  set(key, value) {
    if (!(key in this.values)) throw new Error(`Unknown setting ${key}`);
    let v;
    if (SECRET_KEYS.has(key)) {
      if (value === '••••••••') return this.publicValues(); // unchanged placeholder
      v = value ? this._encrypt(String(value)) : '';
    } else {
      v = coerceSetting(key, value);
    }
    const prev = this.values[key];
    this.values[key] = v;
    this.save();
    if (prev !== v) this.emit('change', key, SECRET_KEYS.has(key) ? '••••••••' : v);
    return this.publicValues();
  }

  setMany(obj) {
    for (const [k, v] of Object.entries(obj)) this.set(k, v);
    return this.publicValues();
  }

  reset(key) {
    const s = SETTINGS_SCHEMA.find((x) => x.key === key);
    if (s) this.set(key, s.default);
    return this.publicValues();
  }

  _encrypt(plain) {
    if (this.crypto?.isEncryptionAvailable?.()) return 'enc:' + this.crypto.encryptString(plain).toString('base64');
    // No OS keychain (some Linux desktops): base64 is NOT encryption, so say so.
    if (this.crypto) this.emit('insecure-secret');
    return 'b64:' + Buffer.from(plain).toString('base64');
  }

  _decrypt(stored) {
    if (stored.startsWith('enc:') && this.crypto) return this.crypto.decryptString(Buffer.from(stored.slice(4), 'base64'));
    if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString();
    return stored;
  }
}
