import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutosave, flushOnClose } from '../src/lib/autosave.js';

test('flush() saves the change that is still waiting, after any save already running', async () => {
  const saved = [];
  let release;
  const a = createAutosave((v) => new Promise((r) => (release = () => (saved.push(v), r()))), 10);
  a.schedule(1);
  const first = a.flush();
  a.schedule(2);
  a.schedule(3); // only the newest value matters
  const second = a.flush();
  await new Promise((r) => setTimeout(r, 0));
  release();
  await first;
  await new Promise((r) => setTimeout(r, 0));
  release();
  await second;
  assert.deepEqual(saved, [1, 3]);
  assert.equal(a.waiting(), false);
});

test('a failed save is reported to whoever flushed, and later saves still run', async () => {
  const saved = [];
  const a = createAutosave(async (v) => {
    if (v === 'bad') throw new Error('nope');
    saved.push(v);
  }, 10);
  a.schedule('bad');
  await assert.rejects(a.flush(), /nope/);
  a.schedule('good');
  await new Promise((r) => setTimeout(r, 30)); // the timer saves by itself
  assert.deepEqual(saved, ['good']);
});

test('flushOnClose saves on window close and when the editor closes', async () => {
  const saved = [];
  const target = new EventTarget();
  const a = createAutosave(async (v) => saved.push(v), 10_000);
  const closeEditor = flushOnClose(a, target);
  a.schedule('window closing');
  target.dispatchEvent(new Event('beforeunload'));
  await a.flush();
  a.schedule('tab closing');
  closeEditor();
  await a.flush();
  assert.deepEqual(saved, ['window closing', 'tab closing']);
});
