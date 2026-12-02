// Non-destructive image edits ("develop"), one JSON object per photo.
//
// Edits are applied to the ORIGINAL before background removal:
//   original -> retouch (heal / clone / red-eye) -> geometry (perspective, rotate, flip,
//   straighten, crop) -> tone and colour -> edited.jpg -> background removal
//
// Everything is stored in normalised units, so one edit renders the same on the
// ~2400 px editor preview and on the full-size original. Geometry maths lives only
// here (the engine receives the finished 3x3 matrix); the tone maths is mirrored in
// renderer/src/lib/developGL.js (GLSL) and engine/ephoto_engine/develop.py (numpy).

export const DEVELOP_VERSION = 1;
export const PROXY_MAX_SIDE = 2400;

/** Slider definitions. Values are stored as integers in [min, max]. */
export const ADJUSTMENTS = [
  { key: 'exposure', group: 'Light', label: 'Exposure', min: -100, max: 100, help: '±2 stops' },
  { key: 'contrast', group: 'Light', label: 'Contrast', min: -100, max: 100 },
  { key: 'highlights', group: 'Light', label: 'Highlights', min: -100, max: 100, help: 'Move left to bring back a bright face or sky' },
  { key: 'shadows', group: 'Light', label: 'Shadows', min: -100, max: 100, help: 'Move right to open up dark eyes and hair' },
  { key: 'whites', group: 'Light', label: 'Whites', min: -100, max: 100 },
  { key: 'blacks', group: 'Light', label: 'Blacks', min: -100, max: 100 },
  { key: 'temperature', group: 'Colour', label: 'Temperature', min: -100, max: 100, help: 'Left = cooler (blue), right = warmer (yellow)' },
  { key: 'tint', group: 'Colour', label: 'Tint', min: -100, max: 100, help: 'Left = green, right = magenta' },
  { key: 'vibrance', group: 'Colour', label: 'Vibrance', min: -100, max: 100, help: 'Boosts dull colours, protects skin' },
  { key: 'saturation', group: 'Colour', label: 'Saturation', min: -100, max: 100 },
  { key: 'sharpen', group: 'Detail', label: 'Sharpness', min: 0, max: 100 },
  { key: 'clarity', group: 'Detail', label: 'Clarity', min: -100, max: 100, help: 'Local contrast. Negative values soften skin' },
  { key: 'denoise', group: 'Detail', label: 'Noise reduction', min: 0, max: 100 },
  { key: 'vignette', group: 'Effects', label: 'Vignette', min: -100, max: 100, help: 'Left darkens the corners, right lightens them' },
];
export const ADJUST_GROUPS = ['Light', 'Colour', 'Detail', 'Effects'];

export const DEFAULT_ADJUST = Object.freeze({ ...Object.fromEntries(ADJUSTMENTS.map((a) => [a.key, 0])), mono: false });

export const DEFAULT_GEOMETRY = Object.freeze({
  rotate: 0, // 0 | 90 | 180 | 270, clockwise
  flipH: false,
  flipV: false,
  angle: 0, // straighten, degrees, clockwise, -45..45
  perspective: { v: 0, h: 0 }, // -100..100 keystone sliders
  corners: null, // [[x,y] x4] TL,TR,BR,BL in normalised source coords: this quad becomes a rectangle
  crop: null, // { x, y, w, h } normalised to the straightened frame; null = whole frame
  aspect: 'free',
});

/** One-click styles. Applying a style replaces the adjustments. */
export const STYLES = [
  { id: 'none', name: 'None', adjust: {} },
  { id: 'portrait', name: 'Portrait', adjust: { exposure: 6, contrast: -6, highlights: -18, shadows: 16, vibrance: 10, clarity: -14, temperature: 4 } },
  { id: 'bright', name: 'Bright', adjust: { exposure: 16, highlights: -12, shadows: 22, whites: 8 } },
  { id: 'vivid', name: 'Vivid', adjust: { contrast: 16, vibrance: 34, saturation: 6, clarity: 10 } },
  { id: 'warm', name: 'Warm', adjust: { temperature: 24, tint: 4, vibrance: 8 } },
  { id: 'cool', name: 'Cool', adjust: { temperature: -22, vibrance: 6 } },
  { id: 'matte', name: 'Matte', adjust: { contrast: -22, blacks: 32, saturation: -12, highlights: -10 } },
  { id: 'bw', name: 'Black & white', adjust: { mono: true, contrast: 18, clarity: 12 } },
  { id: 'bw-soft', name: 'Soft B&W', adjust: { mono: true, contrast: -10, highlights: -20, shadows: 20 } },
];

/** Crop shapes. "spec" = the selected passport/visa photo size. */
export const ASPECTS = [
  { id: 'free', label: 'Free' },
  { id: 'original', label: 'Original' },
  { id: 'spec', label: 'Photo size' },
  { id: '1:1', label: 'Square 1:1' },
  { id: '4:5', label: '4:5' },
  { id: '3:4', label: '3:4' },
  { id: '2:3', label: '2:3' },
  { id: '5:7', label: '5:7' },
  { id: '9:16', label: '9:16' },
];

export const RETOUCH_TOOLS = ['heal', 'clone', 'redeye'];

const clampN = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : 0));

/** Fill in defaults and drop anything malformed (edits come from disk / other PCs). */
export function normalizeDevelop(d) {
  const src = d && typeof d === 'object' ? d : {};
  const g = src.geometry || {};
  const adjust = { ...DEFAULT_ADJUST };
  for (const a of ADJUSTMENTS) adjust[a.key] = Math.round(clampN(src.adjust?.[a.key] ?? 0, a.min, a.max));
  adjust.mono = !!src.adjust?.mono;
  const rot = ((Math.round((Number(g.rotate) || 0) / 90) * 90) % 360 + 360) % 360; // a missing value is 0, not NaN
  const corners = Array.isArray(g.corners) && g.corners.length === 4 && g.corners.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) ? g.corners.map(([x, y]) => [clampN(x, 0, 1), clampN(y, 0, 1)]) : null;
  let crop = null;
  if (g.crop && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(g.crop[k]))) {
    const w = clampN(g.crop.w, 0.01, 1);
    const h = clampN(g.crop.h, 0.01, 1);
    crop = { x: clampN(g.crop.x, 0, 1 - w), y: clampN(g.crop.y, 0, 1 - h), w, h };
    if (crop.x < 1e-6 && crop.y < 1e-6 && crop.w > 1 - 1e-6 && crop.h > 1 - 1e-6) crop = null;
  }
  const retouch = (Array.isArray(src.retouch) ? src.retouch : [])
    .filter((s) => s && RETOUCH_TOOLS.includes(s.t) && Array.isArray(s.p) && s.p.length && Number.isFinite(s.r))
    .slice(0, 400)
    .map((s) => {
      const o = { t: s.t, r: clampN(s.r, 0.0005, 0.25), p: s.p.filter((q) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite)).slice(0, 2000).map(([x, y]) => [round5(x), round5(y)]) };
      if (Array.isArray(s.src) && s.src.length === 2 && s.src.every(Number.isFinite)) o.src = [round5(s.src[0]), round5(s.src[1])];
      if (s.t === 'heal' && s.fill) o.fill = true; // no matching patch was found: filled instead (keep it that way at full size)
      return o;
    })
    .filter((s) => s.p.length && (s.t !== 'clone' || s.src));
  return {
    v: DEVELOP_VERSION,
    geometry: {
      rotate: rot,
      flipH: !!g.flipH,
      flipV: !!g.flipV,
      angle: clampN(g.angle ?? 0, -45, 45),
      perspective: { v: Math.round(clampN(g.perspective?.v ?? 0, -100, 100)), h: Math.round(clampN(g.perspective?.h ?? 0, -100, 100)) },
      corners,
      crop,
      aspect: typeof g.aspect === 'string' ? g.aspect : 'free',
    },
    adjust,
    retouch,
    style: typeof src.style === 'string' ? src.style : null,
  };
}

const round5 = (v) => Math.round(v * 1e5) / 1e5;

export function isIdentityGeometry(g) {
  return !g.rotate && !g.flipH && !g.flipV && Math.abs(g.angle) < 1e-6 && !g.perspective.v && !g.perspective.h && !g.corners && !g.crop;
}

export function isIdentityAdjust(a) {
  return ADJUSTMENTS.every((x) => !a[x.key]) && !a.mono;
}

export function isIdentityDevelop(d) {
  const n = normalizeDevelop(d);
  return isIdentityGeometry(n.geometry) && isIdentityAdjust(n.adjust) && n.retouch.length === 0;
}

/** Short human summary for the photo editor ("Cropped · 2 adjustments · 3 retouches"). */
export function describeDevelop(d) {
  const n = normalizeDevelop(d);
  const g = n.geometry;
  const parts = [];
  if (g.crop) parts.push('cropped');
  if (g.rotate || g.flipH || g.flipV || Math.abs(g.angle) > 0.05) parts.push('rotated');
  if (g.corners || g.perspective.v || g.perspective.h) parts.push('perspective');
  const adj = ADJUSTMENTS.filter((a) => n.adjust[a.key]).length + (n.adjust.mono ? 1 : 0);
  if (adj) parts.push(`${adj} adjustment${adj === 1 ? '' : 's'}`);
  if (n.retouch.length) parts.push(`${n.retouch.length} retouch${n.retouch.length === 1 ? '' : 'es'}`);
  return parts.join(' · ');
}

// ------------------------------------------------------------------ 3x3 matrices
// Row-major [a,b,c, d,e,f, g,h,i]; points are column vectors (x, y, 1).

export const I3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);

export function mul3(A, B) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
  return r;
}

export function inv3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) throw new Error('Matrix is not invertible');
  const k = 1 / det;
  return [A * k, -(b * i - c * h) * k, (b * f - c * e) * k, B * k, (a * i - c * g) * k, -(a * f - c * d) * k, C * k, -(a * h - b * g) * k, (a * e - b * d) * k];
}

export function apply3(m, x, y) {
  const w = m[6] * x + m[7] * y + m[8];
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
}

export const translate3 = (tx, ty) => [1, 0, tx, 0, 1, ty, 0, 0, 1];
export const scale3 = (sx, sy = sx) => [sx, 0, 0, 0, sy, 0, 0, 0, 1];
export function rotate3(deg, cx = 0, cy = 0) {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  // y points down, so a positive angle turns the picture clockwise on screen
  return mul3(translate3(cx, cy), mul3([c, -s, 0, s, c, 0, 0, 0, 1], translate3(-cx, -cy)));
}

/** Homography mapping 4 src points onto 4 dst points (direct linear transform). */
export function homography(src, dst) {
  const A = [];
  const b = [];
  for (let k = 0; k < 4; k++) {
    const [x, y] = src[k];
    const [u, v] = dst[k];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solve(A, b);
  return [...h, 1];
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) throw new Error('Corner points do not form a shape that can be straightened');
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      if (f) for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// ------------------------------------------------------------------- geometry

/** Keystone sliders -> the source quad (px) that becomes the full rectangle. */
export function keystoneQuad(v, h, W, H) {
  const kv = clampN(v, -100, 100) / 100;
  const kh = clampN(h, -100, 100) / 100;
  const q = [
    [0, 0],
    [W, 0],
    [W, H],
    [0, H],
  ];
  const iv = 0.18 * Math.abs(kv) * W;
  if (kv > 0) (q[0][0] += iv), (q[1][0] -= iv); // top looked narrower -> widen it
  if (kv < 0) (q[3][0] += iv), (q[2][0] -= iv);
  const ih = 0.18 * Math.abs(kh) * H;
  if (kh > 0) (q[0][1] += ih), (q[3][1] -= ih); // left side looked shorter
  if (kh < 0) (q[1][1] += ih), (q[2][1] -= ih);
  return q;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Perspective stage: source px -> "rectified" px.
 * Returns { P, w, h } where (w, h) is the rectified frame size.
 */
export function perspectiveStage(g, W, H) {
  if (g.corners) {
    const q = g.corners.map(([x, y]) => [x * W, y * H]);
    const w = Math.max(8, (dist(q[0], q[1]) + dist(q[3], q[2])) / 2);
    const h = Math.max(8, (dist(q[0], q[3]) + dist(q[1], q[2])) / 2);
    return { P: homography(q, [[0, 0], [w, 0], [w, h], [0, h]]), w, h };
  }
  if (g.perspective?.v || g.perspective?.h) {
    const q = keystoneQuad(g.perspective.v, g.perspective.h, W, H);
    return { P: homography(q, [[0, 0], [W, 0], [W, H], [0, H]]), w: W, h: H };
  }
  return { P: I3, w: W, h: H };
}

/** Rotate by 90° steps (clockwise), then mirror in the rotated frame. */
export function orientStage(g, w, h) {
  let O;
  let ow = w;
  let oh = h;
  switch (g.rotate) {
    case 90:
      O = [0, -1, h, 1, 0, 0, 0, 0, 1];
      ow = h;
      oh = w;
      break;
    case 180:
      O = [-1, 0, w, 0, -1, h, 0, 0, 1];
      break;
    case 270:
      O = [0, 1, 0, -1, 0, w, 0, 0, 1];
      ow = h;
      oh = w;
      break;
    default:
      O = I3;
  }
  if (g.flipH) O = mul3([-1, 0, ow, 0, 1, 0, 0, 0, 1], O);
  if (g.flipV) O = mul3([1, 0, 0, 0, -1, oh, 0, 0, 1], O);
  return { O, w: ow, h: oh };
}

/**
 * The whole geometry for a source of W x H px.
 *   frame   - the straightened frame (before crop) size in px
 *   toFrame - source px -> straightened-frame px
 *   M       - source px -> output px (crop applied, scale 1)
 *   outW/H  - output size in px (unrounded)
 */
export function developGeometry(geometry, W, H) {
  const g = geometry || DEFAULT_GEOMETRY;
  const ps = perspectiveStage(g, W, H);
  const os = orientStage(g, ps.w, ps.h);
  const S = rotate3(g.angle || 0, os.w / 2, os.h / 2);
  const toFrame = mul3(S, mul3(os.O, ps.P));
  const c = g.crop || { x: 0, y: 0, w: 1, h: 1 };
  const M = mul3(translate3(-c.x * os.w, -c.y * os.h), toFrame);
  return { frameW: os.w, frameH: os.h, toFrame, M, outW: c.w * os.w, outH: c.h * os.h, crop: c };
}

/** Pixel aspect (width / height) for an aspect id; null for free. */
export function aspectRatio(id, { frameW, frameH, spec, swap = false } = {}) {
  let r = null;
  if (!id || id === 'free') return null;
  if (id === 'original') r = frameW / frameH;
  else if (id === 'spec') r = spec ? spec.widthMm / spec.heightMm : 35 / 45;
  else {
    const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(id);
    if (m) r = Number(m[1]) / Number(m[2]);
  }
  if (!r || !Number.isFinite(r)) return null;
  return swap ? 1 / r : r;
}

/** Is a crop (normalised) completely inside the picture once it has been straightened? */
export function cropInside(crop, angle, fw, fh, eps = 1e-6) {
  if (crop.x < -eps || crop.y < -eps || crop.x + crop.w > 1 + eps || crop.y + crop.h > 1 + eps) return false;
  if (Math.abs(angle) < 1e-9) return true;
  const back = rotate3(-angle, fw / 2, fh / 2);
  const pts = [
    [crop.x, crop.y],
    [crop.x + crop.w, crop.y],
    [crop.x + crop.w, crop.y + crop.h],
    [crop.x, crop.y + crop.h],
  ];
  const tol = eps * Math.max(fw, fh) + 1e-3;
  return pts.every(([x, y]) => {
    const [u, v] = apply3(back, x * fw, y * fh);
    return u >= -tol && v >= -tol && u <= fw + tol && v <= fh + tol;
  });
}

/** Largest centred crop of pixel aspect r (null = frame aspect) that fits the straightened picture. */
export function maxCrop(r, angle, fw, fh) {
  const ratio = r || fw / fh;
  const t = (Math.abs(angle) * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const w = Math.min(fw / (c + s / ratio), fh / (s + c / ratio), fw, fh * ratio);
  const h = w / ratio;
  return { x: (fw - w) / 2 / fw, y: (fh - h) / 2 / fh, w: w / fw, h: h / fh };
}

/** Shrink (keeping centre and shape) and, if needed, pull towards the middle until the crop fits. */
export function fitCrop(crop, angle, fw, fh) {
  let c = { ...crop };
  c.w = Math.min(1, c.w);
  c.h = Math.min(1, c.h);
  if (cropInside(c, angle, fw, fh)) return c;
  const cx = c.x + c.w / 2;
  const cy = c.y + c.h / 2;
  const at = (k, mx, my) => ({ x: mx - (c.w * k) / 2, y: my - (c.h * k) / 2, w: c.w * k, h: c.h * k });
  // move the centre towards the frame centre until a tiny crop there fits
  let mx = cx;
  let my = cy;
  for (let i = 0; i <= 20 && !cropInside(at(0.02, mx, my), angle, fw, fh); i++) {
    const f = i / 20;
    mx = cx + (0.5 - cx) * f;
    my = cy + (0.5 - cy) * f;
  }
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (cropInside(at(mid, mx, my), angle, fw, fh)) lo = mid;
    else hi = mid;
  }
  c = at(lo, mx, my);
  return c;
}

/** Re-shape a crop to an aspect ratio around its centre, then make it fit. */
export function cropToAspect(crop, r, angle, fw, fh) {
  if (!r) return crop;
  const c = crop || { x: 0, y: 0, w: 1, h: 1 };
  const pw = c.w * fw;
  const ph = c.h * fh;
  const area = pw * ph;
  let w = Math.sqrt(area * r);
  let h = w / r;
  const cx = c.x + c.w / 2;
  const cy = c.y + c.h / 2;
  const k = Math.min(1, fw / w, fh / h);
  w *= k;
  h *= k;
  return fitCrop({ x: cx - w / fw / 2, y: cy - h / fh / 2, w: w / fw, h: h / fh }, angle, fw, fh);
}

// ------------------------------------------------------------------- retouch

/** Normalised stroke -> pixel stroke for an image of W x H. */
export function strokeToPx(s, W, H) {
  const L = Math.max(W, H);
  return { ...s, r: s.r * L, p: s.p.map(([x, y]) => [x * W, y * H]), src: s.src ? [s.src[0] * W, s.src[1] * H] : undefined };
}

// ------------------------------------------------------- editing the geometry
// What the crop does when the picture is rotated, flipped or straightened. The image editor uses these, and
// they are tested here (shared/test/develop.test.mjs), so the UI only has to call them. Every function takes
// a geometry and the SOURCE size (w, h) in any unit: crop, points and angle are normalised.

const FULL_CROP = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });
const RATIO_RE = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/;
const isFullCrop = (c) => !c || (c.x < 1e-4 && c.y < 1e-4 && c.w > 1 - 1e-4 && c.h > 1 - 1e-4);
const sameCrop = (a, b, eps = 2e-3) => Math.abs(a.x - b.x) < eps && Math.abs(a.y - b.y) < eps && Math.abs(a.w - b.w) < eps && Math.abs(a.h - b.h) < eps;

/** developGeometry that never throws: 4 corner points that fold the picture are dropped instead. */
export function safeGeometry(g, w, h) {
  try {
    return developGeometry(g, w, h);
  } catch {
    return developGeometry({ ...g, corners: null }, w, h);
  }
}

const frameOf = (g, w, h) => {
  const G = safeGeometry(g, w, h);
  return [G.frameW, G.frameH];
};

/** Straighten. A crop that was as large as possible stays as large as possible. */
export function geoWithAngle(g, angle, w, h) {
  const [fw, fh] = frameOf(g, w, h);
  const c = g.crop || FULL_CROP;
  const r = (c.w * fw) / (c.h * fh);
  const wasMax = sameCrop(c, maxCrop(r, g.angle, fw, fh));
  const crop = wasMax ? maxCrop(r, angle, fw, fh) : fitCrop(c, angle, fw, fh);
  return { ...g, angle, crop: isFullCrop(crop) ? null : crop };
}

/** Pick a crop shape ('free', 'original', 'spec', '4:5' …): the crop is reshaped around its centre. */
export function geoWithAspect(g, id, w, h, spec) {
  const [fw, fh] = frameOf(g, w, h);
  const r = aspectRatio(id, { frameW: fw, frameH: fh, spec });
  let crop = g.crop;
  if (r) crop = cropToAspect(g.crop || FULL_CROP, r, g.angle, fw, fh);
  return { ...g, aspect: id, crop: isFullCrop(crop) ? null : crop };
}

/** After the frame changed shape (perspective, corner points): keep the crop valid and in its shape. */
export function geoRefit(g, w, h, spec) {
  if (!g.crop && Math.abs(g.angle) < 1e-6) return g;
  const [fw, fh] = frameOf(g, w, h);
  const r = aspectRatio(g.aspect, { frameW: fw, frameH: fh, spec });
  const c = g.crop || FULL_CROP;
  const crop = r ? cropToAspect(c, r, g.angle, fw, fh) : fitCrop(c, g.angle, fw, fh);
  return { ...g, crop: isFullCrop(crop) ? null : crop };
}

/** Turn the VISIBLE picture by 90° (dir 1 = clockwise, -1 = anticlockwise). The crop turns with it. */
export function geoRotated(g, dir, w, h, spec) {
  const mirrored = g.flipH !== g.flipV; // a mirror reverses the turning direction of the source
  const rotate = (((g.rotate + (mirrored ? -dir : dir) * 90) % 360) + 360) % 360;
  const c = g.crop;
  const crop = c && (dir > 0 ? { x: 1 - c.y - c.h, y: c.x, w: c.h, h: c.w } : { x: c.y, y: 1 - c.x - c.w, w: c.h, h: c.w });
  const m = RATIO_RE.exec(g.aspect);
  const aspect = m && m[1] !== m[2] ? `${m[2]}:${m[1]}` : g.aspect;
  const next = { ...g, rotate, crop, aspect };
  return aspect === 'spec' ? geoWithAspect(next, 'spec', w, h, spec) : next;
}

/** Mirror the VISIBLE picture ('h' left-right, 'v' top-bottom). The straighten angle and the crop are mirrored too. */
export function geoFlipped(g, axis) {
  const c = g.crop;
  return axis === 'h'
    ? { ...g, flipH: !g.flipH, angle: -g.angle || 0, crop: c && { ...c, x: 1 - c.x - c.w } }
    : { ...g, flipV: !g.flipV, angle: -g.angle || 0, crop: c && { ...c, y: 1 - c.y - c.h } };
}

// --------------------------------------------------------------------- auto

/**
 * Gentle automatic correction from simple image statistics (gamma-encoded, 0..1):
 * { p01, p50, p99, meanR, meanG, meanB }.
 */
export function autoAdjust(stats) {
  const { p01 = 0, p50 = 0.45, p99 = 1, meanR = 0.5, meanG = 0.5, meanB = 0.5 } = stats || {};
  const out = { ...DEFAULT_ADJUST };
  const target = 0.47;
  const stops = 2.2 * Math.log2(target / Math.max(0.02, p50));
  out.exposure = Math.round(clampN(stops * 50 * 0.7, -60, 60));
  const k = 2 ** ((2 * out.exposure) / 100 / 2.2);
  const hi = Math.min(1, p99 * k);
  const lo = p01 * k;
  if (hi < 0.94) out.whites = Math.round(clampN(((1 - hi / 0.97) / 0.2) * 100, 0, 45));
  if (hi > 0.995) out.highlights = -20;
  if (lo > 0.06) out.blacks = Math.round(clampN((-lo / 0.12) * 100 * 0.6, -40, 0));
  if (lo < 0.01 && p50 < 0.35) out.shadows = 18;
  // grey-world white balance, only half way: studio lights are often deliberately warm
  const warm = (meanR - meanB) / Math.max(0.05, (meanR + meanB) / 2);
  if (Math.abs(warm) > 0.08) out.temperature = Math.round(clampN(-warm * 120 * 0.5, -35, 35));
  const tint = (meanG - (meanR + meanB) / 2) / Math.max(0.05, meanG);
  if (Math.abs(tint) > 0.06) out.tint = Math.round(clampN(tint * 150 * 0.5, -25, 25));
  out.vibrance = 10;
  return out;
}
