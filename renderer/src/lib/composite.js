// Live preview of the final photo, drawn on a <canvas>. Mirrors the engine's
// compose.py (same crop transform, background types, adjustment maths and
// caption strip) so the preview matches the printed result.

const imageCache = new Map();

export function loadImage(src) {
  if (!src) return Promise.resolve(null);
  if (imageCache.has(src)) return imageCache.get(src);
  const p = new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load ${src.slice(0, 60)}`));
    img.src = src;
  });
  imageCache.set(src, p);
  p.catch(() => imageCache.delete(src));
  if (imageCache.size > 60) imageCache.delete(imageCache.keys().next().value);
  return p;
}

/** Set ctx so that drawing in work-image pixels lands in an output of width W (crop -> output). */
export function applyCropTransform(ctx, crop, W, H, ox = 0, oy = 0) {
  const k = W / crop.w;
  ctx.translate(ox + W / 2, oy + H / 2);
  ctx.scale(k, k);
  ctx.rotate((-(crop.angle || 0) * Math.PI) / 180);
  ctx.translate(-crop.cx, -crop.cy);
}

function hexToRgb(hex) {
  const h = String(hex || '#ffffff').replace('#', '');
  const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

export function drawChecker(ctx, x, y, w, h, size = 8) {
  ctx.save();
  ctx.fillStyle = '#d9d9d9';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#f4f4f4';
  for (let yy = 0; yy < h; yy += size) {
    for (let xx = (Math.floor(yy / size) % 2) * size; xx < w; xx += size * 2) ctx.fillRect(x + xx, y + yy, Math.min(size, w - xx), Math.min(size, h - yy));
  }
  ctx.restore();
}

function fillBackground(ctx, bg, W, H, work, crop, checker) {
  const kind = bg?.type || 'solid';
  if (kind === 'transparent') {
    if (checker) drawChecker(ctx, 0, 0, W, H, Math.max(4, Math.round(W / 40)));
    return;
  }
  if (kind === 'original' && work) {
    ctx.save();
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, W, H);
    applyCropTransform(ctx, crop, W, H);
    ctx.drawImage(work, 0, 0);
    ctx.restore();
    return;
  }
  if (kind === 'gradient') {
    const ang = ((bg.angle ?? 90) * Math.PI) / 180;
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const span = Math.abs((W / 2) * dx) + Math.abs((H / 2) * dy);
    const g = ctx.createLinearGradient(W / 2 - dx * span, H / 2 - dy * span, W / 2 + dx * span, H / 2 + dy * span);
    g.addColorStop(0, bg.from || '#ffffff');
    g.addColorStop(1, bg.to || '#cfe3ff');
    ctx.fillStyle = g;
  } else {
    ctx.fillStyle = bg?.color || '#ffffff';
  }
  ctx.fillRect(0, 0, W, H);
}

function adjustPixels(data, adj) {
  const b = (adj.brightness || 0) / 100;
  const c = (adj.contrast || 0) / 100;
  const sat = (adj.saturation || 0) / 100;
  const warm = (adj.warmth || 0) / 100;
  if (!b && !c && !sat && !warm) return false;
  const cm = 1 + c * 0.6;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    let r = data[i] + b * 60;
    let g = data[i + 1] + b * 60;
    let bl = data[i + 2] + b * 60;
    if (c) {
      r = (r - 128) * cm + 128;
      g = (g - 128) * cm + 128;
      bl = (bl - 128) * cm + 128;
    }
    if (sat) {
      const y = 0.299 * r + 0.587 * g + 0.114 * bl;
      r = y + (r - y) * (1 + sat);
      g = y + (g - y) * (1 + sat);
      bl = y + (bl - y) * (1 + sat);
    }
    if (warm) {
      r += warm * 14;
      g += warm * 3;
      bl -= warm * 14;
    }
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = bl; // Uint8ClampedArray clamps
  }
  return true;
}

let scratch = null;
function scratchCanvas(w, h) {
  if (!scratch) scratch = document.createElement('canvas');
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w;
    scratch.height = h;
  }
  return scratch;
}

/**
 * Render the finished photo.
 * @param ctx 2D context sized outW x outH (device pixels)
 * @param o {work, cutout, crop, edit, outW, outH, checker}
 */
export function renderPhoto(ctx, { work, cutout, crop, edit, outW, outH, checker = true }) {
  const cap = edit?.caption?.enabled ? Math.round(outH * (edit.caption.heightRatio || 0.16)) : 0;
  const W = outW;
  const H = outH - cap;
  ctx.save();
  ctx.clearRect(0, 0, outW, outH);
  fillBackground(ctx, edit?.background, W, H, work, crop, checker);

  if (cutout) {
    const sc = scratchCanvas(W, H);
    const s = sc.getContext('2d', { willReadFrequently: true });
    s.setTransform(1, 0, 0, 1, 0, 0);
    s.clearRect(0, 0, W, H);
    s.save();
    s.imageSmoothingQuality = 'high';
    applyCropTransform(s, crop, W, H);
    s.drawImage(cutout, 0, 0);
    s.restore();
    const adj = edit?.adjust;
    if (adj && (adj.brightness || adj.contrast || adj.saturation || adj.warmth)) {
      const id = s.getImageData(0, 0, W, H);
      if (adjustPixels(id.data, adj)) s.putImageData(id, 0, 0);
    }
    ctx.drawImage(sc, 0, 0);
  }

  if (cap) drawCaption(ctx, edit.caption, W, H, cap);
  ctx.restore();
}

function drawCaption(ctx, caption, W, y0, capH) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, y0, W, capH);
  const lines = [caption.name, caption.date].filter(Boolean);
  if (!lines.length) return;
  let size = Math.max(6, Math.floor(capH / (lines.length * 1.25)));
  const font = (s) => `600 ${s}px "Inter Variable", Inter, Arial, sans-serif`;
  ctx.font = font(size);
  while (size > 6 && Math.max(...lines.map((l) => ctx.measureText(l).width)) > W * 0.94) {
    size -= 1;
    ctx.font = font(size);
  }
  ctx.fillStyle = '#000';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  const total = lines.length * size * 1.15;
  let y = y0 + (capH - total) / 2;
  for (const l of lines) {
    ctx.fillText(l, W / 2, y);
    y += size * 1.15;
  }
}

/** Average colour of the original background near the top corners - offered as a swatch. */
export function sampleBackdrop(work) {
  try {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const x = c.getContext('2d');
    x.drawImage(work, 0, 0, 32, 32);
    const d = x.getImageData(0, 0, 32, 6).data;
    let r = 0;
    let g = 0;
    let b = 0;
    const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) {
      r += d[i];
      g += d[i + 1];
      b += d[i + 2];
    }
    return '#' + [r, g, b].map((v) => Math.round(v / n).toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

export { hexToRgb };
