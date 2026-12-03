/**
 * Kling 3.0 runs on fal (fal-ai/kling-video/v3/standard), not Replicate:
 * routing, endpoint and the input fal expects. Run with
 * `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FalAdapter, isKlingModelOnFal } from '../dist/index.js';
import { VIDEO_MODEL_MAP } from '../dist/providers/replicate-models.js';

const fal = new FalAdapter();

test('Kling 3.0 routes to fal, older Kling models stay on Replicate', () => {
  assert.equal(isKlingModelOnFal('kling-3.0'), true);
  assert.equal(isKlingModelOnFal('kling-2.6'), false);
  assert.equal(VIDEO_MODEL_MAP['kling-3.0'], undefined);
});

test('Kling 3.0 uses the fal standard endpoints', () => {
  assert.equal(
    fal.mapModelToEndpoint('kling-3.0'),
    'fal-ai/kling-video/v3/standard/text-to-video'
  );
  assert.equal(
    fal.mapModelToEndpoint('kling-3.0', 'image-to-video'),
    'fal-ai/kling-video/v3/standard/image-to-video'
  );
});

test('Kling 3.0 text-to-video input: string duration, audio off', () => {
  const input = fal.buildVideoInput('kling-3.0', 'a cat', {
    duration: 10,
    aspectRatio: '9:16',
  });
  assert.deepEqual(input, {
    prompt: 'a cat',
    aspect_ratio: '9:16',
    duration: '10',
    generate_audio: false,
  });
});

test('Kling 3.0 falls back to 16:9 for an aspect ratio fal does not take', () => {
  const input = fal.buildVideoInput('kling-3.0', 'a cat', {
    aspectRatio: '4:3',
  });
  assert.equal(input.aspect_ratio, '16:9');
  assert.equal(input.duration, '5');
});

test('Kling 3.0 image-to-video input: start/end frame, no aspect ratio', () => {
  const input = fal.buildVideoInput(
    'kling-3.0',
    'zoom in',
    { duration: 30, aspectRatio: '16:9', generateAudio: true },
    'https://example.com/a.png',
    'https://example.com/b.png'
  );
  assert.deepEqual(input, {
    prompt: 'zoom in',
    start_image_url: 'https://example.com/a.png',
    end_image_url: 'https://example.com/b.png',
    duration: '15',
    generate_audio: false,
  });
});
