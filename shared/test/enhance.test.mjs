import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel, describeResult, enhanceLock, FORMATS, MODEL_CHOICES, suggestedName, targetShort, TARGETS, uniqueName, upscaleStatus } from '../enhance.js';

const small = { id: 'small-1', variant: 'small' };
const big = { id: 'big-1', variant: 'large' };

test('the three sizes have the names the engine takes, and a short name for buttons', () => {
  assert.deepEqual(TARGETS.map((t) => t.id), ['2x', '2k', '4k']);
  assert.deepEqual(TARGETS.map((t) => t.short), ['2×', '2K', '4K']);
  assert.equal(targetShort('2k'), '2K');
  assert.equal(targetShort('8k'), '8K', 'anything else in capitals');
  assert.deepEqual(FORMATS.map((f) => f[0]), ['jpg', 'png']);
  assert.deepEqual(MODEL_CHOICES.map((c) => c[0]), ['auto', 'small', 'big']);
});

test('ID photos are locked, with a reason that names the size; regular photos are not', () => {
  const id = enhanceLock({ name: 'Passport (35 × 45 mm)', widthMm: 35, heightMm: 45 });
  assert.equal(id.locked, true);
  assert.match(id.reason, /Passport \(35 × 45 mm\)/);
  assert.match(id.reason, /ID photos/);
  assert.equal(enhanceLock({ name: 'Old custom', widthMm: 35, heightMm: 45, purpose: undefined }).locked, true, 'an older custom size is an ID size');
  assert.equal(enhanceLock(null).locked, true, 'no size known: stay locked');
  const regular = enhanceLock({ name: 'Portrait 3 × 4 in', purpose: 'photo' });
  assert.deepEqual(regular, { locked: false, reason: null });
});

test('which model is used: automatic prefers the large one only where the PC may run it', () => {
  assert.equal(chooseModel({ small, big, bigAllowed: true }).model, big);
  const basic = chooseModel({ small, big, bigAllowed: false });
  assert.equal(basic.model, small);
  assert.match(basic.note, /class A and B/);
  assert.equal(chooseModel({ small }).model, small);
  assert.equal(chooseModel({ small, big: null, bigAllowed: false }).note, null);
  assert.match(chooseModel({ big, bigAllowed: false }).why, /Download the small model too/);
  assert.match(chooseModel({}).why, /No upscaling model/);
  assert.equal(chooseModel({ pref: 'small', small, big }).model, small);
  assert.match(chooseModel({ pref: 'small', big }).why, /small upscaling model is not downloaded/);
  assert.equal(chooseModel({ pref: 'big', small, big }).model, big);
  assert.match(chooseModel({ pref: 'big', small }).why, /large upscaling model is not downloaded/);
  assert.match(chooseModel({ pref: 'big', small, big, bigAllowed: false }).why, /class A and B PCs only/);
});

test('result names are made safe and never overwrite: "<name> 2K.jpg", then "(2)"', () => {
  assert.equal(suggestedName('Ravi Kumar', '2k'), 'Ravi Kumar 2K.jpg');
  assert.equal(suggestedName('IMG_0042.JPG', '4k', 'png'), 'IMG_0042 4K.png');
  assert.equal(suggestedName('a/b:c*d?', '2x'), 'a_b_c_d_ 2×.jpg');
  assert.equal(suggestedName('', '2k'), 'photo 2K.jpg');
  assert.equal(suggestedName(null, '2k', 'bmp'), 'photo 2K.jpg', 'only jpg and png are offered');
  assert.ok(suggestedName('x'.repeat(200), '2k').length <= 70);
  assert.equal(suggestedName('Ñandú Ünal 田中', '2k'), 'Ñandú Ünal 田中 2K.jpg', 'letters of any language stay');
  assert.equal(suggestedName('v1.2 final', '2k'), 'v1.2 final 2K.jpg', 'a dot in a name that is not an extension stays');
  // combining marks belong to the letters of Hindi, Tamil, Bengali ... names
  assert.equal(suggestedName('आकाश शर्मा', '2k'), 'आकाश शर्मा 2K.jpg');
  assert.equal(suggestedName('தமிழ் பெயர்', '2k'), 'தமிழ் பெயர் 2K.jpg');
  assert.equal(suggestedName('Dr. Rao', '2k'), 'Dr. Rao 2K.jpg');
  assert.equal(suggestedName('photo.v2', '2k'), 'photo.v2 2K.jpg');
  assert.equal(suggestedName('scan.tiff', '2k'), 'scan 2K.jpg');
  const taken = new Set(['a 2K.jpg', 'a 2K (2).jpg']);
  assert.equal(uniqueName('a 2K.jpg', (n) => taken.has(n)), 'a 2K (3).jpg');
  assert.equal(uniqueName('b 2K.jpg', (n) => taken.has(n)), 'b 2K.jpg');
});

test('a finished item is described in one plain line', () => {
  const r = { srcWidth: 800, srcHeight: 600, width: 1600, height: 1200, seconds: 12.4 };
  assert.equal(describeResult(r), '800 × 600 → 1600 × 1200 px in 12 s');
  assert.equal(describeResult({ ...r, seconds: 3.26 }), '800 × 600 → 1600 × 1200 px in 3.3 s');
  assert.match(describeResult({ ...r, gpuFallback: 'the graphics card ran out of memory' }), /graphics card ran out of memory, so the processor did it/);
  assert.equal(describeResult({ noop: true, reason: 'Already 2100 px.' }), 'Already 2100 px.');
  assert.equal(describeResult(null), '');
});

test('the card of a model says where it stands on this PC', () => {
  const strong = { tier: 'A', caps: { enhanceBig: true } };
  const basic = { tier: 'C', caps: { enhanceBig: false } };
  assert.match(upscaleStatus({ m: small, installed: false }).text, /Not downloaded/);
  assert.match(upscaleStatus({ m: big, installed: false, hw: basic }).text, /class A or B/);
  assert.match(upscaleStatus({ m: big, installed: false, hw: strong }).text, /Not downloaded/);
  assert.deepEqual(upscaleStatus({ m: small, installed: true, chosenId: 'small-1' }).active, true);
  assert.match(upscaleStatus({ m: big, installed: true, hw: basic, chosenId: 'small-1' }).text, /runs the small model/);
  const other = upscaleStatus({ m: small, installed: true, chosenId: 'big-1', hw: strong });
  assert.equal(other.active, false);
  assert.match(other.text, /other model/);
});
