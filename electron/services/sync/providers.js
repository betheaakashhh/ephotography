// Cloud storage providers. Both implement the same small key/value interface:
//   put(key, Buffer|filePath, contentType)   get(key) -> Buffer|null
//   download(key, destFile)                  exists(key) -> bool
//   list(prefix) -> [{key,size,mtime,modified}]   remove(key)
//   shareUrl(key, seconds) -> string|null    test() -> {ok, message}
//
// FolderProvider  - writes into any local folder. Point it at the folder that
//                   Google Drive / OneDrive / Dropbox for Desktop already syncs:
//                   zero cost, zero API keys, works with the user's own storage.
// S3Provider      - any S3-compatible bucket (Cloudflare R2 has a free tier,
//                   Backblaze B2, AWS S3, MinIO). Pre-signed share links.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { copyFileAtomic, renameReplace, withDeadline, writeFileAtomic } from '../fsutil.js';
import { EMPTY_SHA256, presignUrl, sha256hex, signRequest, uriEncode } from './sigv4.js';

const safeKey = (k) => {
  const parts = k.split('/').filter(Boolean);
  // a backslash is a path separator on Windows, so it must not hide inside a part
  if (parts.some((p) => p === '..' || p === '.' || p.includes('\\'))) throw new Error(`Bad key ${k}`);
  return parts;
};

export class FolderProvider {
  constructor({ root }) {
    if (!root) throw new Error('Choose the synced folder in Settings → Cloud');
    this.root = root;
    this.kind = 'folder';
  }

  _p(key) {
    return path.join(this.root, ...safeKey(key));
  }

  async test() {
    fs.mkdirSync(this.root, { recursive: true });
    const probe = this._p('.ephoto-probe');
    fs.writeFileSync(probe, String(Date.now()));
    fs.rmSync(probe);
    return { ok: true, message: `Writing to ${this.root}` };
  }

  async put(key, data) {
    const p = this._p(key);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      if (typeof data === 'string') {
        fs.copyFileSync(data, tmp);
        // Windows keeps the source file's date on a copy; cleanup needs to see when it was uploaded
        fs.utimesSync(tmp, new Date(), new Date());
      } else fs.writeFileSync(tmp, data);
      renameReplace(tmp, p);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  async get(key) {
    try {
      return fs.readFileSync(this._p(key));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e; // "cannot read" must never look like "does not exist"
    }
  }

  async download(key, dest) {
    copyFileAtomic(this._p(key), dest);
  }

  async exists(key) {
    return fs.existsSync(this._p(key));
  }

  async list(prefix) {
    const base = this._p(prefix);
    const out = [];
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        if (e.code === 'ENOENT') return;
        throw e;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (!e.name.includes('.tmp-')) {
          const st = fs.statSync(full);
          // modified = newest of the dates: a synced client can give a new file an old mtime
          out.push({ key: path.relative(this.root, full).split(path.sep).join('/'), size: st.size, mtime: st.mtimeMs, modified: Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs || 0) });
        }
      }
    };
    walk(base);
    return out;
  }

  async remove(key) {
    fs.rmSync(this._p(key), { force: true });
  }

  shareUrl() {
    return null; // the user shares from their Drive/OneDrive app
  }

  reveal(key) {
    return this._p(key);
  }
}

const SLOWEST_UPLOAD = 32 * 1024; // bytes/s: an upload is given at least this long per byte

export class S3Provider {
  constructor({ endpoint, region, bucket, accessKeyId, secretAccessKey, pathStyle = true, fetchImpl, timeoutMs = 60_000, retryMs = 1000 }) {
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error('Fill in endpoint, bucket and keys in Settings → Cloud');
    const u = new URL(endpoint.includes('://') ? endpoint : `https://${endpoint}`);
    this.protocol = u.protocol;
    this.endpointHost = u.host;
    this.region = region || 'auto';
    this.bucket = bucket;
    this.creds = { accessKeyId, secretAccessKey };
    this.pathStyle = pathStyle;
    this.fetch = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs;
    this.retryMs = retryMs;
    this.kind = 's3';
  }

  _target(key = '') {
    const k = key ? '/' + safeKey(key).join('/') : '/';
    if (this.pathStyle) return { host: this.endpointHost, path: `/${this.bucket}${k === '/' ? '' : k}` || '/' };
    return { host: `${this.bucket}.${this.endpointHost}`, path: k };
  }

  /**
   * One signed request, with a deadline and two retries for failures that can pass (no answer, 429, 5xx).
   * @returns {Promise<{ok: boolean, status: number, data: Buffer}>}
   */
  async _req(method, key, { query = {}, body, contentType, payloadHash } = {}) {
    const { host, path: p } = this._target(key);
    const hash = payloadHash || (body ? sha256hex(body) : EMPTY_SHA256);
    const qs = Object.keys(query).length ? '?' + Object.entries(query).map(([k, v]) => `${uriEncode(k)}=${uriEncode(String(v))}`).join('&') : '';
    const url = `${this.protocol}//${host}${uriEncode(p || '/', true)}${qs}`;
    for (let attempt = 1; ; attempt++) {
      const headers = {};
      if (contentType) headers['content-type'] = contentType;
      const signed = signRequest({ method, host, path: p || '/', query, headers, payloadHash: hash, region: this.region, ...this.creds });
      delete signed.host; // fetch sets Host itself
      const ctrl = new AbortController();
      try {
        // the answer to an upload only comes once it has all been sent
        const wait = this.timeoutMs + ((body?.length || 0) / SLOWEST_UPLOAD) * 1000;
        const res = await withDeadline(this.fetch(url, { method, headers: signed, body, signal: ctrl.signal }), wait, ctrl);
        if ((res.status === 429 || res.status >= 500) && attempt < 3) {
          res.body?.cancel?.().catch(() => {});
        } else return { ok: res.ok, status: res.status, data: await this._readBody(res, ctrl) };
      } catch (e) {
        if (attempt >= 3) throw e;
      }
      await new Promise((r) => setTimeout(r, this.retryMs * attempt));
    }
  }

  // a download may take as long as it likes, but not stop arriving
  async _readBody(res, ctrl) {
    if (!res.body?.getReader) return Buffer.from(await withDeadline(res.arrayBuffer(), this.timeoutMs, ctrl));
    const reader = res.body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await withDeadline(reader.read(), this.timeoutMs, ctrl);
      if (done) return Buffer.concat(chunks);
      chunks.push(value);
    }
  }

  async test() {
    const res = await this._req('GET', '', { query: { 'list-type': '2', 'max-keys': '1' } });
    if (!res.ok) throw new Error(`Bucket check failed: HTTP ${res.status} ${res.data.toString().slice(0, 200)}`);
    return { ok: true, message: `Connected to bucket "${this.bucket}"` };
  }

  async put(key, data, contentType = 'application/octet-stream') {
    const body = typeof data === 'string' ? fs.readFileSync(data) : data;
    const res = await this._req('PUT', key, { body, contentType });
    if (!res.ok) throw new Error(`Upload failed (${key}): HTTP ${res.status}`);
  }

  async get(key) {
    const res = await this._req('GET', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Download failed (${key}): HTTP ${res.status}`);
    return res.data;
  }

  async download(key, dest) {
    const buf = await this.get(key);
    if (!buf) throw new Error(`Missing in cloud: ${key}`);
    writeFileAtomic(dest, buf);
  }

  async exists(key) {
    const res = await this._req('HEAD', key);
    // only "not found" means absent; a refused or failed request must not be read as absent
    if (!res.ok && res.status !== 404 && res.status !== 403) throw new Error(`Check failed (${key}): HTTP ${res.status}`);
    return res.ok;
  }

  async list(prefix) {
    const out = [];
    let token = null;
    do {
      const query = { 'list-type': '2', prefix: safeKey(prefix).join('/') + '/' };
      if (token) query['continuation-token'] = token;
      const res = await this._req('GET', '', { query });
      if (!res.ok) throw new Error(`List failed: HTTP ${res.status}`);
      const xml = res.data.toString();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = decodeXml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] || '');
        const size = Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1] || 0);
        const mtime = Date.parse(/<LastModified>([^<]+)<\/LastModified>/.exec(m[1])?.[1] || '') || 0;
        out.push({ key, size, mtime, modified: mtime });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? decodeXml(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] || '') : null;
    } while (token);
    return out;
  }

  async remove(key) {
    const res = await this._req('DELETE', key);
    if (!res.ok && res.status !== 404) throw new Error(`Delete failed (${key}): HTTP ${res.status}`);
  }

  shareUrl(key, seconds = 72 * 3600) {
    const { host, path: p } = this._target(key);
    return presignUrl({ protocol: this.protocol, host, path: p, region: this.region, expires: Math.min(seconds, 7 * 24 * 3600), ...this.creds });
  }
}

function decodeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
