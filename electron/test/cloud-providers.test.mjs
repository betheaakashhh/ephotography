// Cloud storage must not be steered outside its folder, and must never wait forever.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FolderProvider, S3Provider } from '../services/sync/providers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ephoto-providers-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('folder provider refuses a backslash in a key', async () => {
  const p = new FolderProvider({ root: path.join(tmp, 'keys') });
  await assert.rejects(p.put('a/..\\..\\b', Buffer.from('x')), /Bad key/);
});

const s3 = (fetchImpl) => new S3Provider({ endpoint: 'example.invalid', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetchImpl, timeoutMs: 50, retryMs: 1 });

test('S3: a server that never answers times out, even if the transport ignores the abort signal', async () => {
  let calls = 0;
  const hang = () => {
    calls++;
    return new Promise(() => {});
  };
  await assert.rejects(s3(hang).get('a'), { name: 'TimeoutError' });
  assert.equal(calls, 3);
});

test('S3: a download that stops half way times out', async () => {
  const stalled = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }));
  await assert.rejects(s3(stalled).get('a'), { name: 'TimeoutError' });
});

test('S3: a passing 500 is retried', async () => {
  let calls = 0;
  const flaky = async () => (++calls === 1 ? new Response('busy', { status: 500 }) : new Response('hello'));
  assert.equal((await s3(flaky).get('a')).toString(), 'hello');
});
