// What the engine's hardware classes mean in the app: which AI model suits each class, and plain-language text.
// The class itself (A-D) comes from the engine (engine/ephoto_engine/hardware.py), which owns the limits for
// working resolution and extra passes. Only the model choice lives here because the model list does.

export const TIER_MODEL = {
  A: 'birefnet-portrait', // the cleanest hair edges; needs memory
  B: 'birefnet-portrait',
  C: 'birefnet-lite', // about 3x faster, a fraction of the memory
  D: 'modnet', // 25 MB: the only one that is comfortable on 4 GB
};

export const TIER_LABEL = { A: 'strong PC', B: 'good PC', C: 'basic PC', D: 'minimal PC' };

/** Id of the model recommended for a hardware class, or null when the class is unknown. */
export function recommendedModel(tier) {
  return TIER_MODEL[tier] || null;
}

/** "8 GB memory, class C (basic PC)" for the UI; copes with a missing probe. */
export function describeHardware(hw) {
  if (!hw || !hw.tier) return null;
  const ram = hw.ramGiB ? `${Math.round(hw.ramGiB)} GB memory` : 'memory unknown';
  return `${ram} · class ${hw.tier} (${TIER_LABEL[hw.tier] || hw.label})`;
}
