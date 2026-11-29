// Finds the folders that cloud desktop apps keep in sync, so the user can pick one in a click
// instead of guessing which folder (and which account) uploads where.
//
//   Google Drive for desktop  Windows: a virtual drive (usually G:) with "My Drive",
//                             or a mirrored "C:\Users\<you>\My Drive"
//                             macOS:   ~/Library/CloudStorage/GoogleDrive-<email>/My Drive
//   OneDrive                  Windows: HKCU\Software\Microsoft\OneDrive\Accounts\* (UserFolder, UserEmail)
//                             macOS:   ~/Library/CloudStorage/OneDrive-Personal | OneDrive-<Org>
//   Dropbox                   %LOCALAPPDATA%\Dropbox\info.json  /  ~/.dropbox/info.json
//
// Everything is injectable (fs, env, platform, exec) so it is unit-tested on any OS.
import { execFile } from 'node:child_process';
import nodeFs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

export const PROVIDERS = {
  google: { name: 'Google Drive', app: 'Google Drive for desktop', download: 'https://www.google.com/drive/download/' },
  onedrive: { name: 'OneDrive', app: 'OneDrive', download: 'https://www.microsoft.com/microsoft-365/onedrive/download' },
  dropbox: { name: 'Dropbox', app: 'Dropbox', download: 'https://www.dropbox.com/install' },
};

// "My Drive" as Drive for desktop names it in common UI languages
const MY_DRIVE_NAMES = ['My Drive', 'मेरी ड्राइव', 'Mi unidad', 'Meine Ablage', 'Mon Drive', 'Il mio Drive', 'Meu Drive', 'Мой диск'];

function defaultExec(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8' }, (err, stdout) => resolve(err ? '' : stdout || ''));
  });
}

/**
 * @returns {Promise<{ roots: Array<{provider:'google'|'onedrive'|'dropbox', name:string, account:string|null, kind:string|null, root:string, label:string}>, installed: Record<string, boolean> }>}
 */
export async function detectSyncRoots(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fs = opts.fs || nodeFs;
  const exec = opts.exec || defaultExec;
  const home = opts.home || os.homedir();
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const exists = (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };
  const isDir = (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const readJson = (p) => {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  };
  const list = (p) => {
    try {
      return fs.readdirSync(p);
    } catch {
      return [];
    }
  };

  const roots = [];
  const installed = { google: false, onedrive: false, dropbox: false };
  const add = (r) => {
    const key = path.resolve(r.root).toLowerCase();
    if (!roots.some((x) => path.resolve(x.root).toLowerCase() === key)) roots.push(r);
  };
  const findMyDrive = (base) => MY_DRIVE_NAMES.map((n) => path.join(base, n)).find(isDir);
  // async + timeout: a disconnected network drive must not freeze the app
  const isDirAsync = (p, ms = 1500) => {
    const stat = fs.promises?.stat;
    if (!stat) return Promise.resolve(isDir(p));
    let timer;
    return Promise.race([
      stat.call(fs.promises, p).then((s) => s.isDirectory(), () => false),
      new Promise((r) => (timer = setTimeout(() => r(false), ms))),
    ]).finally(() => clearTimeout(timer));
  };

  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const programFiles = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean);

    // ---- Google Drive for desktop
    installed.google = programFiles.some((pf) => exists(path.join(pf, 'Google', 'Drive File Stream'))) || exists(path.join(local, 'Google', 'DriveFS'));
    const letters = opts.driveLetters || 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const found = await Promise.all(
      letters.map(async (L) => {
        if (!(await isDirAsync(`${L}:\\`))) return null;
        for (const n of MY_DRIVE_NAMES) {
          const p = path.join(`${L}:\\`, n);
          if (await isDirAsync(p)) return { L, p };
        }
        return null;
      }),
    );
    for (const f of found.filter(Boolean)) {
      installed.google = true;
      add({ provider: 'google', name: 'Google Drive', account: null, kind: 'stream', root: f.p, label: `Google Drive (${f.L}:)` });
    }
    for (const base of [home]) {
      const mirrored = findMyDrive(base);
      if (mirrored) {
        installed.google = true;
        add({ provider: 'google', name: 'Google Drive', account: null, kind: 'mirror', root: mirrored, label: 'Google Drive (mirrored)' });
      }
    }
    const legacy = path.join(home, 'Google Drive');
    if (isDir(legacy)) add({ provider: 'google', name: 'Google Drive', account: null, kind: 'legacy', root: legacy, label: 'Google Drive' });

    // ---- OneDrive (registry has folder + email for each signed-in account)
    const reg = await exec('reg', ['query', 'HKCU\\Software\\Microsoft\\OneDrive\\Accounts', '/s']);
    for (const acc of parseOneDriveRegistry(reg)) {
      if (acc.folder && isDir(acc.folder)) {
        installed.onedrive = true;
        const business = !/personal/i.test(acc.key);
        add({
          provider: 'onedrive',
          name: 'OneDrive',
          account: acc.email || null,
          kind: business ? 'business' : 'personal',
          root: acc.folder,
          label: business ? acc.displayName || 'OneDrive (work or school)' : 'OneDrive - Personal',
        });
      }
    }
    for (const [v, kind] of [['OneDriveConsumer', 'personal'], ['OneDriveCommercial', 'business'], ['OneDrive', null]]) {
      if (env[v] && isDir(env[v])) {
        installed.onedrive = true;
        add({ provider: 'onedrive', name: 'OneDrive', account: null, kind, root: env[v], label: kind === 'business' ? 'OneDrive (work or school)' : 'OneDrive - Personal' });
      }
    }
    if (!installed.onedrive) {
      installed.onedrive = exists(path.join(local, 'Microsoft', 'OneDrive', 'OneDrive.exe')) || programFiles.some((pf) => exists(path.join(pf, 'Microsoft OneDrive', 'OneDrive.exe')));
    }

    // ---- Dropbox
    const info = readJson(path.join(local, 'Dropbox', 'info.json')) || readJson(path.join(roaming, 'Dropbox', 'info.json'));
    addDropbox(info);
  } else if (platform === 'darwin') {
    const cs = path.join(home, 'Library', 'CloudStorage');
    for (const name of list(cs)) {
      const full = path.join(cs, name);
      let m;
      if ((m = /^GoogleDrive-(.+)$/.exec(name))) {
        installed.google = true;
        const myDrive = findMyDrive(full) || full;
        add({ provider: 'google', name: 'Google Drive', account: m[1], kind: 'stream', root: myDrive, label: 'Google Drive' });
      } else if ((m = /^OneDrive-?(.*)$/.exec(name))) {
        installed.onedrive = true;
        const personal = !m[1] || /^personal$/i.test(m[1]);
        add({ provider: 'onedrive', name: 'OneDrive', account: null, kind: personal ? 'personal' : 'business', root: full, label: personal ? 'OneDrive - Personal' : `OneDrive - ${m[1]}` });
      } else if (/^Dropbox/.test(name)) {
        installed.dropbox = true;
        add({ provider: 'dropbox', name: 'Dropbox', account: null, kind: null, root: full, label: 'Dropbox' });
      }
    }
    installed.google ||= exists('/Applications/Google Drive.app');
    installed.onedrive ||= exists('/Applications/OneDrive.app');
    const legacyG = findMyDrive(path.join(home, 'Google Drive'));
    if (legacyG) add({ provider: 'google', name: 'Google Drive', account: null, kind: 'legacy', root: legacyG, label: 'Google Drive' });
    addDropbox(readJson(path.join(home, '.dropbox', 'info.json')));
    if (isDir(path.join(home, 'Dropbox'))) add({ provider: 'dropbox', name: 'Dropbox', account: null, kind: null, root: path.join(home, 'Dropbox'), label: 'Dropbox' });
  } else {
    // Linux: no official Google/OneDrive clients; common community clients use these folders
    addDropbox(readJson(path.join(home, '.dropbox', 'info.json')));
    for (const [dir, provider, label] of [['Dropbox', 'dropbox', 'Dropbox'], ['OneDrive', 'onedrive', 'OneDrive'], ['GoogleDrive', 'google', 'Google Drive'], ['Google Drive', 'google', 'Google Drive']]) {
      const p = path.join(home, dir);
      if (isDir(p)) {
        installed[provider] = true;
        add({ provider, name: PROVIDERS[provider].name, account: null, kind: null, root: p, label });
      }
    }
  }

  function addDropbox(info) {
    if (!info || typeof info !== 'object') return;
    for (const [type, v] of Object.entries(info)) {
      if (v?.path && isDir(v.path)) {
        installed.dropbox = true;
        add({ provider: 'dropbox', name: 'Dropbox', account: null, kind: type, root: v.path, label: type === 'business' ? 'Dropbox (business)' : 'Dropbox' });
      }
    }
  }

  return { roots, installed };
}

/** Parse `reg query HKCU\Software\Microsoft\OneDrive\Accounts /s` output. */
export function parseOneDriveRegistry(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^HKEY_/i.test(line)) {
      const m = /\\Accounts\\([^\\]+)$/i.exec(line);
      cur = m ? { key: m[1], folder: null, email: null, displayName: null } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur) continue;
    const m = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, name, value] = m;
    if (name === 'UserFolder') cur.folder = value.trim();
    else if (name === 'UserEmail') cur.email = value.trim();
    else if (name === 'DisplayName') cur.displayName = value.trim();
  }
  return out.filter((a) => a.folder);
}

/** Which detected root (if any) contains `folder`. */
export function classifyFolder(folder, roots, platform = process.platform) {
  if (!folder) return null;
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const norm = (p) => {
    const r = path.resolve(p);
    return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r;
  };
  const f = norm(folder);
  let best = null;
  for (const r of roots) {
    const root = norm(r.root);
    if (f === root || f.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
      if (!best || root.length > norm(best.root).length) best = r;
    }
  }
  return best;
}
