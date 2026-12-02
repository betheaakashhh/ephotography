// Updater state machine (fake electron-updater), release notes from the GitHub API, version change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, consumeVersionChange, friendlyUpdateError, parseAppUpdateYml, parseGithubRepo, releasesBetween, resolveUpdateRepo, UpdateService } from '../services/updater.js';
import { openDatabase } from '../services/db.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-upd-'));
const REPO = { owner: 'betheaakashhh', repo: 'ephotography-studio' };
const noTimers = { setTimeout: () => null, setInterval: () => null, clearTimeout() {}, clearInterval() {} };

function fakeSettings(values = {}) {
  const s = new EventEmitter();
  s.values = { 'update.mode': 'auto', 'update.prerelease': false, ...values };
  s.get = (k) => s.values[k];
  s.set = (k, v) => {
    s.values[k] = v;
    s.emit('change', k, v);
  };
  return s;
}

class FakeAutoUpdater extends EventEmitter {
  constructor(script) {
    super();
    this.script = script;
    this.installed = false;
    this.downloads = 0;
  }
  async checkForUpdates() {
    this.emit('checking-for-update');
    await this.script(this);
  }
  async downloadUpdate() {
    this.downloads++;
    this.emit('download-progress', { percent: 50, bytesPerSecond: 1e6 });
    this.emit('update-downloaded', { version: '2.1.0' });
  }
  quitAndInstall(silent, runAfter) {
    this.installed = { silent, runAfter };
  }
}

const RELEASES = [
  { tag_name: 'v2.2.0', name: 'v2.2.0', body: '## New\n- Faster', html_url: 'https://github.com/x/y/releases/tag/v2.2.0', published_at: '2026-12-10T00:00:00Z', draft: false, prerelease: false },
  { tag_name: 'v2.3.0-beta.1', name: 'beta', body: 'beta', html_url: 'u', published_at: '2026-12-12T00:00:00Z', draft: false, prerelease: true },
  { tag_name: 'v2.1.0', name: 'Studio 2.1', body: '## Fixed\n- GPU memory', html_url: 'https://github.com/x/y/releases/tag/v2.1.0', published_at: '2026-12-01T00:00:00Z', draft: false, prerelease: false },
  { tag_name: 'v2.0.1', name: '', body: 'patch', html_url: 'u', published_at: '2026-11-30T00:00:00Z', draft: false, prerelease: false },
  { tag_name: 'v9.9.9', name: 'draft', body: 'secret', draft: true },
  { tag_name: 'v2.0.0', name: 'first', body: 'first', html_url: 'u', published_at: '2026-11-28T00:00:00Z', draft: false, prerelease: false },
];
const okFetch = (calls = []) => async (url) => {
  calls.push(url);
  return { ok: true, status: 200, json: async () => RELEASES };
};

test('semver precedence incl. pre-releases', () => {
  assert.equal(compareVersions('2.1.0', '2.0.9'), 1);
  assert.equal(compareVersions('v2.0.0', '2.0.0'), 0);
  assert.equal(compareVersions('2.0.0-beta.2', '2.0.0'), -1);
  assert.equal(compareVersions('2.0.0-beta.10', '2.0.0-beta.2'), 1);
  assert.equal(compareVersions('2.0.0-alpha', '2.0.0-beta'), -1);
  assert.equal(compareVersions('10.0.0', '9.9.9'), 1);
  assert.equal(compareVersions('junk', '1.0.0'), -1);
});

test('releasesBetween: notes for every skipped version, newest first', () => {
  const rel = [{ version: '2.2.0' }, { version: '2.1.0' }, { version: '2.0.1' }, { version: '2.0.0' }, { version: 'nightly' }];
  assert.deepEqual(releasesBetween(rel, '2.0.0', '2.2.0').map((r) => r.version), ['2.2.0', '2.1.0', '2.0.1']);
  assert.deepEqual(releasesBetween(rel, null, '2.1.0').map((r) => r.version), ['2.1.0']);
  assert.deepEqual(releasesBetween(rel, '2.2.0', '2.2.0'), []);
});

test('version change: nothing on fresh install, notes after update, nothing on downgrade', async () => {
  const db = await openDatabase(path.join(tmp, 'v.db'));
  assert.equal(consumeVersionChange(db, '2.0.0'), null, 'fresh install');
  assert.equal(consumeVersionChange(db, '2.0.0'), null, 'same version');
  assert.deepEqual(consumeVersionChange(db, '2.1.0'), { from: '2.0.0', to: '2.1.0' });
  assert.equal(consumeVersionChange(db, '2.1.0'), null, 'only once');
  assert.equal(consumeVersionChange(db, '2.0.5'), null, 'downgrade');
  db.close();
});

test('auto mode: check -> download progress -> ready -> restart installs', async () => {
  const au = new FakeAutoUpdater(async (u) => {
    u.emit('update-available', { version: '2.1.0' });
    u.emit('download-progress', { percent: 41.6, bytesPerSecond: 2e6 });
    u.emit('update-downloaded', { version: '2.1.0' });
  });
  const states = [];
  const bus = new EventEmitter();
  bus.on('update:state', (s) => states.push(s.status));
  const up = new UpdateService({ currentVersion: '2.0.0', repo: REPO, isPackaged: true, settings: fakeSettings(), bus, loadAutoUpdater: async () => au, timers: noTimers });
  await up.init();
  assert.equal(au.autoDownload, true);
  assert.equal(au.autoInstallOnAppQuit, true);
  const s = await up.check();
  assert.equal(s.status, 'ready');
  assert.equal(s.version, '2.1.0');
  assert.deepEqual(states, ['checking', 'checking', 'downloading', 'downloading', 'ready']);
  assert.equal(up.install(), true);
  assert.deepEqual(au.installed, { silent: false, runAfter: true });
});

test('notify mode: asks first, downloads on request; mode change reconfigures', async () => {
  const au = new FakeAutoUpdater(async (u) => u.emit('update-available', { version: '2.1.0' }));
  const settings = fakeSettings({ 'update.mode': 'notify' });
  const up = new UpdateService({ currentVersion: '2.0.0', repo: REPO, isPackaged: true, settings, loadAutoUpdater: async () => au, timers: noTimers });
  await up.init();
  assert.equal(au.autoDownload, false);
  assert.equal((await up.check()).status, 'available');
  assert.equal(au.downloads, 0);
  assert.equal((await up.download()).status, 'ready');
  settings.set('update.mode', 'auto');
  assert.equal(au.autoDownload, true);
});

test('errors: offline / no release yet are explained; a ready update stays ready', async () => {
  let fail = new Error('net::ERR_INTERNET_DISCONNECTED');
  const au = new FakeAutoUpdater(async () => {
    throw fail;
  });
  const up = new UpdateService({ currentVersion: '2.0.0', repo: REPO, isPackaged: true, settings: fakeSettings(), loadAutoUpdater: async () => au, timers: noTimers });
  await up.init();
  let s = await up.check();
  assert.equal(s.status, 'error');
  assert.equal(s.error, 'No internet connection - try again when you are online');
  fail = new Error('Cannot find latest.yml in the latest release artifacts (https://github.com/...): HttpError: 404');
  s = await up.check();
  assert.equal(s.error, 'No installable release has been published yet');
  assert.equal(friendlyUpdateError(new Error('sha512 checksum mismatch')), 'The downloaded update was damaged - it will be downloaded again');
});

test('dev (not packaged): GitHub API check, ignores drafts and betas', async () => {
  const up = new UpdateService({ currentVersion: '2.0.0', repo: REPO, isPackaged: false, settings: fakeSettings(), fetchImpl: okFetch(), timers: noTimers });
  await up.init();
  const s = await up.check();
  assert.equal(s.status, 'available');
  assert.equal(s.version, '2.2.0');
  assert.equal(s.canInstall, false);
  await assert.rejects(() => up.download(), /installed app/);
  const beta = new UpdateService({ currentVersion: '2.2.0', repo: REPO, isPackaged: false, settings: fakeSettings({ 'update.prerelease': true }), fetchImpl: okFetch(), timers: noTimers });
  assert.equal((await beta.check()).version, '2.3.0-beta.1');
});

test('release notes: range from GitHub, cached for offline, no drafts', async () => {
  const cacheDir = path.join(tmp, 'cache');
  const calls = [];
  const up = new UpdateService({ currentVersion: '2.2.0', repo: REPO, isPackaged: true, settings: fakeSettings(), fetchImpl: okFetch(calls), cacheDir, timers: noTimers });
  const r = await up.releaseNotes('2.2.0', '2.0.0');
  assert.equal(r.offline, false);
  assert.deepEqual(r.releases.map((x) => x.version), ['2.2.0', '2.1.0', '2.0.1']);
  assert.equal(r.releases[1].name, 'Studio 2.1');
  assert.match(r.releases[1].body, /GPU memory/);
  assert.equal(r.page, 'https://github.com/betheaakashhh/ephotography-studio/releases');
  assert.equal(calls[0], 'https://api.github.com/repos/betheaakashhh/ephotography-studio/releases?per_page=30');
  assert.ok(!JSON.stringify(r).includes('secret'), 'drafts never shown');

  const offline = new UpdateService({ currentVersion: '2.2.0', repo: REPO, isPackaged: true, settings: fakeSettings(), cacheDir, timers: noTimers, fetchImpl: async () => { throw new Error('fetch failed'); } });
  const o = await offline.releaseNotes('2.1.0');
  assert.equal(o.offline, true);
  assert.deepEqual(o.releases.map((x) => x.version), ['2.1.0']);
  const none = await offline.releaseNotes('3.0.0');
  assert.equal(none.releases.length, 0);
  assert.equal(none.error, 'No internet connection - try again when you are online');
});

test('release notes: falls back to the tag endpoint when not in the list', async () => {
  const one = { tag_name: 'v1.0.0', name: 'old', body: 'old notes', html_url: 'u', draft: false };
  const fetchImpl = async (url) => (url.endsWith('/releases/tags/v1.0.0') ? { ok: true, status: 200, json: async () => one } : { ok: true, status: 200, json: async () => [] });
  const up = new UpdateService({ currentVersion: '1.0.0', repo: REPO, isPackaged: true, settings: fakeSettings(), fetchImpl, timers: noTimers });
  const r = await up.releaseNotes('1.0.0');
  assert.equal(r.releases[0].body, 'old notes');
});

test('no repo configured -> disabled, no network', async () => {
  const up = new UpdateService({ currentVersion: '2.0.0', repo: null, isPackaged: true, settings: fakeSettings(), timers: noTimers, fetchImpl: async () => assert.fail('no fetch') });
  await up.init();
  assert.equal(up.status().status, 'disabled');
});

test('repo is found in a packaged app even when package.json has no "build" section', () => {
  const yml = 'provider: github\nowner: betheaakashhh\nrepo: ephotography\nupdaterCacheDirName: ephotography-studio-updater\n';
  const read = (f) => {
    if (path.basename(f) === 'app-update.yml') return yml;
    throw Object.assign(new Error('nope'), { code: 'ENOENT' });
  };
  // what a packaged app can see: package.json without "build" (electron-builder may leave it out)
  const a = resolveUpdateRepo({ pkg: { name: 'x', version: '2.1.1' }, resourcesPath: 'R', readText: read });
  assert.deepEqual(a.repo, { owner: 'betheaakashhh', repo: 'ephotography' });
  assert.equal(a.source, 'app-update.yml');
  // no app-update.yml: package.json build.publish
  const b = resolveUpdateRepo({ pkg: { build: { publish: [{ provider: 'github', owner: 'o', repo: 'r' }] } }, resourcesPath: 'R', readText: () => { throw new Error('missing'); } });
  assert.deepEqual(b.repo, { owner: 'o', repo: 'r' });
  assert.equal(b.source, 'package.json build.publish');
  // neither: the standard "repository" field
  const c = resolveUpdateRepo({ pkg: { repository: { type: 'git', url: 'git+https://github.com/betheaakashhh/ephotography.git' } }, readText: () => { throw new Error('x'); } });
  assert.deepEqual(c.repo, { owner: 'betheaakashhh', repo: 'ephotography' });
  assert.equal(c.source, 'package.json repository');
  // nothing at all: null, and it says what was looked at
  const d = resolveUpdateRepo({ pkg: {}, resourcesPath: 'R', readText: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
  assert.equal(d.repo, null);
  assert.equal(d.checked.length, 3);
});

test('repository formats and app-update.yml parsing', () => {
  for (const v of ['github:a/b', 'a/b', 'https://github.com/a/b', 'https://www.github.com/a/b.git', 'git+https://github.com/a/b.git', 'git@github.com:a/b.git', { url: 'https://github.com/a/b/' }]) {
    assert.deepEqual(parseGithubRepo(v), { owner: 'a', repo: 'b' }, JSON.stringify(v));
  }
  for (const v of [null, '', 'https://gitlab.com/a/b', 'not a repo', 42]) assert.equal(parseGithubRepo(v), null, String(v));
  assert.deepEqual(parseAppUpdateYml('owner: "a"\r\nrepo: b\r\nprovider: github\r\n'), { owner: 'a', repo: 'b' });
  assert.equal(parseAppUpdateYml('provider: generic\nurl: https://x\n'), null);
  assert.equal(parseAppUpdateYml('provider: github\nowner: a\n'), null);
});