// Printer-aware colour (2.6.0): the choices the app offers and how they become the settings the engine takes.
// Pure functions, no Electron: shared by the main process, the Print colour tab and the tests.
//
// What the app does (and does not do):
//   * Exports of a sheet (PDF / JPEG) and the colour test sheet can be converted for a printer profile you imported.
//   * The Print button is unchanged: Windows prints the sheet through the printer driver, and the driver does its own colour.
//   * ID photos (passport, visa, ...) are never colour-adjusted. Official rules ask for a plain white background and natural
//     skin tones, so the colour settings only apply to sheets made of "regular photo" sizes.

export const COLOUR_MODES = [
  ['off', 'Off - exports are exactly as before'],
  ['srgb', 'Print lab or shop - tag the file as sRGB, change nothing'],
  ['trim', 'Tone trim only - no printer profile'],
  ['profile', 'My printer profile (ICC)'],
];

// Short labels (they sit in a drop-down); the explanations are in INTENT_HELP.
export const INTENTS = [
  ['relative', 'Relative colorimetric (usual choice)'],
  ['perceptual', 'Perceptual'],
  ['saturation', 'Saturation'],
  ['absolute', 'Absolute colorimetric (proofing)'],
];

export const INTENT_HELP = {
  relative: 'Colours are kept as they are and paper white stays white. The usual choice for photos.',
  perceptual: 'Squeezes all colours a little so their differences are kept. Good when a photo has very saturated colours the printer cannot make.',
  saturation: 'Vivid colours, for graphics and charts. Not for portraits.',
  absolute: 'Also imitates the paper colour (a warm paper prints as a warm white). For proofing only: it puts a tint on the white background.',
};

export const TRIM_LIMITS = {
  brightness: { min: -40, max: 40, step: 1, label: 'Brightness' },
  contrast: { min: -50, max: 50, step: 1, label: 'Contrast' },
  saturation: { min: -60, max: 60, step: 1, label: 'Colour strength' },
};

// Starting points only: nobody can know what a printer does with a paper without printing the test sheet.
// The trim never moves black or white, so paper white stays paper white.
export const PRESETS = [
  { id: 'off', name: 'Off', mode: 'off', note: 'Exports are exactly as they were before 2.6.0.' },
  { id: 'lab', name: 'Print lab or shop', mode: 'srgb', note: 'Most labs convert from sRGB themselves. The file is tagged sRGB so they know what it is, and nothing is changed.' },
  { id: 'inktank-glossy', name: 'Ink-tank printer, glossy photo paper', mode: 'trim', intent: 'relative', bpc: true, brightness: 6, contrast: 0, saturation: 0, note: 'A small lift in the mid-tones. Ink-tank printers with the driver\'s colour management off often print a little dark. Print the test sheet and adjust.' },
  { id: 'inktank-matte', name: 'Ink-tank printer, matte or plain paper', mode: 'trim', intent: 'relative', bpc: true, brightness: 8, contrast: 6, saturation: 8, note: 'Plain and matte paper soak up ink, so colours look flatter. A little more contrast and colour strength. Print the test sheet and adjust.' },
  { id: 'profile', name: 'My printer profile', mode: 'profile', intent: 'relative', bpc: true, brightness: 0, contrast: 0, saturation: 0, note: 'The right way: a profile made for your printer and paper (from the paper maker, or made with a measuring device).' },
];

/** Settings a preset puts in place (always all of them, so choosing a preset never leaves old values behind). */
export function presetSettings(preset) {
  return {
    'print.colourPreset': preset.id,
    'print.colourMode': preset.mode,
    'print.colourIntent': preset.intent || 'relative',
    'print.colourBpc': preset.bpc !== false,
    'print.colourBrightness': preset.brightness || 0,
    'print.colourContrast': preset.contrast || 0,
    'print.colourSaturation': preset.saturation || 0,
  };
}

/** 'photo' only when the size was marked as a regular photo; everything else (all built-in sizes, old custom sizes) is an ID photo. */
export function specPurpose(spec) {
  return spec && spec.purpose === 'photo' ? 'photo' : 'id';
}

/** Are colour settings allowed on a sheet made of these sizes? One ID photo on the sheet switches them off for the whole sheet. */
export function colourLock(specs) {
  const ids = (specs || []).filter((s) => specPurpose(s) !== 'photo');
  if (!ids.length) return { locked: false, names: [], reason: null };
  const names = [...new Set(ids.map((s) => s.name))];
  return {
    locked: true,
    names,
    reason: `Colour settings are off for sheets with ID photos (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''}): passport and visa rules ask for a plain white background and natural skin tones, so these are never adjusted.`,
  };
}

/**
 * The colour dictionary the engine takes (see engine/ephoto_engine/colour.py), or null for "no colour handling".
 * @param {(key: string) => any} get settings getter
 * @param {string|null} profilePath absolute path of the chosen profile file (null when none or missing)
 * @returns {{ok: true, mode: string, cfg: object|null} | {ok: false, error: string, code: string}}
 */
export function colourConfig(get, profilePath) {
  const mode = get('print.colourMode') || 'off';
  const adjust = {
    brightness: Number(get('print.colourBrightness')) || 0,
    contrast: Number(get('print.colourContrast')) || 0,
    saturation: Number(get('print.colourSaturation')) || 0,
  };
  if (mode === 'off') return { ok: true, mode, cfg: null };
  if (mode === 'srgb') return { ok: true, mode, cfg: { adjust: {} } };
  if (mode === 'trim') return { ok: true, mode, cfg: { adjust } };
  if (mode === 'profile') {
    if (!get('print.colourProfile')) return { ok: false, code: 'no-profile', error: 'No printer profile is chosen. Import one in Print colour, or pick another option.' };
    if (!profilePath) return { ok: false, code: 'missing', error: 'The chosen printer profile is not available any more. Import it again in Print colour.' };
    return { ok: true, mode, cfg: { profile: profilePath, intent: get('print.colourIntent') || 'relative', bpc: get('print.colourBpc') !== false, adjust } };
  }
  return { ok: false, code: 'unknown-mode', error: `Unknown colour option "${mode}".` };
}

/** One line for the status area. */
export function describeColour(mode, profileName) {
  if (mode === 'off') return 'Plain sRGB (no colour settings)';
  if (mode === 'srgb') return 'Tagged sRGB for a print lab';
  if (mode === 'trim') return 'Tone trim, no printer profile';
  if (mode === 'profile') return profileName ? `Converted for ${profileName}` : 'Converted for a printer profile';
  return 'Plain sRGB';
}
