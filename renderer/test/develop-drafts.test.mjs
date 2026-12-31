import test from 'node:test';
import assert from 'node:assert/strict';
import { draftFor, dropDraft, hasDraft, keepDraft } from '../src/lib/develop-drafts.js';

const hist = (n) => ({ past: [], present: { n }, future: [] });

test('an unapplied edit is kept for the photo it was made on, with the history and the strokes the engine resolved', () => {
  const resolved = new Map([['k', { src: [1, 2] }]]);
  keepDraft('p1', 'base-A', hist(1), resolved);
  const d = draftFor('p1', 'base-A');
  assert.deepEqual(d.history.present, { n: 1 });
  assert.equal(d.resolved, resolved);
  assert.equal(draftFor('p2', 'base-A'), null, 'another photo has none');
});

test('a draft made from other settings than the photo has now is ignored', () => {
  keepDraft('p3', 'base-A', hist(1), new Map());
  assert.equal(draftFor('p3', 'base-B'), null, 'the photo was edited elsewhere meanwhile');
});

test('Apply and Discard drop the draft, and the newest edit replaces the older one', () => {
  keepDraft('p4', 'b', hist(1), new Map());
  keepDraft('p4', 'b', hist(2), new Map());
  assert.equal(draftFor('p4', 'b').history.present.n, 2);
  assert.equal(hasDraft('p4'), true);
  dropDraft('p4');
  assert.equal(hasDraft('p4'), false);
  assert.equal(draftFor('p4', 'b'), null);
});
