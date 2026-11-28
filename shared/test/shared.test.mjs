import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { layoutSheet, gridFit, suggestPapers } from '../layout.js';
import { computeCrop, cropCorners } from '../crop.js';

const papers = JSON.parse(readFileSync(new URL('../papers.json', import.meta.url))).papers;
const specs = JSON.parse(readFileSync(new URL('../specs.json', import.meta.url))).specs;
const P = (id) => papers.find((p) => p.id === id);
const S = (id) => specs.find((s) => s.id === id);

test('8 passport photos fit on 4x6 in landscape (Indian studio standard)', () => {
  const r = layoutSheet({ paper: P('4x6'), items: [{ w: 35, h: 45, copies: 8 }] });
  assert.equal(r.capacity, 8);
  assert.equal(r.orientation, 'landscape');
  assert.equal(r.pages.length, 1);
  for (const pl of r.pages[0].placements) {
    assert.ok(pl.x >= 3 - 1e-6 && pl.y >= 3 - 1e-6, 'inside margin');
    assert.ok(pl.x + pl.w <= r.paperW - 3 + 1e-6 && pl.y + pl.h <= r.paperH - 3 + 1e-6);
  }
});

test('A4 holds 30 passport photos', () => {
  assert.equal(gridFit(210, 297, 35, 45, 5, 2).capacity, 30);
  const r = layoutSheet({ paper: P('a4'), items: [{ w: 35, h: 45, copies: 30 }], margin: 5 });
  assert.equal(r.pages.length, 1);
  assert.equal(r.pages[0].placements.length, 30);
});

test('any count works: 3, 6, 9, 12, 17 on 4x6', () => {
  for (const [n, sheets] of [[3, 1], [6, 1], [9, 2], [12, 2], [17, 3]]) {
    const r = layoutSheet({ paper: P('4x6'), items: [{ w: 35, h: 45, copies: n }] });
    assert.equal(r.pages.length, sheets, `copies ${n}`);
    assert.equal(r.pages.reduce((a, p) => a + p.placements.length, 0), n);
  }
});

test('no overlaps and gap respected', () => {
  const r = layoutSheet({ paper: P('a4'), items: [{ w: 35, h: 45, copies: 30 }], gap: 2 });
  const pl = r.pages[0].placements;
  for (let i = 0; i < pl.length; i++)
    for (let j = i + 1; j < pl.length; j++) {
      const a = pl[i], b = pl[j];
      const sepX = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
      const sepY = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
      assert.ok(Math.max(sepX, sepY) >= 2 - 1e-6, `gap between ${i} and ${j}`);
    }
});

test('mixed sizes (passport + stamp) share one sheet', () => {
  const r = layoutSheet({ paper: P('4x6'), items: [{ w: 35, h: 45, copies: 4 }, { w: 20, h: 25, copies: 4 }] });
  assert.equal(r.pages.length, 1);
  assert.equal(r.pages[0].placements.length, 8);
});

test('multiple people on one sheet keep their order', () => {
  const r = layoutSheet({ paper: P('4x6'), items: [{ w: 35, h: 45, copies: 4 }, { w: 35, h: 45, copies: 4 }] });
  assert.deepEqual(r.pages[0].placements.map((p) => p.item), [0, 0, 0, 0, 1, 1, 1, 1]);
});

test('paper suggestions', () => {
  const s = suggestPapers(papers, { w: 35, h: 45 }, 12);
  assert.ok(s.length > 3);
  assert.ok(s.find((x) => x.paper.id === '4x6').sheets === 2);
});

const face = { crownY: 100, chinY: 400, eyeY: 250, cx: 500, roll: 0 };
const work = { width: 1000, height: 1200 };

test('passport crop: head fills 82% (80-85% rule) and sits below the top margin', () => {
  const spec = S('in-passport');
  const { crop, headRatio, headMm } = computeCrop(face, work, spec);
  assert.ok(Math.abs(crop.h - 300 / 0.82) < 1e-6);
  assert.ok(Math.abs(crop.w / crop.h - 35 / 45) < 1e-9);
  const top = crop.cy - crop.h / 2;
  assert.ok(Math.abs(face.crownY - top - 0.06 * crop.h) < 1e-6, 'top margin');
  assert.ok(Math.abs(crop.cx - 500) < 1e-9);
  assert.ok(Math.abs(headRatio - 0.82) < 1e-9);
  assert.ok(Math.abs(headMm - 36.9) < 1e-9);
});

test('visa crop: eyes 56-69% from the bottom', () => {
  const spec = S('in-visa');
  const { crop } = computeCrop(face, work, spec);
  const eyeFromBottom = (crop.cy + crop.h / 2 - face.eyeY) / crop.h;
  assert.ok(eyeFromBottom > 0.56 && eyeFromBottom < 0.69, String(eyeFromBottom));
});

test('tilted head gets straightened, crop rotates around the face', () => {
  const tilted = { ...face, roll: 6 };
  const { crop } = computeCrop(tilted, work, S('in-passport'));
  assert.equal(crop.angle, 6);
  const corners = cropCorners(crop);
  assert.equal(corners.length, 4);
  const noStraight = computeCrop({ ...face, roll: 20 }, work, S('in-passport'));
  assert.equal(noStraight.crop.angle, 0);
  assert.ok(noStraight.warnings.some((w) => w.code === 'tilt'));
});

test('caption strip changes the photo-area aspect', () => {
  const { crop } = computeCrop(face, work, S('in-exam'), { captionRatio: 0.16 });
  assert.ok(Math.abs(crop.w / crop.h - 35 / (45 * 0.84)) < 1e-9);
});

test('padding warnings', () => {
  const r = computeCrop({ crownY: 10, chinY: 1150, eyeY: 600, cx: 500, roll: 0 }, work, S('in-passport'));
  assert.ok(r.warnings.some((w) => w.code === 'pad-top' || w.code === 'pad-bottom'));
});
