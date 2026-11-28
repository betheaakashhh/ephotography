// Local-first SQLite database.
//
// Uses better-sqlite3 inside Electron (fast, synchronous, battle-tested) and
// falls back to Node's built-in `node:sqlite` (used by the test-suite and as a
// safety net if the native module is missing). Both expose the same tiny API:
//   db.exec(sql)  db.run(sql, params)  db.get(sql, params)  db.all(sql, params)
//   db.tx(fn)
// SQL uses @named parameters; booleans/objects are normalised automatically.

const MIGRATIONS = [
  // v1
  `
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);

  CREATE TABLE IF NOT EXISTS folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT,
    color TEXT,
    cloud INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS folders_parent ON folders(parent_id);

  CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    folder_id TEXT,
    name TEXT NOT NULL,
    customer TEXT,
    phone TEXT,
    notes TEXT,
    original_hash TEXT NOT NULL,
    original_ext TEXT NOT NULL,
    width INTEGER, height INTEGER,
    status TEXT NOT NULL DEFAULT 'new',      -- new | queued | processing | done | error
    error TEXT,
    model TEXT,
    result_json TEXT,                         -- engine photo.process result (face, work size, timings, warnings)
    edit_json TEXT,                           -- spec, background, crop options, adjustments, caption
    final_rev INTEGER NOT NULL DEFAULT 0,     -- bumped whenever final.jpg is regenerated
    cloud INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS photos_folder ON photos(folder_id, deleted);
  CREATE INDEX IF NOT EXISTS photos_hash ON photos(original_hash);
  CREATE INDEX IF NOT EXISTS photos_status ON photos(status);

  CREATE TABLE IF NOT EXISTS sheets (
    id TEXT PRIMARY KEY,
    folder_id TEXT,
    name TEXT NOT NULL,
    customer TEXT,
    paper_id TEXT NOT NULL,
    dpi INTEGER NOT NULL,
    options_json TEXT NOT NULL,               -- margin, gap, guides, orientation, align
    items_json TEXT NOT NULL,                 -- [{photoId, copies}]
    layout_json TEXT,                         -- computed placements
    files_json TEXT,                          -- rendered jpg/pdf paths (relative)
    amount REAL,
    printed_count INTEGER NOT NULL DEFAULT 0,
    cloud INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS batch_jobs (
    id TEXT PRIMARY KEY,
    name TEXT,
    status TEXT NOT NULL,                     -- queued | running | paused | done | cancelled
    options_json TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS batch_items (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    photo_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    status TEXT NOT NULL,                     -- queued | running | done | error | cancelled
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    ms INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS batch_items_job ON batch_items(job_id, position);

  CREATE TABLE IF NOT EXISTS sync_state (
    entity TEXT NOT NULL,
    id TEXT NOT NULL,
    synced_rev INTEGER,                       -- updated_at that was last pushed / pulled
    remote_rev INTEGER,
    last_synced_at INTEGER,
    PRIMARY KEY (entity, id)
  );
  `,
];

function normalise(params) {
  if (params == null) return {};
  if (Array.isArray(params)) return params.map(norm1);
  const out = {};
  for (const [k, v] of Object.entries(params)) out[k] = norm1(v);
  return out;
}

function norm1(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.getTime();
  if (v !== null && typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

// keep only the parameters the statement actually references
function pick(sql, params) {
  if (Array.isArray(params)) return params;
  const names = new Set([...sql.matchAll(/[@:$]([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
  const out = {};
  for (const n of names) out[n] = n in params ? params[n] : null;
  return out;
}

class Database {
  constructor(driver, raw) {
    this.driver = driver;
    this.raw = raw;
    this.cache = new Map();
  }

  _stmt(sql) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  exec(sql) {
    this.raw.exec(sql);
  }

  run(sql, params) {
    const p = pick(sql, normalise(params));
    const r = Array.isArray(p) ? this._stmt(sql).run(...p) : this._stmt(sql).run(p);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get(sql, params) {
    const p = pick(sql, normalise(params));
    const r = Array.isArray(p) ? this._stmt(sql).get(...p) : this._stmt(sql).get(p);
    return r ? { ...r } : undefined;
  }

  all(sql, params) {
    const p = pick(sql, normalise(params));
    const rows = Array.isArray(p) ? this._stmt(sql).all(...p) : this._stmt(sql).all(p);
    return rows.map((r) => ({ ...r }));
  }

  tx(fn) {
    if (this.inTx) return fn();
    this.inTx = true;
    this.raw.exec('BEGIN');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  close() {
    this.cache.clear();
    this.raw.close();
  }
}

export async function openDatabase(file, { preferNative = true } = {}) {
  let db;
  if (preferNative) {
    try {
      const mod = await import('better-sqlite3');
      const Better = mod.default || mod;
      const raw = new Better(file);
      raw.pragma('journal_mode = WAL');
      raw.pragma('synchronous = NORMAL');
      raw.pragma('foreign_keys = ON');
      db = new Database('better-sqlite3', raw);
    } catch {
      db = null;
    }
  }
  if (!db) {
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    db = new Database('node:sqlite', raw);
  }
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
  const row = db.get('SELECT v FROM schema_version LIMIT 1');
  let v = row ? row.v : 0;
  if (!row) db.run('INSERT INTO schema_version (v) VALUES (0)');
  while (v < MIGRATIONS.length) {
    db.tx(() => {
      db.exec(MIGRATIONS[v]);
      v += 1;
      db.run('UPDATE schema_version SET v = @v', { v });
    });
  }
}

export function parseJson(s, fallback = null) {
  if (s == null || s === '') return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}
