// Enhance to 2K (2.7.0): the parts of the feature that are plain rules and wording, so the main process, the screen and
// the demo backend all say the same thing and the rules are tested without Electron. The work itself is in
// engine/ephoto_engine/enhance.py; the sequencing is in electron/services/enhance.js.
import { specPurpose } from './print-colour.js';

/** The sizes the person can ask for. `id` is what the engine takes ("2x", "2k", "4k"). */
export const TARGETS = [
  { id: '2x', short: '2×', label: '2× (both sides twice as long)' },
  { id: '2k', short: '2K', label: '2K (2048 px on the long side)' },
  { id: '4k', short: '4K', label: '4K (4096 px on the long side)' },
];

/** File types for the result: [value, tooltip]. */
export const FORMATS = [
  ['jpg', 'JPEG: a smaller file; no transparency (a cut-out picture gets a white background)'],
  ['png', 'PNG: a larger file; keeps the transparency of a cut-out picture'],
];

/** The Enhance model setting: [value, label] for a Select. */
export const MODEL_CHOICES = [
  ['auto', 'Automatic (the large model on a strong PC, otherwise the small one)'],
  ['small', 'Small model (any PC, faster)'],
  ['big', 'Large model (class A and B PCs only, slower, cleaner detail)'],
];

/** "2K" for "2k", "2×" for "2x"; anything else in capitals. */
export function targetShort(target) {
  return TARGETS.find((t) => t.id === target)?.short || String(target || '').toUpperCase();
}

/**
 * ID photos are never enhanced: the network invents detail, and passport and visa rules ask for an unretouched
 * picture. Same lock as printer colour: a size is a regular photo only when it was marked as one (`purpose: 'photo'`);
 * every built-in size and every older custom size counts as an ID size.
 * @returns {{locked: boolean, reason: string|null}}
 */
export function enhanceLock(spec) {
  if (specPurpose(spec) === 'photo') return { locked: false, reason: null };
  const name = spec?.name || 'This size';
  return {
    locked: true,
    reason: `${name} is a size for ID photos, and ID photos are not enhanced: passport and visa rules ask for an unretouched picture, and the model draws detail that was never there. To enlarge this photo anyway, give it a regular-photo size.`,
  };
}

/**
 * Which upscaling model to use.
 * @param {{pref?: string, small?: object|null, big?: object|null, bigAllowed?: boolean}} o
 *   small, big: the installed registry entries (null when not downloaded); bigAllowed: this PC's class may run the large model
 *   (true when the engine has not reported the PC yet: it refuses a model that cannot run)
 * @returns {{model: object|null, why: string|null, note: string|null}}
 */
export function chooseModel({ pref = 'auto', small = null, big = null, bigAllowed = true } = {}) {
  const none = 'No upscaling model is downloaded yet. Download one on the AI Models page (Add-ons).';
  if (pref === 'small') return small ? { model: small, why: null, note: null } : { model: null, why: 'The small upscaling model is not downloaded (AI Models > Add-ons).', note: null };
  if (pref === 'big') {
    if (!big) return { model: null, why: 'The large upscaling model is not downloaded (AI Models > Add-ons).', note: null };
    if (!bigAllowed) return { model: null, why: 'The large model runs on class A and B PCs only. Choose the small model or Automatic.', note: null };
    return { model: big, why: null, note: null };
  }
  if (big && bigAllowed) return { model: big, why: null, note: null };
  if (small) return { model: small, why: null, note: big && !bigAllowed ? 'The large model is downloaded but this PC runs the small one (class A and B PCs only).' : null };
  if (big) return { model: null, why: 'The large model is downloaded but this PC cannot run it (class A and B only). Download the small model too.', note: null };
  return { model: null, why: none, note: null };
}

/**
 * Where an upscaling model stands on this PC, for its card on the AI Models page.
 * @param {{m: {variant: string}, installed: boolean, chosenId: string|null, hw?: object|null}} o
 *   chosenId: the model Enhance would use right now; hw: the engine's hardware probe (`caps.enhanceBig`)
 * @returns {{active: boolean, text: string}}
 */
export function upscaleStatus({ m, installed, chosenId = null, hw = null }) {
  const large = m?.variant === 'large';
  const cannot = large && hw?.caps?.enhanceBig === false;
  const cls = hw?.tier ? ` (class ${hw.tier})` : '';
  if (!installed) {
    if (cannot) return { active: false, text: `Not downloaded. This PC${cls} cannot run it: the large model needs a class A or B PC. Use the small one.` };
    return { active: false, text: large ? 'Not downloaded. Cleaner detail than the small model, but slower; for class A and B PCs.' : 'Not downloaded. Enhance to 2K needs one model; this small one runs on every PC.' };
  }
  if (cannot) return { active: false, text: `Downloaded, but this PC${cls} runs the small model: the large one is for class A and B PCs only.` };
  if (chosenId === m.id) return { active: true, text: 'In use by Edit > Enhance to 2K.' };
  return { active: false, text: 'Downloaded. Enhance to 2K is using the other model (Settings > Processing > Enhance model).' };
}

/** Where a result goes by default: "<name> 2K.jpg". The name is made safe for any file system. */
export function suggestedName(name, target, format = 'jpg') {
  const base = String(name || 'photo').replace(/\.(jpe?g|png|webp|bmp|tiff?)$/i, '').replace(/[^\p{L}\p{N}\p{M} ._-]+/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'photo';
  return `${base} ${targetShort(target)}.${format === 'png' ? 'png' : 'jpg'}`;
}

/** The first of `name`, `name (2)`, `name (3)` ... that is not taken. `exists` says whether a file name is taken. */
export function uniqueName(name, exists) {
  if (!exists(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; i < 1000; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!exists(n)) return n;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** One line for a finished item, for the list and the toast. `r` is the engine's result. */
export function describeResult(r) {
  if (!r) return '';
  if (r.noop) return r.reason || 'Already big enough: nothing was changed.';
  const secs = Number(r.seconds);
  const time = Number.isFinite(secs) ? ` in ${secs < 10 ? secs.toFixed(1) : Math.round(secs)} s` : '';
  const gpu = r.gpuFallback ? ` (${r.gpuFallback}, so the processor did it)` : '';
  return `${r.srcWidth} × ${r.srcHeight} → ${r.width} × ${r.height} px${time}${gpu}`;
}
