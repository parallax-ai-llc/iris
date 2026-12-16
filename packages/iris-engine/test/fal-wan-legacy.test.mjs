/**
 * fal deleted the wan-i2v, wan-i2v-turbo and wan-t2v apps. The old catalog
 * strings stay as keys and are sent to the live Wan 2.2 A14B / Wan 2.6
 * endpoints. Run with `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FalAdapter } from '../dist/index.js';

const fal = new FalAdapter();
const IMG = 'https://example.com/a.png';

test('legacy Wan strings map to live fal endpoints', () => {
  const cases = [
    ['fal-ai/wan-i2v-turbo/v2.1', 'fal-ai/wan/v2.2-a14b/image-to-video/turbo', 'fal-ai/wan/v2.2-a14b/text-to-video/turbo'],
    ['fal-ai/wan-i2v/v2.1', 'fal-ai/wan/v2.2-a14b/image-to-video', 'fal-ai/wan/v2.2-a14b/text-to-video'],
    ['fal-ai/wan-i2v/v2.6', 'wan/v2.6/image-to-video', 'wan/v2.6/text-to-video'],
    ['fal-ai/wan-t2v/v2.6', 'wan/v2.6/image-to-video', 'wan/v2.6/text-to-video'],
  ];
  for (const [model, i2v, t2v] of cases) {
    assert.equal(fal.mapModelToEndpoint(model, 'image-to-video'), i2v);
    assert.equal(fal.mapModelToEndpoint(model), t2v);
  }
});

test('Wan 2.2 turbo: 720p, no duration or frame count', () => {
  const input = fal.buildVideoInput(
    'fal-ai/wan-i2v-turbo/v2.1',
    'slap the alarm',
    { duration: 5, aspectRatio: '16:9' },
    IMG
  );
  assert.deepEqual(input, {
    prompt: 'slap the alarm',
    image_url: IMG,
    resolution: '720p',
    aspect_ratio: '16:9',
  });
});

test('Wan 2.2 A14B: frames from seconds at 16 fps', () => {
  const input = fal.buildVideoInput(
    'fal-ai/wan-i2v/v2.1',
    'x',
    { duration: 3, aspectRatio: '4:3' },
    IMG
  );
  assert.equal(input.num_frames, 49);
  assert.equal(input.frames_per_second, 16);
  assert.equal(input.resolution, '720p');
  assert.equal(input.aspect_ratio, undefined);
  assert.equal(input.duration, undefined);
});

test('Wan 2.6: string duration snapped to 5/10/15, 720p pinned', () => {
  const t2v = fal.buildVideoInput('fal-ai/wan-t2v/v2.6', 'x', {
    duration: 12,
    aspectRatio: '3:4',
  });
  assert.deepEqual(t2v, {
    prompt: 'x',
    resolution: '720p',
    duration: '10',
    aspect_ratio: '3:4',
  });
  const i2v = fal.buildVideoInput(
    'fal-ai/wan-i2v/v2.6',
    'x',
    { duration: 15, aspectRatio: '16:9' },
    IMG
  );
  assert.deepEqual(i2v, {
    prompt: 'x',
    image_url: IMG,
    resolution: '720p',
    duration: '15',
  });
});
