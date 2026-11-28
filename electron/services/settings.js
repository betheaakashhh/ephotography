// Settings store: JSON file in userData, validated against shared/settings-schema.js.
// Secrets are encrypted with the OS keychain via an injected `crypto` adapter
// (Electron safeStorage in the app, a no-op in tests).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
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
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [k, v] of Object.entries(data)) {
        if (!(k in this.values)) continue;
        this.values[k] = SECRET_KEYS.has(k) ? v : coerceSetting(k, v);
      }
    } catch {
      /* first run */
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.values, null, 2));
    fs.renameSync(tmp, this.file);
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
    return 'b64:' + Buffer.from(plain).toString('base64');
  }

  _decrypt(stored) {
    if (stored.startsWith('enc:') && this.crypto) return this.crypto.decryptString(Buffer.from(stored.slice(4), 'base64'));
    if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString();
    return stored;
  }
}
