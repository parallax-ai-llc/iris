/**
 * Seedance on BytePlus ModelArk: routing and the task body ModelArk expects.
 * Run with `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BytePlusAdapter,
  BYTEPLUS_SEEDANCE_MODELS,
  routesSeedanceToBytePlus,
  createAdapter,
} from '../dist/index.js';

const adapter = new BytePlusAdapter();
const image = { type: 'url', value: 'https://example.com/a.png' };
const image2 = { type: 'url', value: 'https://example.com/b.png' };

function body(request) {
  return adapter.buildTaskBody(
    request.model,
    request,
    adapter.buildContent(request)
  );
}

test('routing: only with a key, never with a reference video', () => {
  const on = { hasBytePlusKey: true, hasVideoReference: false };
  assert.equal(routesSeedanceToBytePlus('seedance-2.5', on), true);
  assert.equal(routesSeedanceToBytePlus('seedance-2.0', on), true);
  assert.equal(routesSeedanceToBytePlus('seedance-2.0-fast', on), true);
  assert.equal(routesSeedanceToBytePlus('wan-3.0', on), false);
  assert.equal(
    routesSeedanceToBytePlus('seedance-2.5', { ...on, hasBytePlusKey: false }),
    false
  );
  assert.equal(
    routesSeedanceToBytePlus('seedance-2.5', { ...on, hasVideoReference: true }),
    false
  );
});

test('registry creates the byteplus adapter', () => {
  assert.equal(createAdapter('byteplus').name, 'byteplus');
});

test('text-to-video: ModelArk model id, 720p 16:9, explicit duration, no watermark', () => {
  assert.deepEqual(
    body({
      capability: 'text-to-video',
      model: 'seedance-2.5',
      prompt: 'dunes',
      parameters: { duration: 8 },
    }),
    {
      model: BYTEPLUS_SEEDANCE_MODELS['seedance-2.5'],
      content: [{ type: 'text', text: 'dunes' }],
      resolution: '720p',
      ratio: '16:9',
      duration: 8,
      watermark: false,
    }
  );
});

test('image-to-video on 2.5: first/last frame and adaptive ratio', () => {
  const b = body({
    capability: 'image-to-video',
    model: 'seedance-2.5',
    prompt: 'push in',
    inputImages: [image, image2],
    parameters: { aspectRatio: '9:16', generateAudio: false, seed: 7 },
  });
  assert.deepEqual(b.content, [
    { type: 'text', text: 'push in' },
    { type: 'image_url', image_url: { url: image.value }, role: 'first_frame' },
    { type: 'image_url', image_url: { url: image2.value }, role: 'last_frame' },
  ]);
  assert.equal(b.ratio, 'adaptive');
  assert.equal(b.generate_audio, false);
  assert.equal(b.seed, 7);
});

test('image-to-video on 2.0 keeps the requested ratio', () => {
  const b = body({
    capability: 'image-to-video',
    model: 'seedance-2.0',
    prompt: 'push in',
    inputImage: image,
    parameters: { aspectRatio: '9:16' },
  });
  assert.equal(b.ratio, '9:16');
  assert.equal(b.model, BYTEPLUS_SEEDANCE_MODELS['seedance-2.0']);
});

test('reference-to-video keeps reference order per type', () => {
  const b = body({
    capability: 'reference-to-video',
    model: 'seedance-2.5',
    prompt: '[Image1] meets [Image2], [Audio1] plays',
    inputImages: [image, image2],
    inputAudios: [{ type: 'url', value: 'https://example.com/a.mp3' }],
    parameters: {},
  });
  assert.deepEqual(
    b.content.slice(1).map(item => item.role),
    ['reference_image', 'reference_image', 'reference_audio']
  );
  assert.equal(b.ratio, 'adaptive');
});

test('fast stays at 480p/720p and durations are clamped per model', () => {
  const fast = body({
    capability: 'text-to-video',
    model: 'seedance-2.0-fast',
    prompt: 'x',
    parameters: { resolution: '1080p', duration: 30 },
  });
  assert.equal(fast.resolution, '720p');
  assert.equal(fast.duration, 15);
  const v25 = body({
    capability: 'text-to-video',
    model: 'seedance-2.5',
    prompt: 'x',
    parameters: { duration: 30 },
  });
  assert.equal(v25.duration, 30);
});
