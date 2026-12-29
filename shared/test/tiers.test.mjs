import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TIER_LABEL, TIER_MODEL, addOnStatus, describeHardware, recommendedModel } from '../tiers.js';
import { allModels, isAddOn, isMatting, isUpscale, splitModels } from '../model-roles.js';
import { SETTINGS_SCHEMA } from '../settings-schema.js';

const registry = JSON.parse(readFileSync(new URL('../models.json', import.meta.url), 'utf8'));
const model = (id) => registry.models.find((m) => m.id === id);

test('every hardware class has a recommended model that exists in the registry', () => {
  for (const tier of ['A', 'B', 'C', 'D']) {
    assert.ok(TIER_LABEL[tier], `label for ${tier}`);
    assert.ok(model(TIER_MODEL[tier]), `${tier} -> ${TIER_MODEL[tier]} is in models.json`);
    assert.equal(recommendedModel(tier), TIER_MODEL[tier]);
  }
});

test('weaker PCs are never sent to a heavier model', () => {
  const sizes = ['A', 'B', 'C', 'D'].map((t) => model(TIER_MODEL[t]).sizeMB);
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] <= sizes[i - 1], `class ${'ABCD'[i]} model is not heavier than class ${'ABCD'[i - 1]}`);
  assert.ok(model(TIER_MODEL.D).sizeMB < 100, 'the minimal class gets a small download');
});

test('unknown or missing hardware gives no recommendation and no text', () => {
  assert.equal(recommendedModel(undefined), null);
  assert.equal(recommendedModel('Z'), null);
  assert.equal(describeHardware(null), null);
  assert.equal(describeHardware({}), null);
});

test('describeHardware reads like a sentence', () => {
  assert.equal(describeHardware({ tier: 'C', ramGiB: 7.7, label: 'basic' }), '8 GB memory · class C (basic PC)');
  assert.equal(describeHardware({ tier: 'A', label: 'strong' }), 'memory unknown · class A (strong PC)');
});

test('"Adapt to this PC" is a switch that is on by default', () => {
  const s = SETTINGS_SCHEMA.find((x) => x.key === 'ai.autoTune');
  assert.ok(s, 'setting exists');
  assert.equal(s.type, 'boolean');
  assert.equal(s.default, true);
  assert.equal(s.category, 'Processing');
  assert.match(s.description, /Output Log/);
});

test('the fine-hair add-on card says where it stands', () => {
  const hw = (tier, matte) => ({ tier, caps: { matte } });
  assert.deepEqual(addOnStatus({ installed: false, enabled: true, hw: hw('A', true) }), { active: false, canEnable: false, text: addOnStatus({ installed: false, enabled: false }).text });
  assert.match(addOnStatus({ installed: false, enabled: true }).text, /Not downloaded/);
  const off = addOnStatus({ installed: true, enabled: false, hw: hw('A', true) });
  assert.equal(off.canEnable, true);
  assert.equal(off.active, false);
  const weak = addOnStatus({ installed: true, enabled: true, hw: hw('C', false) });
  assert.equal(weak.active, false);
  assert.match(weak.text, /class C.*class A and B/);
  const on = addOnStatus({ installed: true, enabled: true, hw: hw('B', true) });
  assert.equal(on.active, true);
  assert.equal(addOnStatus({ installed: true, enabled: true, hw: null }).active, true, 'no probe yet: assume it can run');
});

test('"Fine-hair matting" is a switch that is on by default and the registry keeps add-ons apart from models', () => {
  const s = SETTINGS_SCHEMA.find((x) => x.key === 'ai.matting');
  assert.ok(s, 'setting exists');
  assert.equal(s.type, 'boolean');
  assert.equal(s.default, true);
  const all = allModels(registry);
  assert.equal(all.length, registry.models.length + registry.matting.length + registry.upscale.length);
  const { segment, matting, upscale } = splitModels(all);
  assert.deepEqual(segment.map((m) => m.id), registry.models.map((m) => m.id));
  assert.deepEqual(matting.map((m) => m.id), registry.matting.map((m) => m.id));
  assert.deepEqual(upscale.map((m) => m.id), registry.upscale.map((m) => m.id));
  assert.ok(matting.every(isMatting) && !segment.some(isMatting));
  assert.ok(upscale.every(isUpscale) && !segment.some(isUpscale) && !matting.some(isUpscale));
  assert.ok(all.filter(isAddOn).length === matting.length + upscale.length && !segment.some(isAddOn));
  assert.deepEqual(splitModels(undefined), { segment: [], matting: [], upscale: [] });
  assert.equal(splitModels([{ id: 'x' }]).segment.length, 1, 'no role means a segmentation model');
  const addOnIds = [...registry.matting, ...registry.upscale].map((x) => x.id);
  assert.ok(!registry.models.some((m) => addOnIds.includes(m.id)) && new Set(addOnIds).size === addOnIds.length, 'ids are unique across all lists');
  assert.ok(!Object.values(TIER_MODEL).some((id) => addOnIds.includes(id)), 'no PC class is told to use an add-on as its model');
});

test('"Graphics card" is an enum that starts on automatic and only offers numbers the engine accepts', () => {
  const s = SETTINGS_SCHEMA.find((x) => x.key === 'ai.gpuAdapter');
  assert.ok(s, 'setting exists');
  assert.equal(s.type, 'enum');
  assert.equal(s.default, 'auto');
  assert.deepEqual(s.options.map((o) => o[0]), ['auto', '0', '1', '2', '3']);
  assert.ok(s.options.every(([v]) => v === 'auto' || /^\d+$/.test(v)), 'values are "auto" or an adapter number');
});
