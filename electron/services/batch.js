// Persistent batch queue.
//
// Why a batch system is needed (verified against how studios work):
//   * a family walks in -> 4-6 people photographed together
//   * school / college / company ID drives -> 50-500 photos at once
//   * the old web version handled one photo per request
// Jobs live in SQLite, so a crash or app restart resumes where it stopped.
//
// Throughput: the AI step runs one photo at a time (the model already uses
// every CPU core / the GPU), but composing the print-ready photo for item N
// overlaps with AI inference for item N+1 (engine has a separate light pool).
import { newId } from './library.js';
import { parseJson } from './db.js';

const now = () => Date.now();

export class BatchQueue {
  constructor({ db, library, settings, bus, log }) {
    Object.assign(this, { db, library, settings, bus, log });
    this.running = false;
    this.current = null; // { itemId, jobId, call }
    this.globalPause = false;
    this.stopped = false; // set on app quit
    this.progress = new Map(); // itemId -> pct
    this._recover();
  }

  _recover() {
    this.db.run("UPDATE batch_items SET status='queued' WHERE status='running'");
    this.db.run("UPDATE batch_jobs SET status='queued' WHERE status='running'");
    this.db.run("UPDATE photos SET status='queued' WHERE status='processing'");
  }

  enqueue(photoIds, options = {}) {
    if (!photoIds.length) return null;
    const id = newId();
    const t = now();
    const opts = { compose: this.settings.get('batch.autoCompose'), ...options };
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO batch_jobs (id,name,status,options_json,total,created_at,updated_at) VALUES (@id,@name,'queued',@o,@n,@t,@t)`,
        { id, name: opts.name || `Batch of ${photoIds.length}`, o: opts, n: photoIds.length, t },
      );
      photoIds.forEach((pid, i) => {
        this.db.run(
          `INSERT INTO batch_items (id,job_id,photo_id,position,status,updated_at) VALUES (@iid,@id,@pid,@i,'queued',@t)`,
          { iid: newId(), id, pid, i, t },
        );
        this.db.run("UPDATE photos SET status='queued', updated_at=@t WHERE id=@pid AND status<>'processing'", { pid, t });
      });
    });
    this._emit();
    this.bus.emit('library:changed');
    this.kick();
    return id;
  }

  jobs({ includeFinished = true } = {}) {
    const rows = this.db.all(`SELECT * FROM batch_jobs ${includeFinished ? '' : "WHERE status IN ('queued','running','paused')"} ORDER BY created_at DESC LIMIT 100`);
    return rows.map((j) => {
      const items = this.db.all(
        `SELECT bi.*, p.name AS photo_name FROM batch_items bi LEFT JOIN photos p ON p.id = bi.photo_id WHERE job_id=@id ORDER BY position`,
        { id: j.id },
      );
      return {
        id: j.id,
        name: j.name,
        status: j.status,
        options: parseJson(j.options_json, {}),
        total: j.total,
        done: j.done,
        failed: j.failed,
        createdAt: j.created_at,
        updatedAt: j.updated_at,
        items: items.map((it) => ({
          id: it.id,
          photoId: it.photo_id,
          name: it.photo_name || it.photo_id,
          status: it.status,
          error: it.error,
          attempts: it.attempts,
          ms: it.ms,
          progress: it.status === 'running' ? this.progress.get(it.id) || 0 : it.status === 'done' ? 100 : 0,
        })),
      };
    });
  }

  summary() {
    const r = this.db.get(
      `SELECT SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS queued, SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running,
              SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) AS failed FROM batch_items
       WHERE job_id IN (SELECT id FROM batch_jobs WHERE status IN ('queued','running','paused'))`,
    );
    return { queued: r?.queued || 0, running: r?.running || 0, failed: r?.failed || 0, paused: this.globalPause, current: this.current?.photoName || null, progress: this.current ? this.progress.get(this.current.itemId) || 0 : 0 };
  }

  pause(jobId) {
    if (!jobId) this.globalPause = true;
    else this.db.run("UPDATE batch_jobs SET status='paused', updated_at=@t WHERE id=@jobId AND status IN ('queued','running')", { jobId, t: now() });
    this._emit();
  }

  resume(jobId) {
    if (!jobId) this.globalPause = false;
    else this.db.run("UPDATE batch_jobs SET status='queued', updated_at=@t WHERE id=@jobId AND status='paused'", { jobId, t: now() });
    this._emit();
    this.kick();
  }

  cancel(jobId) {
    const t = now();
    this.db.run("UPDATE batch_jobs SET status='cancelled', updated_at=@t WHERE id=@jobId AND status IN ('queued','running','paused')", { jobId, t });
    const queued = this.db.all("SELECT photo_id FROM batch_items WHERE job_id=@jobId AND status='queued'", { jobId });
    this.db.run("UPDATE batch_items SET status='cancelled', updated_at=@t WHERE job_id=@jobId AND status='queued'", { jobId, t });
    for (const q of queued) this.db.run("UPDATE photos SET status='new' WHERE id=@id AND status='queued'", { id: q.photo_id });
    if (this.current?.jobId === jobId) this.current.call?.cancel?.();
    this._emit();
    this.bus.emit('library:changed');
  }

  retryFailed(jobId) {
    const t = now();
    const n = this.db.run("UPDATE batch_items SET status='queued', error=NULL, attempts=0, updated_at=@t WHERE job_id=@jobId AND status IN ('error','cancelled')", { jobId, t }).changes;
    if (n) {
      this.db.run("UPDATE batch_jobs SET status='queued', failed=0, updated_at=@t WHERE id=@jobId", { jobId, t });
      this._emit();
      this.kick();
    }
    return n;
  }

  clearFinished() {
    const ids = this.db.all("SELECT id FROM batch_jobs WHERE status IN ('done','cancelled')").map((r) => r.id);
    this.db.tx(() => {
      for (const id of ids) {
        this.db.run('DELETE FROM batch_items WHERE job_id=@id', { id });
        this.db.run('DELETE FROM batch_jobs WHERE id=@id', { id });
      }
    });
    this._emit();
  }

  /** The app is quitting: take no more work and leave the current item for the next start. */
  shutdown() {
    this.stopped = true;
    this.current?.call?.cancel?.();
  }

  kick() {
    if (!this.running && !this.stopped) this._loop().catch((e) => this.log?.error?.(`Batch loop crashed: ${e.stack || e}`));
  }

  _next() {
    return this.db.get(
      `SELECT bi.*, bj.options_json FROM batch_items bi JOIN batch_jobs bj ON bj.id = bi.job_id
       WHERE bi.status='queued' AND bj.status IN ('queued','running') ORDER BY bj.created_at, bi.position LIMIT 1`,
    );
  }

  async _loop() {
    this.running = true;
    const pendingComposes = new Set();
    try {
      for (;;) {
        if (this.globalPause || this.stopped) break;
        const item = this._next();
        if (!item) break;
        const opts = parseJson(item.options_json, {});
        const t0 = now();
        this.db.run("UPDATE batch_items SET status='running', attempts=attempts+1, updated_at=@t WHERE id=@id", { id: item.id, t: t0 });
        this.db.run("UPDATE batch_jobs SET status='running', updated_at=@t WHERE id=@jid AND status='queued'", { jid: item.job_id, t: t0 });
        const photoName = this.db.get('SELECT name FROM photos WHERE id=@id', { id: item.photo_id })?.name;
        this.current = { itemId: item.id, jobId: item.job_id, photoName, call: null };
        this.progress.set(item.id, 0);
        this._emit();
        try {
          if (opts.edit) this.library.saveEdit(item.photo_id, opts.edit);
          const ctrl = new AbortController();
          this.current.call = { cancel: () => ctrl.abort() };
          await this.library.processPhoto(item.photo_id, {
            signal: ctrl.signal,
            force: !!opts.force,
            onProgress: (p) => {
              this.progress.set(item.id, p.pct);
              this._emitThrottled();
            },
          });
          this.db.run("UPDATE batch_items SET status='done', ms=@ms, updated_at=@t WHERE id=@id", { id: item.id, ms: now() - t0, t: now() });
          this.db.run('UPDATE batch_jobs SET done=done+1, updated_at=@t WHERE id=@jid', { jid: item.job_id, t: now() });
          if (opts.compose) {
            // overlap: compose runs on the engine's light pool while the next photo is segmented
            const c = this.library
              .composePhoto(item.photo_id)
              .catch((e) => this.log?.warn?.(`Compose failed for ${item.photo_id}: ${e.message}`))
              .finally(() => pendingComposes.delete(c));
            pendingComposes.add(c);
          }
        } catch (e) {
          if (this.stopped) {
            // not the photo's fault: queue it again without using up a retry
            this.db.run("UPDATE batch_items SET status='queued', attempts=MAX(attempts-1, 0), updated_at=@t WHERE id=@id", { id: item.id, t: now() });
            this.db.run("UPDATE photos SET status='queued', error=NULL WHERE id=@id", { id: item.photo_id });
            break;
          }
          const cancelled = e.code === -32800 || e.name === 'AbortError';
          const maxRetries = this.settings.get('batch.retries') ?? 1;
          const fresh = this.db.get('SELECT attempts FROM batch_items WHERE id=@id', { id: item.id });
          const retry = !cancelled && (fresh?.attempts || 1) <= maxRetries && e.code !== 'spawn';
          const status = cancelled ? 'cancelled' : retry ? 'queued' : 'error';
          this.db.run('UPDATE batch_items SET status=@status, error=@err, updated_at=@t WHERE id=@id', { id: item.id, status, err: cancelled ? null : e.message, t: now() });
          if (status === 'error') this.db.run('UPDATE batch_jobs SET failed=failed+1, updated_at=@t WHERE id=@jid', { jid: item.job_id, t: now() });
          if (!cancelled) this.log?.warn?.(`Batch item failed (${photoName}): ${e.message}`);
        } finally {
          this.progress.delete(item.id);
          this.current = null;
          this._finishJobIfDone(item.job_id);
          this._emit();
        }
      }
      await Promise.allSettled([...pendingComposes]);
    } finally {
      this.running = false;
      this._emit();
    }
    // Photos added while the last composes were finishing: kick() ignored them because the loop was still running.
    if (!this.globalPause && this._next()) this.kick();
  }

  _finishJobIfDone(jobId) {
    const left = this.db.get("SELECT COUNT(*) AS n FROM batch_items WHERE job_id=@jobId AND status IN ('queued','running')", { jobId }).n;
    if (left === 0) {
      const job = this.db.get('SELECT * FROM batch_jobs WHERE id=@jobId', { jobId });
      if (job && job.status !== 'cancelled') {
        this.db.run("UPDATE batch_jobs SET status='done', updated_at=@t WHERE id=@jobId", { jobId, t: now() });
        this.bus.emit('notify', {
          level: job.failed ? 'warn' : 'info',
          message: `${job.name}: ${job.done} done${job.failed ? `, ${job.failed} failed` : ''}`,
        });
      }
    }
  }

  _emit() {
    this.bus.emit('batch:update', this.summary());
  }

  _emitThrottled() {
    const t = now();
    if (t - (this._last || 0) < 150) return;
    this._last = t;
    this._emit();
  }
}
