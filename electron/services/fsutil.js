// Small helpers for writing files safely and for never waiting forever. Pure Node - no Electron imports.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const unique = () => crypto.randomBytes(4).toString('hex');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** rename() that replaces `to`, retrying while Windows (antivirus, a viewer) briefly holds it open. */
export function renameReplace(from, to, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= attempts || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      pause(50 * i);
    }
  }
}

function atomically(dest, fill) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${unique()}`;
  try {
    fill(tmp);
    renameReplace(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** `dest` is either the old file or the complete new one, never half of it. */
export const copyFileAtomic = (src, dest) => atomically(dest, (tmp) => fs.copyFileSync(src, tmp));
export const writeFileAtomic = (dest, data) => atomically(dest, (tmp) => fs.writeFileSync(tmp, data));

const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

/** Settle when `promise` does, or reject as soon as `signal` aborts (even if the transport ignores the signal). */
export function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Reject (and abort `ctrl`) if `promise` has not settled within `ms`. */
export function withDeadline(promise, ms, ctrl) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`No answer from the server for ${Math.round(ms / 1000)} s`), { name: 'TimeoutError' }));
      ctrl?.abort();
    }, ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** True only for the app's own page: the dev server's origin, or exactly the built index.html. */
export function isAppUrl(url, { indexFile, devUrl }) {
  try {
    const u = new URL(url);
    if (devUrl) return u.origin === new URL(devUrl).origin;
    if (u.protocol !== 'file:') return false;
    const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    return norm(fileURLToPath(u)) === norm(indexFile);
  } catch {
    return false;
  }
}
