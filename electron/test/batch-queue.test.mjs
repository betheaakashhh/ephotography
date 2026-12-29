import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../services/db.js';
import { BatchQueue } from '../services/batch.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-batch-'));
let db;
after(() => {
  db?.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a photo queued while the last compose is finishing is still processed', async () => {
  db = await openDatabase(path.join(tmp, 'q.db'), { preferNative: false });
  const composing = [];
  const library = { processPhoto: async () => {}, composePhoto: () => new Promise((r) => composing.push(r)) };
  const q = new BatchQueue({ db, library, settings: { get: (k) => (k === 'batch.autoCompose' ? true : undefined) }, bus: { emit() {} } });
  q.enqueue(['p1']);
  await sleep(20);
  q.enqueue(['p2']); // the loop is only waiting for p1's compose now
  composing.shift()();
  await sleep(20);
  composing.shift()();
  await sleep(20);
  assert.deepEqual(db.all('SELECT status FROM batch_items').map((r) => r.status), ['done', 'done']);
});
