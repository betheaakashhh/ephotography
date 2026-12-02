// App updates from GitHub Releases + the "What's new" notes shown after an update.
//
//   electron-builder --publish always  ->  GitHub release with the installer + latest.yml
//   electron-updater (here)            ->  checks latest.yml, downloads, installs on restart
//   GitHub REST API (here)             ->  release notes (the text you write on the release)
//
// electron-updater is injected (loadAutoUpdater) so the state machine is unit-tested
// without Electron; in development (not packaged) only the GitHub API check runs.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

// ------------------------------------------------------------------ versions
export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

/** semver precedence: -1 if a < b, 0 if equal, 1 if a > b (invalid versions sort first). */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return !x && !y ? 0 : !x ? -1 : 1;
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && +p !== +q) return +p < +q ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** GitHub API release -> what the UI needs. */
export function normalizeRelease(r) {
  const version = String(r.tag_name || '').replace(/^v/i, '');
  return {
    version,
    name: r.name || `v${version}`,
    body: r.body || '',
    url: r.html_url || null,
    publishedAt: r.published_at || r.created_at || null,
    prerelease: !!r.prerelease,
  };
}

/** Releases newer than `from` up to and including `to` (newest first). Without `from`: just `to`. */
export function releasesBetween(releases, from, to) {
  const valid = releases.filter((r) => parseVersion(r.version));
  const pick = valid.filter((r) => compareVersions(r.version, to) <= 0 && (from ? compareVersions(r.version, from) > 0 : compareVersions(r.version, to) === 0));
  return pick.sort((a, b) => compareVersions(b.version, a.version));
}

/** First start after an update? Returns { from, to } or null and remembers the current version. */
export function consumeVersionChange(db, current) {
  const row = db.get('SELECT value FROM kv WHERE key=@k', { k: 'app.lastVersion' });
  const last = row?.value || null;
  if (last !== current) db.run('INSERT INTO kv(key, value) VALUES(@k, @v) ON CONFLICT(key) DO UPDATE SET value=excluded.value', { k: 'app.lastVersion', v: current });
  if (!last || last === current) return null; // fresh install (Welcome tab instead) or same version
  return compareVersions(current, last) > 0 ? { from: last, to: current } : null; // downgrades: no notes
}

// ------------------------------------------------------------------ which repo?
/** "github:o/r", "o/r", "https://github.com/o/r(.git)", "git+https://...", "git@github.com:o/r.git" -> { owner, repo } */
export function parseGithubRepo(input) {
  let v = input;
  if (v && typeof v === 'object') v = v.url;
  if (typeof v !== 'string') return null;
  v = v.trim().replace(/^git\+/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  let m = /^(?:github:)?([\w.-]+)\/([\w.-]+)$/.exec(v);
  if (!m) m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?(?:www\.)?github\.com[/:]([\w.-]+)\/([\w.-]+)$/i.exec(v);
  if (!m) m = /^git@github\.com:([\w.-]+)\/([\w.-]+)$/i.exec(v);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** electron-builder writes resources/app-update.yml for electron-updater: "provider: github / owner: x / repo: y". */
export function parseAppUpdateYml(text) {
  const get = (k) => new RegExp(`^${k}:\\s*['"]?([^'"\\r\\n#]+?)['"]?\\s*$`, 'm').exec(String(text ?? ''))?.[1];
  if ((get('provider') || 'github') !== 'github') return null;
  const owner = get('owner');
  const repo = get('repo');
  return owner && repo ? { owner, repo } : null;
}

/**
 * Find the GitHub repository that holds the releases. A packaged app cannot rely on package.json
 * "build.publish" alone (electron-builder is free to leave it out of the copy inside the app), so
 * the sources are tried in this order and the first one that has an owner and repo wins:
 *   1. resources/app-update.yml     - written by electron-builder, the file electron-updater itself reads
 *   2. package.json build.publish   - what electron-builder uploads to
 *   3. package.json repository      - the standard npm field
 * Returns { repo, source, checked } - repo is null when none has it; checked says what was looked at.
 */
export function resolveUpdateRepo({ pkg, resourcesPath, readText = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const checked = [];
  if (resourcesPath) {
    const file = path.join(resourcesPath, 'app-update.yml');
    try {
      const repo = parseAppUpdateYml(readText(file));
      checked.push(`${file}: ${repo ? 'ok' : 'no github owner/repo'}`);
      if (repo) return { repo, source: 'app-update.yml', checked };
    } catch (e) {
      checked.push(`${file}: ${e.code || e.message}`);
    }
  }
  const pub = [].concat(pkg?.build?.publish || []).find((p) => p?.provider === 'github' && p.owner && p.repo);
  checked.push(`package.json build.publish: ${pub ? 'ok' : 'missing'}`);
  if (pub) return { repo: { owner: pub.owner, repo: pub.repo }, source: 'package.json build.publish', checked };
  const fromRepoField = parseGithubRepo(pkg?.repository);
  checked.push(`package.json repository: ${fromRepoField ? 'ok' : 'missing'}`);
  if (fromRepoField) return { repo: fromRepoField, source: 'package.json repository', checked };
  return { repo: null, source: null, checked };
}

const SIX_HOURS = 6 * 60 * 60 * 1000;

export class UpdateService extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.currentVersion
   * @param {{owner:string, repo:string}|null} o.repo   GitHub repo with the releases
   * @param {boolean} o.isPackaged
   * @param {() => Promise<any>} [o.loadAutoUpdater]   resolves to electron-updater's autoUpdater
   */
  constructor({ currentVersion, repo, isPackaged, settings, log, bus, fetchImpl, cacheDir, loadAutoUpdater, timers = { setTimeout, setInterval, clearTimeout, clearInterval } }) {
    super();
    Object.assign(this, { currentVersion, repo, isPackaged, settings, log, bus, cacheDir, timers });
    this.fetch = fetchImpl || globalThis.fetch;
    this.loadAutoUpdater = loadAutoUpdater || (async () => (await import('electron-updater')).default.autoUpdater);
    this.au = null;
    this.state = { status: 'idle', currentVersion, version: null, percent: 0, bytesPerSecond: 0, error: null, checkedAt: null, canInstall: false, releaseUrl: null };
  }

  get mode() {
    return this.settings.get('update.mode') || 'auto';
  }

  status() {
    return { ...this.state, mode: this.mode, repo: this.repo ? `${this.repo.owner}/${this.repo.repo}` : null };
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    const s = this.status();
    this.emit('state', s);
    this.bus?.emit('update:state', s);
  }

  async init() {
    if (!this.repo) {
      this._set({ status: 'disabled', error: 'No GitHub repository configured for updates. Add "repository" (or build.publish) to package.json.' });
      return;
    }
    if (this.isPackaged) {
      try {
        this.au = await this.loadAutoUpdater();
        this._configure();
        this._wire();
      } catch (e) {
        this.log?.warn?.(`Updater unavailable: ${e.message}`);
        this.au = null;
      }
    }
    if (this.mode === 'off') this._set({ status: 'disabled' });
    this.settings.on?.('change', (key) => {
      if (key !== 'update.mode' && key !== 'update.prerelease') return;
      this._configure();
      if (this.mode === 'off') this._set({ status: 'disabled' });
      else if (this.state.status === 'disabled') this._set({ status: 'idle' });
    });
    // first check shortly after start, then every 6 hours
    this._first = this.timers.setTimeout(() => this.check({ manual: false }), 15_000);
    this._every = this.timers.setInterval(() => this.check({ manual: false }), SIX_HOURS);
    this._first?.unref?.();
    this._every?.unref?.();
  }

  dispose() {
    this.timers.clearTimeout(this._first);
    this.timers.clearInterval(this._every);
  }

  _configure() {
    if (!this.au) return;
    this.au.autoDownload = this.mode === 'auto';
    this.au.autoInstallOnAppQuit = this.mode !== 'off';
    this.au.allowPrerelease = !!this.settings.get('update.prerelease');
    this.au.logger = {
      info: (m) => this.log?.info?.(String(m), 'update'),
      warn: (m) => this.log?.warn?.(String(m), 'update'),
      error: (m) => this.log?.warn?.(String(m), 'update'),
      debug: () => {},
    };
  }

  _wire() {
    const au = this.au;
    au.on('checking-for-update', () => this._set({ status: 'checking', error: null }));
    au.on('update-available', (info) =>
      this._set({ status: this.mode === 'auto' ? 'downloading' : 'available', version: info?.version || null, percent: 0, error: null, checkedAt: Date.now() }),
    );
    au.on('update-not-available', () => this._set({ status: 'none', version: null, error: null, checkedAt: Date.now() }));
    au.on('download-progress', (p) => this._set({ status: 'downloading', percent: Math.round(p?.percent || 0), bytesPerSecond: p?.bytesPerSecond || 0 }));
    au.on('update-downloaded', (info) => {
      this._set({ status: 'ready', version: info?.version || this.state.version, percent: 100, canInstall: true, error: null });
      this.log?.info?.(`Update ${info?.version} downloaded - installs on restart`);
    });
    au.on('error', (err) => this._failed(err));
  }

  _failed(err) {
    const msg = friendlyUpdateError(err);
    // a failed background check is not worth alarming anyone; keep a ready update ready
    if (this.state.status === 'ready') return;
    this._set({ status: 'error', error: msg, checkedAt: Date.now() });
    this.log?.warn?.(`Update check failed: ${err?.message || err}`);
  }

  /** Check now. Packaged: electron-updater (downloads in "auto" mode). Dev: GitHub API only. */
  async check({ manual = true } = {}) {
    if (!this.repo) return this.status();
    if (!manual && this.mode === 'off') return this.status();
    if (['checking', 'downloading', 'ready'].includes(this.state.status)) return this.status();
    if (this.au) {
      this._set({ status: 'checking', error: null });
      try {
        await this.au.checkForUpdates();
      } catch (e) {
        this._failed(e);
      }
      return this.status();
    }
    // development / no electron-updater: tell whether a newer release exists
    this._set({ status: 'checking', error: null });
    try {
      const latest = await this._latestRelease();
      if (latest && compareVersions(latest.version, this.currentVersion) > 0) {
        this._set({ status: 'available', version: latest.version, checkedAt: Date.now(), canInstall: false, releaseUrl: latest.url });
      } else {
        this._set({ status: 'none', version: null, checkedAt: Date.now() });
      }
    } catch (e) {
      this._failed(e);
    }
    return this.status();
  }

  async download() {
    if (!this.au) throw new Error('Updates can only be downloaded in the installed app');
    if (this.state.status !== 'available') return this.status();
    this._set({ status: 'downloading', percent: 0 });
    try {
      await this.au.downloadUpdate();
    } catch (e) {
      this._failed(e);
    }
    return this.status();
  }

  install() {
    if (!this.au || this.state.status !== 'ready') throw new Error('No downloaded update to install');
    this.log?.info?.(`Restarting to install ${this.state.version}`);
    this.au.quitAndInstall(false, true); // not silent (shows NSIS progress), relaunch afterwards
    return true;
  }

  // ------------------------------------------------------------ release notes
  _api(p) {
    return `https://api.github.com/repos/${this.repo.owner}/${this.repo.repo}${p}`;
  }

  async _get(url) {
    const res = await this.fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ePhotography-Studio', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (res.status === 404) return null;
    if (res.status === 403 || res.status === 429) throw new Error('GitHub is limiting requests right now - try again in a few minutes');
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return res.json();
  }

  async _latestRelease() {
    const list = await this._get(this._api('/releases?per_page=20'));
    const allowPre = !!this.settings.get('update.prerelease');
    const rel = (list || []).filter((r) => !r.draft && (allowPre || !r.prerelease)).map(normalizeRelease).filter((r) => parseVersion(r.version));
    rel.sort((a, b) => compareVersions(b.version, a.version));
    return rel[0] || null;
  }

  _cacheFile() {
    return this.cacheDir ? path.join(this.cacheDir, 'release-notes.json') : null;
  }

  _readCache() {
    try {
      return JSON.parse(fs.readFileSync(this._cacheFile(), 'utf8'));
    } catch {
      return { releases: [] };
    }
  }

  _writeCache(releases) {
    const f = this._cacheFile();
    if (!f) return;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ fetchedAt: Date.now(), releases }, null, 1));
    } catch {
      /* cache is optional */
    }
  }

  /**
   * Notes for `version` (and every release since `from`, when the user skipped some).
   * Cached on disk, so they still show offline after the first successful fetch.
   */
  async releaseNotes(version = this.currentVersion, from = null) {
    const page = this.repo ? `https://github.com/${this.repo.owner}/${this.repo.repo}/releases` : null;
    const cache = this._readCache();
    const fromCache = releasesBetween(cache.releases || [], from, version);
    if (!this.repo) return { releases: [], page, offline: false, error: 'No GitHub repository configured' };
    try {
      const list = await this._get(this._api('/releases?per_page=30'));
      let releases = (list || []).filter((r) => !r.draft).map(normalizeRelease);
      if (!releases.some((r) => r.version === version)) {
        const one = (await this._get(this._api(`/releases/tags/v${version}`))) || (await this._get(this._api(`/releases/tags/${version}`)));
        if (one && !one.draft) releases = [normalizeRelease(one), ...releases];
      }
      const merged = mergeReleases(cache.releases || [], releases);
      this._writeCache(merged);
      return { releases: releasesBetween(merged, from, version), page, offline: false };
    } catch (e) {
      if (fromCache.length) return { releases: fromCache, page, offline: true };
      return { releases: [], page, offline: true, error: friendlyUpdateError(e) };
    }
  }
}

function mergeReleases(oldList, newList) {
  const map = new Map(oldList.map((r) => [r.version, r]));
  for (const r of newList) map.set(r.version, r);
  return [...map.values()].sort((a, b) => compareVersions(b.version, a.version)).slice(0, 60);
}

export function friendlyUpdateError(err) {
  const m = String(err?.message || err || '');
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|network|fetch failed/i.test(m)) return 'No internet connection - try again when you are online';
  if (/latest\.yml|latest-mac\.yml|latest-linux\.yml/i.test(m) && /404|cannot find|not found/i.test(m)) return 'No installable release has been published yet';
  if (/\b404\b/.test(m)) return 'No release found on GitHub yet';
  if (/rate limit|limiting requests|\b403\b|\b429\b/i.test(m)) return 'GitHub is limiting requests right now - try again in a few minutes';
  if (/sha512|checksum/i.test(m)) return 'The downloaded update was damaged - it will be downloaded again';
  return m.split('\n')[0].slice(0, 200) || 'Update check failed';
}