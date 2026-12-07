/**
 * Text to Video reference ports, the inputs the editor shows and the
 * reference fees (Vivix W1.2) in workflow billing.
 * Run with `pnpm --filter iris-nodes test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getNodeDefinition,
  collectVideoReferenceInputs,
  visibleInputPorts,
  referenceSurchargeUsd,
  computeNodeBillingTokens,
  resolveNodeBillingPlan,
  nodeBillingParams,
  renderNodePromptSection,
  IRIS_MARKUP_MULTIPLIER,
} from '../dist/index.js';

const VIVIX_REFS = {
  imageRequestUsd: 0.015,
  imagesPerRequest: 5,
  extraImageUsd: 0.015,
  audioBlockUsd: 0.003,
  audioBlockSeconds: 5,
  videoSecondUsd: 0.09,
  unknownFileSeconds: 15,
  maxTotalSeconds: 20,
};

test('Text to Video has numbered reference ports, each after the first chained to the previous', () => {
  const def = getNodeDefinition('GEN_TEXT_TO_VIDEO');
  const names = def.inputs.map(p => p.name);
  assert.equal(names[0], 'prompt');
  assert.equal(names.filter(n => n.startsWith('referenceImage')).length, 10);
  assert.equal(names.filter(n => n.startsWith('referenceVideo')).length, 5);
  assert.equal(names.filter(n => n.startsWith('referenceAudio')).length, 5);
  const image3 = def.inputs.find(p => p.name === 'referenceImage3');
  assert.deepEqual(
    { type: image3.type, revealAfter: image3.revealAfter, required: image3.required },
    { type: 'image', revealAfter: 'referenceImage2', required: undefined }
  );
  assert.equal(def.inputs.find(p => p.name === 'referenceAudio1').revealAfter, undefined);
});

test('sound toggle shows for MAGI-2 only, on both video nodes', () => {
  for (const type of ['GEN_TEXT_TO_VIDEO', 'GEN_IMAGE_TO_VIDEO']) {
    const field = getNodeDefinition(type).configFields.find(f => f.name === 'generateAudio');
    assert.deepEqual(
      { type: field.type, defaultValue: field.defaultValue, dependsOn: field.dependsOn },
      { type: 'toggle', defaultValue: true, dependsOn: { field: 'model', value: 'magi-2' } }
    );
  }
});

test('the editor shows the first port of each kind and the next one after a used port', () => {
  const def = getNodeDefinition('GEN_TEXT_TO_VIDEO');
  const used = new Set(['referenceImage1', 'referenceImage2', 'referenceVideo1']);
  const shown = visibleInputPorts(def.inputs, n => used.has(n)).map(p => p.name);
  assert.deepEqual(shown, [
    'prompt',
    'referenceImage1',
    'referenceImage2',
    'referenceImage3',
    'referenceVideo1',
    'referenceVideo2',
    'referenceAudio1',
  ]);
});

test('references are collected in port order, arrays expanded, empty ports skipped', () => {
  const refs = collectVideoReferenceInputs({
    referenceImage2: 'b',
    referenceImage1: 'a',
    referenceImage4: ['c', 'd'],
    referenceVideo1: '',
    referenceAudio2: 'x',
    prompt: 'p',
  });
  assert.deepEqual(refs, { image: ['a', 'b', 'c', 'd'], video: [], audio: ['x'] });
});

test('reference fees: one image request fee up to 5, then per image; audio 5 s blocks; video per second; caps', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  close(referenceSurchargeUsd(VIVIX_REFS, { images: 5, audioSeconds: [], videoSeconds: [] }), 0.015);
  close(referenceSurchargeUsd(VIVIX_REFS, { images: 8, audioSeconds: [], videoSeconds: [] }), 0.06);
  // 3 s + 4 s of audio = 7 s → two 5 s blocks.
  close(referenceSurchargeUsd(VIVIX_REFS, { images: 0, audioSeconds: [3, 4], videoSeconds: [] }), 0.006);
  // 4.2 s + 6 s of video = 10.2 s → 11 billed seconds.
  close(referenceSurchargeUsd(VIVIX_REFS, { images: 0, audioSeconds: [], videoSeconds: [4.2, 6] }), 0.99);
  // Unknown lengths count 15 s each, capped at 20 s per kind (audio 60 → 20 s, video 15 + 2 s).
  close(
    referenceSurchargeUsd(VIVIX_REFS, { images: 0, audioSeconds: [null, null, null, null], videoSeconds: [null, 2] }),
    0.012 + 17 * 0.09
  );
  assert.equal(referenceSurchargeUsd(undefined, { images: 9, audioSeconds: [], videoSeconds: [] }), 0);
});

test('workflow billing adds the reference fees before the markup', () => {
  const prices = {
    modelPricing: {
      'vivix-w1.2-1080p': { costPerUnit: 0.01, unit: 'per-second', referencePricing: VIVIX_REFS },
      'magi-2': { costPerUnit: 0.072, unit: 'per-second' },
    },
    flatCosts: {},
    markupMultiplier: IRIS_MARKUP_MULTIPLIER,
  };
  const config = { provider: 'vivix', model: 'vivix-w1.2-1080p', settings: { duration: '5' } };
  const plan = resolveNodeBillingPlan('GEN_TEXT_TO_VIDEO', config);
  const references = { images: 6, audioSeconds: [null], videoSeconds: [3] };
  const tokens = computeNodeBillingTokens(
    plan.billedNodeType,
    nodeBillingParams(plan, { references }),
    prices
  );
  // 5 s × 0.01 + (0.015 + 0.015) + 0.009 + 3 × 0.09
  const usd = 0.05 + 0.03 + 0.009 + 0.27;
  assert.equal(tokens, Math.ceil(usd * IRIS_MARKUP_MULTIPLIER * 100_000));

  const magi = computeNodeBillingTokens(
    plan.billedNodeType,
    { modelId: 'magi-2', durationSeconds: 5, references },
    prices
  );
  assert.equal(magi, Math.ceil(0.36 * IRIS_MARKUP_MULTIPLIER * 100_000));
});

test('the LLM prompt lists numbered ports as one range', () => {
  const text = renderNodePromptSection(getNodeDefinition('GEN_TEXT_TO_VIDEO'));
  assert.match(text, /referenceImage1\.\.referenceImage10 \(image\)/);
  assert.match(text, /referenceAudio1\.\.referenceAudio5 \(audio\)/);
  assert.doesNotMatch(text, /referenceImage7 \(/);
});
