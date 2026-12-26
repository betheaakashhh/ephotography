import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isAppUrl } from '../services/fsutil.js';

const indexFile = path.resolve('renderer/dist/index.html');
const built = { indexFile };
const dev = { indexFile, devUrl: 'http://localhost:5173' };

test('only the app page may replace the app page', () => {
  assert.ok(isAppUrl(`${pathToFileURL(indexFile).href}#photo`, built));
  assert.ok(!isAppUrl(pathToFileURL(path.resolve('other.html')).href, built));
  assert.ok(!isAppUrl('http://localhost:5173/', built));
  assert.ok(isAppUrl('http://localhost:5173/x', dev));
  assert.ok(!isAppUrl('http://localhost.example.com/', dev));
  assert.ok(!isAppUrl('not a url', dev));
});
