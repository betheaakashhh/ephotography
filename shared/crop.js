// Spec-driven passport crop. Shared by the renderer (live preview) and the main
// process (batch jobs) so what you see is exactly what gets printed.
//
// Input measurements come from the engine (photo.process -> face):
//   crownY  top of the hair      chinY  bottom of the chin
//   eyeY    eye line             cx     midpoint between the eyes
//   roll    head tilt in degrees (positive = clockwise)
// Output: a rotated rectangle in working-image pixels {cx, cy, w, h, angle}
// which the engine's photo.compose turns into the final photo.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toRad = (d) => (d * Math.PI) / 180;

export const DEFAULT_CROP_OPTIONS = Object.freeze({
  headScale: 1, // multiplies spec.headRatio (zoom)
  offsetX: 0, // fraction of crop width  (+ = subject moves left in the photo)
  offsetY: 0, // fraction of crop height (+ = subject moves up)
  straighten: true,
  maxAutoRoll: 12, // never auto-rotate more than this (a strongly tilted head is a pose, not a camera error)
  rotate: 0, // manual extra rotation in degrees
  captionRatio: 0, // bottom name/date strip as a fraction of the photo height
});

export function photoAreaAspect(spec, captionRatio = 0) {
  return spec.widthMm / (spec.heightMm * (1 - captionRatio));
}

export function computeCrop(face, work, spec, options = {}) {
  const o = { ...DEFAULT_CROP_OPTIONS, ...options };
  const aspect = photoAreaAspect(spec, o.captionRatio);
  const warnings = [];

  if (!face) {
    // centred fallback: tallest rect of the right aspect, 92% of the image height
    let h = work.height * 0.92;
    let w = h * aspect;
    if (w > work.width * 0.98) {
      w = work.width * 0.98;
      h = w / aspect;
    }
    h /= o.headScale;
    w /= o.headScale;
    return {
      crop: {
        cx: work.width / 2 - o.offsetX * w,
        cy: work.height / 2 - o.offsetY * h,
        w,
        h,
        angle: o.rotate,
      },
      headRatio: null,
      headMm: null,
      warnings: [{ code: 'no-face', message: 'No face detected - position the crop manually' }],
    };
  }

  const autoRoll = o.straighten && spec.straighten !== false && Math.abs(face.roll) <= o.maxAutoRoll ? face.roll : 0;
  if (o.straighten && Math.abs(face.roll) > o.maxAutoRoll) {
    warnings.push({ code: 'tilt', message: `Head tilted ${face.roll.toFixed(0)}° - too much to straighten automatically` });
  }
  const angle = autoRoll + o.rotate;
  const t = toRad(angle);
  const cos = Math.cos(t);
  const sin = Math.sin(t);

  // distances along the head axis (vertical distance / cos of the tilt)
  const cosRoll = Math.max(0.5, Math.cos(toRad(face.roll)));
  const dCrown = Math.max(1, (face.eyeY - face.crownY) / cosRoll);
  const dChin = Math.max(1, (face.chinY - face.eyeY) / cosRoll);
  const head = dCrown + dChin;

  const headRatio = clamp(spec.headRatio * o.headScale, 0.25, 0.97);
  const h = head / headRatio;
  const w = h * aspect;
  const topRatio = spec.topRatio ?? (1 - headRatio) * 0.35;

  // offset of the crop centre from the eye midpoint, in the (rotated) crop frame
  const down = -dCrown - topRatio * h + h / 2 - o.offsetY * h;
  const right = -o.offsetX * w;

  // crop frame axes in image coordinates
  const rx = cos;
  const ry = sin; // "right"
  const dx = -sin;
  const dy = cos; // "down"
  const eyeX = face.cx;
  const eyeY = face.eyeY;
  const crop = {
    cx: eyeX + right * rx + down * dx,
    cy: eyeY + right * ry + down * dy,
    w,
    h,
    angle,
  };

  // how much of the crop falls outside the photo (needs background padding)
  const corners = cropCorners(crop);
  const minX = Math.min(...corners.map((c) => c[0]));
  const maxX = Math.max(...corners.map((c) => c[0]));
  const minY = Math.min(...corners.map((c) => c[1]));
  const maxY = Math.max(...corners.map((c) => c[1]));
  if (minY < -0.01 * h) warnings.push({ code: 'pad-top', message: 'Not enough space above the head in the original - background is extended' });
  if (maxY > work.height + 0.02 * h) warnings.push({ code: 'pad-bottom', message: 'Shoulders are cut off in the original - bottom of the photo is padded' });
  if (minX < -0.02 * w || maxX > work.width + 0.02 * w) warnings.push({ code: 'pad-sides', message: 'Photo is too narrow - sides are padded with background' });

  const effHeightMm = spec.heightMm * (1 - o.captionRatio);
  const headMm = headRatio * effHeightMm;
  if (spec.headRange) {
    const [lo, hi] = spec.headRange;
    if (headRatio < lo - 1e-6 || headRatio > hi + 1e-6) {
      warnings.push({ code: 'head-size', message: `Head is ${(headRatio * 100).toFixed(0)}% of the photo - spec allows ${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}%` });
    }
  }
  return { crop, headRatio, headMm, warnings };
}

export function cropCorners(crop) {
  const t = toRad(crop.angle || 0);
  const c = Math.cos(t);
  const s = Math.sin(t);
  const hw = crop.w / 2;
  const hh = crop.h / 2;
  return [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ].map(([x, y]) => [crop.cx + x * c - y * s, crop.cy + x * s + y * c]);
}

// Map a point in the output photo (u,v in 0..1) back to working-image pixels.
export function outputToWork(crop, u, v) {
  const t = toRad(crop.angle || 0);
  const x = (u - 0.5) * crop.w;
  const y = (v - 0.5) * crop.h;
  return [crop.cx + x * Math.cos(t) - y * Math.sin(t), crop.cy + x * Math.sin(t) + y * Math.cos(t)];
}

export function mmToPx(mm, dpi) {
  return Math.round((mm / 25.4) * dpi);
}
