import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineClient } from '../services/engine-client.js';

test('startup rejects immediately when the engine exits before becoming ready', async () => {
  const engine = new EngineClient({
    command: process.execPath,
    args: ['-e', 'process.exit(7)'],
    restart: false,
  });

  await assert.rejects(engine.start(), {
    code: 'exit',
    message: /exited before becoming ready \(code 7;/,
  });
  assert.equal(engine.state, 'crashed');
});

test('startup rejects and can be retried when the engine command cannot be spawned', async () => {
  const engine = new EngineClient({
    command: `${process.execPath}.missing`,
    restart: false,
  });

  await assert.rejects(engine.start(), { code: 'spawn', message: /Could not start engine:/ });
  assert.equal(engine.state, 'crashed');
  assert.equal(engine.proc, null);
  assert.equal(engine.ready, null);
});

test('startup resolves when the engine emits $/ready', async () => {
  const engine = new EngineClient({
    command: process.execPath,
    args: [
      '-e',
      "process.stdout.write('{\"jsonrpc\":\"2.0\",\"method\":\"$/ready\",\"params\":{\"ok\":true}}\\n'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
    ],
    restart: false,
  });

  assert.deepEqual(await engine.start(), { ok: true });
  assert.equal(engine.state, 'ready');
  await engine.stop();
});

test('startup timeout logs context and terminates an engine that never becomes ready', async () => {
  const logs = [];
  const engine = new EngineClient({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    restart: false,
    startupTimeout: 50,
    log: (line) => logs.push(line),
  });

  await assert.rejects(engine.start(), {
    code: 'timeout',
    message: /did not become ready within 50 ms/,
  });
  assert.ok(logs.some((line) => line.includes('Starting engine:')));
  assert.ok(logs.some((line) => line.includes('terminating process')));

  if (engine.proc) await new Promise((resolve) => engine.proc.once('exit', resolve));
  assert.equal(engine.proc, null);
});

test('a late error event on a running engine is logged and does not crash the app', async () => {
  const logs = [];
  const engine = new EngineClient({
    command: process.execPath,
    args: [
      '-e',
      "process.stdout.write('{\"jsonrpc\":\"2.0\",\"method\":\"$/ready\",\"params\":{}}\\n'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
    ],
    restart: false,
    log: (line) => logs.push(line),
  });
  await engine.start();
  try {
    // what Node does when kill() or a message to the process fails
    assert.doesNotThrow(() => engine.proc.emit('error', new Error('kill EPERM')));
    assert.ok(logs.some((l) => l.includes('kill EPERM')));
  } finally {
    await engine.stop();
  }
});
