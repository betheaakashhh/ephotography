import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TIER_LABEL, TIER_MODEL, describeHardware, recommendedModel } from '../tiers.js';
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
