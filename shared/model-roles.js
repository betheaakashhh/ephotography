// The model registry (shared/models.json) has three lists:
//   models   - background-removal ("segment") networks. The user picks one in Settings.
//   matting  - optional add-ons that refine the hair edge of a cut-out (2.5.0). Never picked, never a fallback
//              for a cut-out: the engine uses one when it is installed, the setting is on and the quality is Maximum.
//   upscale  - optional add-ons of Enhance to 2K (2.7.0): a small and a large Real-ESRGAN network. Never a cut-out model.
//              Which one runs is chosen by the Enhance model setting (shared/enhance.js) and the PC (electron/services/models.js).
// The app works with one flat list in which every entry says which kind it is (`role`).

export const ROLE_SEGMENT = 'segment';
export const ROLE_MATTING = 'matting';
export const ROLE_UPSCALE = 'upscale';

/** Every registry entry with its role, segmentation models first. */
export function allModels(registry) {
  return [
    ...(registry?.models || []).map((m) => ({ ...m, role: ROLE_SEGMENT })),
    ...(registry?.matting || []).map((m) => ({ ...m, role: ROLE_MATTING })),
    ...(registry?.upscale || []).map((m) => ({ ...m, role: ROLE_UPSCALE })),
  ];
}

export const isMatting = (m) => m?.role === ROLE_MATTING;
export const isUpscale = (m) => m?.role === ROLE_UPSCALE;
/** An optional add-on: shown in its own part of the AI Models page, never offered as the cut-out model. */
export const isAddOn = (m) => isMatting(m) || isUpscale(m);

/** Splits a flat list (the app's `models:update` payload) into the three kinds. A missing role means segmentation. */
export function splitModels(list) {
  const all = Array.isArray(list) ? list : [];
  return { segment: all.filter((m) => !isAddOn(m)), matting: all.filter(isMatting), upscale: all.filter(isUpscale) };
}
