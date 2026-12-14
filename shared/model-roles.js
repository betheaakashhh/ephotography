// The model registry (shared/models.json) has two lists:
//   models   - background-removal ("segment") networks. The user picks one in Settings.
//   matting  - optional add-ons that refine the hair edge of a cut-out (2.5.0). Never picked, never a fallback
//              for a cut-out: the engine uses one when it is installed, the setting is on and the quality is Maximum.
// The app works with one flat list in which every entry says which kind it is (`role`).

export const ROLE_SEGMENT = 'segment';
export const ROLE_MATTING = 'matting';

/** Every registry entry with its role, segmentation models first. */
export function allModels(registry) {
  return [
    ...(registry?.models || []).map((m) => ({ ...m, role: ROLE_SEGMENT })),
    ...(registry?.matting || []).map((m) => ({ ...m, role: ROLE_MATTING })),
  ];
}

export const isMatting = (m) => m?.role === ROLE_MATTING;

/** Splits a flat list (the app's `models:update` payload) into the two kinds. A missing role means segmentation. */
export function splitModels(list) {
  const all = Array.isArray(list) ? list : [];
  return { segment: all.filter((m) => !isMatting(m)), matting: all.filter(isMatting) };
}
