import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply3, aspectRatio, autoAdjust, cropInside, cropToAspect, describeDevelop, developGeometry, fitCrop, geoFlipped, geoRefit, geoRotated,
  geoWithAngle, geoWithAspect, homography, inv3, isIdentityDevelop, keystoneQuad, maxCrop, mul3, normalizeDevelop,
} from '../develop.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const nearPt = (p, q, eps = 1e-6) => (near(p[0], q[0], eps), near(p[1], q[1], eps));
const geo = (g) => normalizeDevelop({ geometry: g }).geometry;

test('an empty edit is the identity', () => {
  const d = normalizeDevelop(null);
  assert.equal(isIdentityDevelop(d), true);
  const G = developGeometry(d.geometry, 4000, 3000);
  assert.deepEqual([G.outW, G.outH, G.frameW, G.frameH], [4000, 3000, 4000, 3000]);
  nearPt(apply3(G.M, 123, 456), [123, 456]);
});

test('an empty edit has a real rotation of 0 (not NaN) so the first turn works', () => {
  for (const d of [normalizeDevelop(null), normalizeDevelop({}), normalizeDevelop({ geometry: { rotate: 'x' } })]) assert.strictEqual(d.geometry.rotate, 0);
  const g = geoRotated(normalizeDevelop(null).geometry, 1, 400, 300);
  assert.strictEqual(g.rotate, 90);
  assert.deepEqual([developGeometry(g, 400, 300).frameW, developGeometry(g, 400, 300).frameH], [300, 400]);
});

test('normalizeDevelop clamps values and drops malformed parts', () => {
  const d = normalizeDevelop({
    geometry: { rotate: 450, angle: 99, crop: { x: 0.9, y: 0, w: 0.5, h: 2 }, corners: [[0, 0]] },
    adjust: { exposure: 500, contrast: 'x', mono: 1 },
    retouch: [{ t: 'heal', p: [[0.5, 0.5]], r: 0.02 }, { t: 'clone', p: [[0.1, 0.1]], r: 0.02 }, { t: 'nope', p: [[0, 0]], r: 1 }],
  });
  assert.equal(d.geometry.rotate, 90);
  assert.equal(d.geometry.angle, 45);
  assert.equal(d.geometry.corners, null);
  assert.deepEqual(d.geometry.crop, { x: 0.5, y: 0, w: 0.5, h: 1 });
  assert.equal(d.adjust.exposure, 100);
  assert.equal(d.adjust.contrast, 0);
  assert.equal(d.adjust.mono, true);
  assert.equal(d.retouch.length, 1, 'clone without a source and unknown tools are dropped');
  assert.equal(isIdentityDevelop(d), false);
  assert.match(describeDevelop(d), /cropped · rotated · 2 adjustments · 1 retouch/);
});

test('crop maps the crop corner to the output origin and sets the output size', () => {
  const G = developGeometry(geo({ crop: { x: 0.25, y: 0.1, w: 0.5, h: 0.6 } }), 4000, 3000);
  near(G.outW, 2000);
  near(G.outH, 1800);
  nearPt(apply3(G.M, 1000, 300), [0, 0]);
  nearPt(apply3(G.M, 3000, 2100), [2000, 1800]);
});

test('rotate 90° clockwise swaps the frame and moves top-left to top-right', () => {
  const G = developGeometry(geo({ rotate: 90 }), 400, 300);
  assert.deepEqual([G.frameW, G.frameH], [300, 400]);
  nearPt(apply3(G.M, 0, 0), [300, 0]);
  nearPt(apply3(G.M, 400, 300), [0, 400]);
  const G2 = developGeometry(geo({ rotate: 270 }), 400, 300);
  nearPt(apply3(G2.M, 0, 0), [0, 400]);
});

test('flip mirrors in the visible (rotated) frame', () => {
  const G = developGeometry(geo({ flipH: true }), 400, 300);
  nearPt(apply3(G.M, 10, 20), [390, 20]);
  const G2 = developGeometry(geo({ rotate: 90, flipV: true }), 400, 300);
  // rotate: (0,0)->(300,0); flipV in the 300x400 frame: ->(300,400)
  nearPt(apply3(G2.M, 0, 0), [300, 400]);
});

test('straighten rotates about the frame centre, clockwise for positive angles', () => {
  const G = developGeometry(geo({ angle: 90 > 45 ? 30 : 0 }), 400, 400);
  nearPt(apply3(G.M, 200, 200), [200, 200]);
  const [x, y] = apply3(G.M, 400, 200); // right-middle moves down when turned clockwise
  assert.ok(y > 200 && x < 400);
});

test('homography maps the four corner points exactly', () => {
  const src = [[10, 20], [380, 5], [395, 290], [3, 270]];
  const dst = [[0, 0], [400, 0], [400, 300], [0, 300]];
  const H = homography(src, dst);
  src.forEach((p, i) => nearPt(apply3(H, ...p), dst[i], 1e-6));
  const Hi = inv3(H);
  dst.forEach((p, i) => nearPt(apply3(Hi, ...p), src[i], 1e-6));
  nearPt(apply3(mul3(H, Hi), 77, 88), [77, 88], 1e-6);
});

test('keystone: positive vertical widens the top, the output keeps the source size', () => {
  const q = keystoneQuad(100, 0, 1000, 800);
  assert.ok(q[0][0] > 0 && q[1][0] < 1000, 'top corners pulled in');
  assert.deepEqual(q[3], [0, 800]);
  const G = developGeometry(geo({ perspective: { v: 100, h: 0 } }), 1000, 800);
  nearPt(apply3(G.M, ...q[0]), [0, 0], 1e-6);
  near(G.outW, 1000);
});

test('corner points make a rectangle sized from the quad', () => {
  const corners = [[0.1, 0.1], [0.9, 0.15], [0.85, 0.9], [0.12, 0.85]];
  const G = developGeometry(geo({ corners }), 1000, 1000);
  nearPt(apply3(G.M, 100, 100), [0, 0], 1e-6);
  nearPt(apply3(G.M, 850, 900), [G.outW, G.outH], 1e-6);
  assert.ok(G.outW > 700 && G.outW < 800);
});

test('maxCrop fits inside the straightened picture and is as large as possible', () => {
  for (const angle of [0, 3, -7.5, 20, 45]) {
    for (const r of [null, 1, 35 / 45, 16 / 9]) {
      const c = maxCrop(r, angle, 4000, 3000);
      assert.ok(cropInside(c, angle, 4000, 3000, 1e-9), `fits at ${angle}° r=${r}`);
      const bigger = { x: c.x - 0.002, y: c.y - 0.002, w: c.w + 0.004, h: c.h + 0.004 };
      assert.ok(!cropInside(bigger, angle, 4000, 3000, 1e-9) || c.w >= 0.999 || c.h >= 0.999, `maximal at ${angle}°`);
      if (r) near((c.w * 4000) / (c.h * 3000), r, 1e-6);
    }
  }
});

test('fitCrop shrinks a crop that pokes outside after straightening, keeping its shape', () => {
  const c = fitCrop({ x: 0, y: 0, w: 1, h: 1 }, 10, 4000, 3000);
  assert.ok(cropInside(c, 10, 4000, 3000));
  near(c.w / c.h, 1, 1e-6);
  near(c.x + c.w / 2, 0.5, 1e-6);
  const off = fitCrop({ x: 0.7, y: 0.7, w: 0.5, h: 0.5 }, 0, 100, 100);
  assert.ok(cropInside(off, 0, 100, 100));
});

test('cropToAspect reshapes around the centre and respects the photo-size ratio', () => {
  const spec = { widthMm: 35, heightMm: 45 };
  const r = aspectRatio('spec', { spec });
  const c = cropToAspect({ x: 0, y: 0, w: 1, h: 1 }, r, 0, 4000, 3000);
  near((c.w * 4000) / (c.h * 3000), 35 / 45, 1e-6);
  assert.ok(cropInside(c, 0, 4000, 3000));
  near(aspectRatio('4:5', { swap: true }), 1.25);
  assert.equal(aspectRatio('free'), null);
});

test('autoAdjust brightens a dark, flat photo and cools a warm cast', () => {
  const a = autoAdjust({ p01: 0.02, p50: 0.25, p99: 0.55, meanR: 0.4, meanG: 0.3, meanB: 0.22 });
  assert.ok(a.exposure > 20);
  assert.ok(a.whites > 0);
  assert.ok(a.temperature < 0);
  const ok = autoAdjust({ p01: 0.01, p50: 0.47, p99: 0.97, meanR: 0.5, meanG: 0.5, meanB: 0.5 });
  assert.equal(ok.exposure, 0);
  assert.equal(ok.temperature, 0);
});

// ---- geometry edits: the crop must follow the picture when it is turned, flipped or straightened

const SW = 4000;
const SH = 3000;
const states = [];
for (const rotate of [0, 90, 180, 270]) {
  for (const [flipH, flipV] of [[false, false], [true, false], [false, true], [true, true]]) {
    for (const angle of [0, 7.5, -12]) {
      for (const crop of [null, { x: 0.2, y: 0.1, w: 0.5, h: 0.6 }]) {
        const g = geo({ rotate, flipH, flipV, angle, crop });
        states.push({ g: crop && !cropInside(crop, angle, developGeometry(g, SW, SH).frameW, developGeometry(g, SW, SH).frameH) ? geo({ rotate, flipH, flipV, angle }) : g });
      }
    }
  }
}

/** The source-photo point that output pixel (u, v) (0..1 of the output) comes from. */
function sourceAt(g, u, v) {
  const G = developGeometry(g, SW, SH);
  return apply3(inv3(G.M), u * G.outW, v * G.outH);
}
const probes = [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5], [0.23, 0.71], [0.9, 0.12]];

test('rotating the visible picture keeps every output pixel on the same source point', () => {
  assert.ok(states.length >= 90);
  for (const { g } of states) {
    const cw = geoRotated(g, 1, SW, SH);
    const ccw = geoRotated(g, -1, SW, SH);
    for (const [u, v] of probes) {
      // clockwise: the point at (u, v) moves to (1 - v, u); anticlockwise: to (v, 1 - u)
      nearPt(sourceAt(cw, 1 - v, u), sourceAt(g, u, v), 1e-5);
      nearPt(sourceAt(ccw, v, 1 - u), sourceAt(g, u, v), 1e-5);
    }
    const G0 = developGeometry(g, SW, SH);
    const G1 = developGeometry(cw, SW, SH);
    near(G1.outW, G0.outH, 1e-6);
    near(G1.outH, G0.outW, 1e-6);
  }
});

test('four turns bring the geometry back, left undoes right', () => {
  for (const { g } of states) {
    let t = g;
    for (let i = 0; i < 4; i++) t = geoRotated(t, 1, SW, SH);
    assert.equal(developGeometry(t, SW, SH).outW.toFixed(3), developGeometry(g, SW, SH).outW.toFixed(3));
    nearPt(sourceAt(t, 0.3, 0.8), sourceAt(g, 0.3, 0.8), 1e-5);
    const lr = geoRotated(geoRotated(g, 1, SW, SH), -1, SW, SH);
    nearPt(sourceAt(lr, 0.6, 0.2), sourceAt(g, 0.6, 0.2), 1e-5);
  }
});

test('flipping mirrors the visible picture, including the straighten angle and the crop', () => {
  for (const { g } of states) {
    const h = geoFlipped(g, 'h');
    const v = geoFlipped(g, 'v');
    for (const [u, w] of probes) {
      nearPt(sourceAt(h, 1 - u, w), sourceAt(g, u, w), 1e-5);
      nearPt(sourceAt(v, u, 1 - w), sourceAt(g, u, w), 1e-5);
    }
    const back = geoFlipped(h, 'h');
    nearPt(sourceAt(back, 0.4, 0.4), sourceAt(g, 0.4, 0.4), 1e-5);
  }
});

test('a fixed crop shape turns with the picture and the photo-size shape is rebuilt', () => {
  const spec = { widthMm: 35, heightMm: 45 };
  let g = geoWithAspect(geo({}), '4:5', SW, SH, spec);
  assert.equal(g.aspect, '4:5');
  let G = developGeometry(g, SW, SH);
  near(G.outW / G.outH, 0.8, 1e-4);
  g = geoRotated(g, 1, SW, SH, spec);
  assert.equal(g.aspect, '5:4');
  G = developGeometry(g, SW, SH);
  near(G.outW / G.outH, 1.25, 1e-4);
  g = geoWithAspect(geo({}), 'spec', SW, SH, spec);
  g = geoRotated(g, 1, SW, SH, spec);
  G = developGeometry(g, SW, SH);
  assert.equal(g.aspect, 'spec');
  near(G.outW / G.outH, 35 / 45, 1e-3, 'photo size stays portrait for the print');
});

test('straightening keeps a maximal crop maximal and never lets it leave the picture', () => {
  let g = geoWithAspect(geo({}), '1:1', SW, SH);
  for (const a of [3, 10, -8, 25, 0]) {
    g = geoWithAngle(g, a, SW, SH);
    const G = developGeometry(g, SW, SH);
    assert.ok(cropInside(G.crop, a, G.frameW, G.frameH, 1e-7), `inside at ${a}°`);
    near(G.outW / G.outH, 1, 1e-4);
  }
  const loose = geoWithAngle(geo({ crop: { x: 0.3, y: 0.3, w: 0.2, h: 0.2 } }), 5, SW, SH);
  near(loose.crop.w, 0.2, 1e-9);
  const G2 = developGeometry(geoRefit(loose, SW, SH), SW, SH);
  assert.ok(cropInside(G2.crop, 5, G2.frameW, G2.frameH, 1e-7));
});
