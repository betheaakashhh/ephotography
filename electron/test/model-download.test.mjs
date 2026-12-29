// Model downloads must not get stuck: not on a finished partial file, not on a silent connection.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ModelManager } from '../services/models.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-models-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const content = 'the model';
const sha256 = crypto.createHash('sha256').update(content).digest('hex');
const registry = { models: [{ id: 'm', name: 'Model', kind: 'x', file: 'm.onnx', url: 'https://example.invalid/m', sha256, sizeMB: 1 }] };
const manager = (fetchImpl, stallMs) => {
  const dir = fs.mkdtempSync(path.join(tmp, 'd-'));
  const engine = { call: async () => ({ providers: ['cpu'], warmupMs: 1 }) };
  return { dir, m: new ModelManager({ dir, registry, engine, bus: new EventEmitter(), fetchImpl, stallMs }) };
};
const server = async (_url, { headers }) => {
  const from = Number(/bytes=(\d+)-/.exec(headers.Range || '')?.[1] || 0);
  if (headers.Range && from >= content.length) return new Response('', { status: 416 });
  return new Response(content.slice(from), { status: from ? 206 : 200 });
};

for (const [what, partial] of [['complete', content], ['junk', 'x'.repeat(40)]]) {
  test(`a ${what} partial file answered with HTTP 416 still ends in an installed model`, async () => {
    const { dir, m } = manager(server);
    fs.writeFileSync(path.join(dir, 'm.onnx.part'), partial);
    await m.download('m');
    assert.equal(fs.readFileSync(path.join(dir, 'm.onnx'), 'utf8'), content);
  });
}

test('a download that stops arriving fails, and keeps what it has for a resume', async () => {
  const stuck = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('the ')) }));
  const { dir, m } = manager(stuck, 100);
  await assert.rejects(m.download('m'), /stalled/);
  assert.equal(fs.readFileSync(path.join(dir, 'm.onnx.part'), 'utf8'), 'the ');
  assert.equal(m.active.size, 0);
});

test('cancel still works while waiting for the server', async () => {
  const { m } = manager(() => new Promise(() => {}), 10_000);
  const running = m.download('m');
  setTimeout(() => m.cancel('m'), 20);
  await running;
  assert.equal(m.active.size, 0);
});
