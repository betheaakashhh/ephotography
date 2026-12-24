// Print colour (2.6.0): the choices, the ID-photo lock and how settings become the engine's colour dictionary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { COLOUR_MODES, PRESETS, TRIM_LIMITS, colourConfig, colourLock, describeColour, presetSettings, specPurpose } from '../print-colour.js';
import { SETTINGS_SCHEMA, coerceSetting, defaultSettings } from '../settings-schema.js';

const getter = (o) => (k) => o[k];
const base = { 'print.colourMode': 'off', 'print.colourProfile': '', 'print.colourIntent': 'relative', 'print.colourBpc': true, 'print.colourBrightness': 0, 'print.colourContrast': 0, 'print.colourSaturation': 0 };

test('built-in sizes and old custom sizes are ID photos; only "photo" is a regular photo', () => {
  assert.equal(specPurpose({ id: 'in-passport' }), 'id');
  assert.equal(specPurpose({ purpose: 'id' }), 'id');
  assert.equal(specPurpose({ purpose: 'photo' }), 'photo');
  assert.equal(specPurpose({ purpose: 'anything else' }), 'id');
  assert.equal(specPurpose(null), 'id');
  assert.equal(specPurpose(undefined), 'id');
});

test('one ID photo on a sheet locks the colour settings for the whole sheet', () => {
  assert.equal(colourLock([{ name: 'Wallet', purpose: 'photo' }, { name: 'Wallet', purpose: 'photo' }]).locked, false);
  const l = colourLock([{ name: 'Wallet', purpose: 'photo' }, { name: 'Passport', purpose: 'id' }]);
  assert.equal(l.locked, true);
  assert.deepEqual(l.names, ['Passport']);
  assert.match(l.reason, /ID photos/);
  assert.match(l.reason, /Passport/);
  assert.equal(colourLock([]).locked, false, 'an empty sheet has nothing to lock');
  const many = colourLock(['A', 'B', 'C', 'D', 'E'].map((name) => ({ name })));
  assert.match(many.reason, /\.\.\./, 'a long list of sizes is shortened');
});

test('off gives no colour handling at all', () => {
  assert.deepEqual(colourConfig(getter(base), null), { ok: true, mode: 'off', cfg: null });
});

test('a print lab only gets the sRGB tag: nothing changes', () => {
  const r = colourConfig(getter({ ...base, 'print.colourMode': 'srgb', 'print.colourBrightness': 20 }), null);
  assert.deepEqual(r.cfg, { adjust: {} }, 'a leftover trim is not applied for a lab');
});

test('tone trim without a profile', () => {
  const r = colourConfig(getter({ ...base, 'print.colourMode': 'trim', 'print.colourBrightness': 6, 'print.colourContrast': -3, 'print.colourSaturation': 8 }), null);
  assert.deepEqual(r.cfg, { adjust: { brightness: 6, contrast: -3, saturation: 8 } });
});

test('a printer profile needs a chosen profile that still exists', () => {
  const on = { ...base, 'print.colourMode': 'profile' };
  const none = colourConfig(getter(on), null);
  assert.equal(none.ok, false);
  assert.equal(none.code, 'no-profile');
  const gone = colourConfig(getter({ ...on, 'print.colourProfile': 'abcdef0123456789' }), null);
  assert.equal(gone.ok, false);
  assert.equal(gone.code, 'missing');
  assert.match(gone.error, /Import it again/);
  const ok = colourConfig(getter({ ...on, 'print.colourProfile': 'abcdef0123456789', 'print.colourIntent': 'perceptual', 'print.colourBpc': false, 'print.colourBrightness': 4 }), 'C:/p/x.icc');
  assert.deepEqual(ok.cfg, { profile: 'C:/p/x.icc', intent: 'perceptual', bpc: false, adjust: { brightness: 4, contrast: 0, saturation: 0 } });
});

test('an unknown option is refused, not guessed', () => {
  const r = colourConfig(getter({ ...base, 'print.colourMode': 'cmyk' }), null);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unknown-mode');
});

test('every preset fills every colour setting and stays inside the limits', () => {
  assert.deepEqual(COLOUR_MODES.map((m) => m[0]), ['off', 'srgb', 'trim', 'profile']);
  for (const p of PRESETS) {
    assert.ok(COLOUR_MODES.some(([m]) => m === p.mode), `${p.id} uses a known option`);
    const s = presetSettings(p);
    assert.deepEqual(Object.keys(s).sort(), ['print.colourBpc', 'print.colourBrightness', 'print.colourContrast', 'print.colourIntent', 'print.colourMode', 'print.colourPreset', 'print.colourSaturation']);
    for (const k of ['brightness', 'contrast', 'saturation']) {
      const v = s[`print.colour${k[0].toUpperCase()}${k.slice(1)}`];
      assert.ok(v >= TRIM_LIMITS[k].min && v <= TRIM_LIMITS[k].max, `${p.id} ${k} ${v} is inside the limits`);
      assert.equal(coerceSetting(`print.colour${k[0].toUpperCase()}${k.slice(1)}`, v), v, `${p.id} ${k} survives the settings check unchanged`);
    }
    assert.ok(p.note && p.note.length > 20, `${p.id} explains itself`);
  }
  assert.equal(new Set(PRESETS.map((p) => p.id)).size, PRESETS.length, 'ids are unique');
  assert.equal(PRESETS[0].id, 'off', 'the first preset is "off"');
});

test('preset values never touch black or white by themselves: they are modest', () => {
  for (const p of PRESETS) for (const k of ['brightness', 'contrast', 'saturation']) assert.ok(Math.abs(p[k] || 0) <= 12, `${p.id} ${k} is a small starting point`);
});

test('the colour settings are in the schema, hidden from the list, and off by default', () => {
  const d = defaultSettings();
  assert.equal(d['print.colourMode'], 'off', 'nothing changes for anybody until they choose');
  assert.equal(d['print.colourProfile'], '');
  const keys = SETTINGS_SCHEMA.filter((s) => s.key.startsWith('print.colour'));
  assert.equal(keys.length, 8);
  for (const s of keys) assert.equal(s.hidden, true, `${s.key} has its own screen`);
  assert.equal(coerceSetting('print.colourMode', 'nonsense'), 'off');
  assert.equal(coerceSetting('print.colourIntent', 'nonsense'), 'relative');
  assert.equal(coerceSetting('print.colourBrightness', 999), 40, 'clamped');
  assert.equal(coerceSetting('print.colourContrast', -999), -50);
  assert.equal(coerceSetting('print.colourSaturation', 'x'), 0);
  assert.equal(coerceSetting('print.colourBpc', 0), false);
});

test('the trim limits are the engine limits', () => {
  // engine/ephoto_engine/colour.py ADJUST_LIMITS: brightness +-40, contrast +-50, saturation +-60
  assert.deepEqual([TRIM_LIMITS.brightness.min, TRIM_LIMITS.brightness.max], [-40, 40]);
  assert.deepEqual([TRIM_LIMITS.contrast.min, TRIM_LIMITS.contrast.max], [-50, 50]);
  assert.deepEqual([TRIM_LIMITS.saturation.min, TRIM_LIMITS.saturation.max], [-60, 60]);
});

test('descriptions for the status line', () => {
  assert.match(describeColour('off'), /Plain sRGB/);
  assert.match(describeColour('srgb'), /lab/);
  assert.match(describeColour('trim'), /trim/i);
  assert.match(describeColour('profile', 'Epson L3250'), /Epson L3250/);
  assert.match(describeColour('profile'), /printer profile/);
});

test('every rendering intent has a label and an explanation', async () => {
  const { INTENTS, INTENT_HELP } = await import('../print-colour.js');
  assert.deepEqual(INTENTS.map((i) => i[0]).sort(), ['absolute', 'perceptual', 'relative', 'saturation']);
  for (const [k, label] of INTENTS) {
    assert.ok(label.length <= 40, `${k}: short enough for a drop-down`);
    assert.ok(INTENT_HELP[k].length > 30, `${k} is explained`);
  }
  assert.match(INTENT_HELP.absolute, /tint/, 'absolute warns about tinting the white background');
});
