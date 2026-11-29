// Cloud sync-folder detection (Google Drive / OneDrive / Dropbox) with a fake file system.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFolder, detectSyncRoots, parseOneDriveRegistry } from '../services/sync/detect.js';

function fakeFs({ dirs = [], files = {} }, ci = false) {
  const k = (p) => (ci ? p.toLowerCase() : p);
  const D = new Set(dirs.map(k));
  const F = new Map(Object.entries(files).map(([p, v]) => [k(p), v]));
  const stat = (p) => {
    if (D.has(k(p))) return { isDirectory: () => true };
    if (F.has(k(p))) return { isDirectory: () => false };
    const e = new Error('ENOENT');
    e.code = 'ENOENT';
    throw e;
  };
  return {
    existsSync: (p) => D.has(k(p)) || F.has(k(p)),
    statSync: stat,
    readFileSync: (p) => {
      if (!F.has(k(p))) throw new Error('ENOENT');
      return F.get(k(p));
    },
    readdirSync: (p) => {
      const pre = k(p).replace(/[\\/]$/, '') + (p.includes('\\') ? '\\' : '/');
      return [...D].filter((d) => d.startsWith(pre) && !d.slice(pre.length).match(/[\\/]/)).map((d) => d.slice(pre.length));
    },
    promises: { stat: async (p) => stat(p) },
  };
}

const REG = `
HKEY_CURRENT_USER\\Software\\Microsoft\\OneDrive\\Accounts
    LastUpdate    REG_QWORD    0x1

HKEY_CURRENT_USER\\Software\\Microsoft\\OneDrive\\Accounts\\Business1
    DisplayName    REG_SZ    OneDrive - Sharma Studio
    UserEmail    REG_SZ    akash@sharmastudio.in
    UserFolder    REG_SZ    C:\\Users\\Dell\\OneDrive - Sharma Studio

HKEY_CURRENT_USER\\Software\\Microsoft\\OneDrive\\Accounts\\Personal
    UserEmail    REG_SZ    akash.studio@outlook.com
    UserFolder    REG_SZ    C:\\Users\\Dell\\OneDrive
    cid    REG_SZ    abc123
`;

test('OneDrive registry: every signed-in account with folder and email', () => {
  const acc = parseOneDriveRegistry(REG);
  assert.equal(acc.length, 2);
  assert.deepEqual(acc.find((a) => a.key === 'Personal'), { key: 'Personal', folder: 'C:\\Users\\Dell\\OneDrive', email: 'akash.studio@outlook.com', displayName: null });
  assert.equal(acc.find((a) => a.key === 'Business1').displayName, 'OneDrive - Sharma Studio');
  assert.deepEqual(parseOneDriveRegistry(''), []);
});

test('Windows: Google Drive drive letter + mirror, OneDrive accounts, Dropbox', async () => {
  const fs = fakeFs(
    {
      dirs: [
        'G:\\', 'G:\\My Drive', 'H:\\', 'H:\\Shared drives', 'C:\\Users\\Dell\\My Drive',
        'C:\\Users\\Dell\\OneDrive', 'C:\\Users\\Dell\\OneDrive - Sharma Studio', 'D:\\Dropbox',
        'C:\\Program Files\\Google\\Drive File Stream',
      ],
      files: { 'C:\\Users\\Dell\\AppData\\Local\\Dropbox\\info.json': JSON.stringify({ personal: { path: 'D:\\Dropbox', host: 1 } }) },
    },
    true,
  );
  const env = { LOCALAPPDATA: 'C:\\Users\\Dell\\AppData\\Local', APPDATA: 'C:\\Users\\Dell\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files', OneDrive: 'C:\\Users\\Dell\\OneDrive' };
  const { roots, installed } = await detectSyncRoots({ platform: 'win32', env, fs, home: 'C:\\Users\\Dell', exec: async () => REG, driveLetters: ['D', 'G', 'H'] });
  assert.deepEqual(installed, { google: true, onedrive: true, dropbox: true });
  const g = roots.filter((r) => r.provider === 'google');
  assert.deepEqual(g.map((r) => [r.root, r.label]), [['G:\\My Drive', 'Google Drive (G:)'], ['C:\\Users\\Dell\\My Drive', 'Google Drive (mirrored)']]);
  const o = roots.filter((r) => r.provider === 'onedrive');
  assert.equal(o.length, 2, 'env var duplicate of the registry folder is ignored');
  assert.deepEqual(o.find((r) => r.kind === 'personal'), { provider: 'onedrive', name: 'OneDrive', account: 'akash.studio@outlook.com', kind: 'personal', root: 'C:\\Users\\Dell\\OneDrive', label: 'OneDrive - Personal' });
  assert.equal(o.find((r) => r.kind === 'business').label, 'OneDrive - Sharma Studio');
  assert.equal(roots.find((r) => r.provider === 'dropbox').root, 'D:\\Dropbox');
});

test('Windows: nothing installed', async () => {
  const fs = fakeFs({ dirs: ['C:\\Users\\Dell'] }, true);
  const r = await detectSyncRoots({ platform: 'win32', env: {}, fs, home: 'C:\\Users\\Dell', exec: async () => '', driveLetters: ['G'] });
  assert.deepEqual(r, { roots: [], installed: { google: false, onedrive: false, dropbox: false } });
});

test('Windows: Google Drive installed but not signed in yet', async () => {
  const fs = fakeFs({ dirs: ['C:\\Users\\Dell\\AppData\\Local\\Google\\DriveFS'] }, true);
  const r = await detectSyncRoots({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\Dell\\AppData\\Local' }, fs, home: 'C:\\Users\\Dell', exec: async () => '', driveLetters: ['G'] });
  assert.equal(r.installed.google, true);
  assert.equal(r.roots.length, 0);
});

test('macOS: CloudStorage folders carry the Google account email', async () => {
  const fs = fakeFs({
    dirs: [
      '/Users/a/Library/CloudStorage', '/Users/a/Library/CloudStorage/GoogleDrive-studio@gmail.com', '/Users/a/Library/CloudStorage/GoogleDrive-studio@gmail.com/My Drive',
      '/Users/a/Library/CloudStorage/OneDrive-Personal', '/Users/a/Library/CloudStorage/OneDrive-Sharma Studio', '/Users/a/Library/CloudStorage/Dropbox',
    ],
  });
  const { roots } = await detectSyncRoots({ platform: 'darwin', env: {}, fs, home: '/Users/a', exec: async () => '' });
  const g = roots.find((r) => r.provider === 'google');
  assert.equal(g.account, 'studio@gmail.com');
  assert.equal(g.root, '/Users/a/Library/CloudStorage/GoogleDrive-studio@gmail.com/My Drive');
  assert.deepEqual(roots.filter((r) => r.provider === 'onedrive').map((r) => r.label).sort(), ['OneDrive - Personal', 'OneDrive - Sharma Studio']);
  assert.ok(roots.some((r) => r.provider === 'dropbox'));
});

test('classifyFolder: which cloud uploads a chosen folder', () => {
  const roots = [
    { provider: 'google', root: 'G:\\My Drive' },
    { provider: 'onedrive', root: 'C:\\Users\\Dell\\OneDrive' },
    { provider: 'onedrive', root: 'C:\\Users\\Dell\\OneDrive - Sharma Studio' },
  ];
  assert.equal(classifyFolder('g:\\my drive\\Studio', roots, 'win32').provider, 'google');
  assert.equal(classifyFolder('G:\\My Drive', roots, 'win32').provider, 'google');
  assert.equal(classifyFolder('C:\\Users\\Dell\\OneDrive - Sharma Studio\\x', roots, 'win32').root, 'C:\\Users\\Dell\\OneDrive - Sharma Studio');
  assert.equal(classifyFolder('C:\\Users\\Dell\\OneDriveBackup', roots, 'win32'), null, 'prefix of a name is not inside');
  assert.equal(classifyFolder('D:\\Photos', roots, 'win32'), null);
  assert.equal(classifyFolder('', roots, 'win32'), null);
});
