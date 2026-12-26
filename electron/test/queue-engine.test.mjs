// Batch queue and engine lifecycle. Uses a tiny fake engine (node -e), no Python.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../services/db.js';
import { BatchQueue } from '../services/batch.js';
import { EngineClient } from '../services/engine-client.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-queue-'));
const dbs = [];
after(() => {
  for (const db of dbs) db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settings = { get: (k) => (k === 'batch.autoCompose' ? true : undefined) };
const bus = { emit() {} };

async function queue(library) {
  const db = await openDatabase(path.join(tmp, `q${dbs.length}.db`), { preferNative: false });
  dbs.push(db);
  return { db, q: new BatchQueue({ db, library, settings, bus }) };
}
const statuses = (db) => db.all('SELECT photo_id, status, attempts FROM batch_items ORDER BY updated_at, photo_id').map((r) => ({ ...r }));

test('on shutdown the running photo goes back to the queue without using up a retry', async () => {
  const { db, q } = await queue({
    processPhoto: (_id, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('gone'), { code: 'exit' })))),
  });
  q.enqueue(['p1', 'p2']);
  await sleep(20);
  q.shutdown();
  await sleep(20);
  assert.deepEqual(statuses(db).map((s) => [s.photo_id, s.status, s.attempts]).sort(), [['p1', 'queued', 0], ['p2', 'queued', 0]]);
  assert.equal(q.running, false);
  q.kick();
  assert.equal(q.running, false, 'no new work after shutdown');
});

// answers nothing; says it is ready; lingers after stdin closes
const FAKE = "process.stdout.write('{\"jsonrpc\":\"2.0\",\"method\":\"$/ready\",\"params\":{}}\\n'); process.stdin.on('data', (d) => { if (String(d).includes('die')) process.exit(3); }); process.stdin.on('end', () => setTimeout(() => process.exit(0), 300));";
const fake = (opts = {}) => new EngineClient({ command: process.execPath, args: ['-e', FAKE], ...opts });

test('stop() cancels the pending restart of a crashed engine', async () => {
  const engine = fake();
  await engine.start();
  const crashed = assert.rejects(engine.call('die'), { code: 'exit' });
  await crashed;
  await engine.stop();
  await sleep(800); // the restart was due after 500 ms
  assert.equal(engine.proc, null);
});

test('after dispose() nothing starts the engine again', async () => {
  const engine = fake();
  await engine.start();
  await engine.dispose();
  await assert.rejects(engine.call('engine.info'), { code: 'stopped' });
  assert.equal(engine.proc, null);
});

test('a request that cannot be sent is rejected, not left pending', async () => {
  const engine = fake({ restart: false });
  await engine.start();
  const stopping = engine.stop(); // stdin is closed, the process is still alive
  await assert.rejects(engine.call('engine.info'), { code: 'exit', message: /not running/ });
  assert.equal(engine.pending.size, 0);
  await stopping;
});

test('a broken pipe is logged, and an already aborted call is never sent', async () => {
  const lines = [];
  const engine = fake({ restart: false, log: (l) => lines.push(l) });
  await engine.start();
  engine.proc.stdin.emit('error', new Error('write EPIPE')); // throws if nobody listens
  assert.ok(lines.some((l) => l.includes('EPIPE')));
  await assert.rejects(engine.call('die', {}, { signal: AbortSignal.abort() }), { code: -32800 });
  assert.ok(engine.proc, 'the request never reached the engine');
  await engine.stop();
});
