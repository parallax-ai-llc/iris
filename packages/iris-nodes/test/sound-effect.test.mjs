/**
 * GEN_SOUND_EFFECT: node definition, billing plan and length/model rules.
 * Run with `pnpm --filter iris-nodes test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getNodeDefinition,
  resolveNodeBillingPlan,
  computeNodeBillingTokens,
  resolveSoundEffectSeconds,
  resolveSoundEffectModel,
  SOUND_EFFECT_BILLING_MODELS,
  IRIS_DEFAULT_NODE_MODELS,
  PROVIDER_REQUIRED_NODE_TYPES,
} from '../dist/index.js';

test('definition: text prompt in, audio out, ElevenLabs sound effect capability', () => {
  const def = getNodeDefinition('GEN_SOUND_EFFECT');
  assert.ok(def);
  assert.equal(def.category, 'GENERATOR');
  assert.equal(def.aiCapability, 'text-to-sound-effect');
  assert.deepEqual(
    def.inputs.map(p => [p.name, p.type, p.required]),
    [['prompt', 'text', true]]
  );
  assert.deepEqual(def.outputs.map(p => [p.name, p.type]), [['audio', 'audio']]);
  const fields = Object.fromEntries(def.configFields.map(f => [f.name, f]));
  assert.ok(fields.provider && fields.model);
  assert.equal(fields.duration.type, 'number');
  assert.equal(fields.duration.min, 0.5);
  assert.equal(fields.duration.max, 30);
  assert.equal(fields.duration.defaultValue, undefined);
  assert.equal(fields.promptInfluence.defaultValue, 0.3);
  assert.equal(fields.loop.type, 'toggle');
});

test('default model is ElevenLabs v2, so provider/model are optional', () => {
  assert.deepEqual(IRIS_DEFAULT_NODE_MODELS.GEN_SOUND_EFFECT, {
    provider: 'elevenlabs',
    model: 'eleven_text_to_sound_v2',
  });
  assert.equal(PROVIDER_REQUIRED_NODE_TYPES.has('GEN_SOUND_EFFECT'), false);
});

test('length: empty = 5, clamped to 0.5..30, one decimal', () => {
  assert.equal(resolveSoundEffectSeconds(undefined), 5);
  assert.equal(resolveSoundEffectSeconds(''), 5);
  assert.equal(resolveSoundEffectSeconds('abc'), 5);
  assert.equal(resolveSoundEffectSeconds('8'), 8);
  assert.equal(resolveSoundEffectSeconds(0.1), 0.5);
  assert.equal(resolveSoundEffectSeconds(99), 30);
  assert.equal(resolveSoundEffectSeconds(12.34), 12.3);
});

test('model: v2/v3 kept, anything else runs as v2', () => {
  assert.deepEqual([...SOUND_EFFECT_BILLING_MODELS], [
    'eleven_text_to_sound_v2',
    'eleven_text_to_sound_v3',
  ]);
  assert.equal(resolveSoundEffectModel('eleven_text_to_sound_v3'), 'eleven_text_to_sound_v3');
  assert.equal(resolveSoundEffectModel('suno-v6'), 'eleven_text_to_sound_v2');
  assert.equal(resolveSoundEffectModel(undefined), 'eleven_text_to_sound_v2');
});

test('billing plan: per second of the length the engine sends', () => {
  const plan = resolveNodeBillingPlan('GEN_SOUND_EFFECT', {
    settings: { model: 'eleven_text_to_sound_v3', duration: 12.5 },
  });
  assert.equal(plan.kind, 'metered');
  assert.equal(plan.billedNodeType, 'GEN_SOUND_EFFECT');
  assert.equal(plan.modelId, 'eleven_text_to_sound_v3');
  assert.equal(plan.durationSource, 'config');
  assert.equal(plan.durationSeconds, 12.5);
  assert.equal(plan.textFromPrompt, false);

  const empty = resolveNodeBillingPlan('GEN_SOUND_EFFECT', { settings: {} });
  assert.equal(empty.modelId, 'eleven_text_to_sound_v2');
  assert.equal(empty.durationSeconds, 5);

  const prices = {
    modelPricing: {
      eleven_text_to_sound_v2: { costPerUnit: 0.12 / 60, unit: 'per-second' },
    },
    flatCosts: { GEN_SOUND_EFFECT: 5000 },
    markupMultiplier: 1.4,
  };
  const tokens = seconds =>
    computeNodeBillingTokens(
      'GEN_SOUND_EFFECT',
      { modelId: 'eleven_text_to_sound_v2', durationSeconds: seconds, multiplier: 1 },
      prices
    );
  assert.ok(tokens(10) > 0);
  assert.equal(tokens(20), tokens(10) * 2);
});
