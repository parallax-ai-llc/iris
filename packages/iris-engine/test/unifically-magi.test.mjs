/**
 * MAGI-2 through Unifically: task input, submit, poll, error mapping.
 * fetch is mocked; nothing leaves the machine.
 * Run with `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  UnificallyAdapter,
  UNIFICALLY_API_BASE,
  UNIFICALLY_VIDEO_MODELS,
  createAdapter,
  checkVideoModelRequest,
  toNumberedReferencePrompt,
  getApiKeyForProvider,
} from '../dist/index.js';

const url = value => ({ type: 'url', value });
const limits = UNIFICALLY_VIDEO_MODELS['magi-2'];

async function setup(responses) {
  const adapter = new UnificallyAdapter();
  adapter.pollIntervalMs = 0;
  await adapter.initialize({ apiKey: 'test-key' });
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${input}`);
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  };
  return { adapter, calls, restore: () => (globalThis.fetch = original) };
}

test('registry and key name', () => {
  assert.equal(createAdapter('unifically').name, 'unifically');
  process.env.UNIFICALLY_API_KEY = 'k';
  assert.equal(getApiKeyForProvider('unifically'), 'k');
  delete process.env.UNIFICALLY_API_KEY;
});

test('text-to-video input: duration, ratio, audio default left to the provider', () => {
  const adapter = new UnificallyAdapter();
  const built = adapter.buildTaskInput(
    {
      capability: 'text-to-video',
      model: 'magi-2',
      prompt: 'dunes',
      parameters: { duration: 12, aspectRatio: '21:9', seed: 3 },
    },
    limits
  );
  assert.deepEqual(built, {
    input: { duration: 12, prompt: 'dunes', aspect_ratio: '21:9', seed: 3 },
  });
});

test('image-to-video: start and end frame, no ratio, audio off when asked', () => {
  const adapter = new UnificallyAdapter();
  const built = adapter.buildTaskInput(
    {
      capability: 'image-to-video',
      model: 'magi-2',
      prompt: 'push in',
      inputImages: [url('https://x/a.png'), url('https://x/b.png')],
      parameters: { duration: 8, aspectRatio: '9:16', generateAudio: false },
    },
    limits
  );
  assert.deepEqual(built.input, {
    duration: 8,
    prompt: 'push in',
    start_frame_url: 'https://x/a.png',
    end_frame_url: 'https://x/b.png',
    audio: false,
  });
});

test('reference-to-video: arrays in order and prompt tokens rewritten', () => {
  const adapter = new UnificallyAdapter();
  const built = adapter.buildTaskInput(
    {
      capability: 'reference-to-video',
      model: 'magi-2',
      prompt: '@image1 dances to @audio1 like [Video1]',
      inputImages: [url('https://x/i1.png'), url('https://x/i2.png')],
      inputVideos: [url('https://x/v1.mp4')],
      inputAudios: [url('https://x/a1.mp3')],
      parameters: { duration: 6 },
    },
    limits
  );
  assert.equal(built.input.prompt, 'Image 1 dances to Audio 1 like Video 1');
  assert.deepEqual(built.input.image_urls, ['https://x/i1.png', 'https://x/i2.png']);
  assert.deepEqual(built.input.video_urls, ['https://x/v1.mp4']);
  assert.deepEqual(built.input.audio_urls, ['https://x/a1.mp3']);
  assert.equal(built.input.aspect_ratio, '16:9');
});

test('out-of-range length and inline data are refused before any call', () => {
  const adapter = new UnificallyAdapter();
  assert.match(
    adapter.buildTaskInput(
      { capability: 'text-to-video', model: 'magi-2', prompt: 'x', parameters: { duration: 31 } },
      limits
    ).error,
    /4 to 30/
  );
  assert.match(
    adapter.buildTaskInput(
      {
        capability: 'image-to-video',
        model: 'magi-2',
        prompt: 'x',
        inputImages: [{ type: 'base64', value: 'iVBORw0KGgo=' }],
        parameters: { duration: 5 },
      },
      limits
    ).error,
    /reachable by URL/
  );
});

test('limits: frames and references never mix, end frame needs start, counts', () => {
  const base = {
    durationSeconds: 5,
    hasStartFrame: false,
    hasEndFrame: false,
    referenceImages: 0,
    referenceVideos: 0,
    referenceAudios: 0,
  };
  assert.equal(checkVideoModelRequest('magi-2', base), null);
  assert.match(
    checkVideoModelRequest('magi-2', { ...base, hasStartFrame: true, referenceImages: 1 }),
    /cannot be combined/
  );
  assert.match(
    checkVideoModelRequest('magi-2', { ...base, hasEndFrame: true }),
    /needs a start frame/
  );
  assert.match(
    checkVideoModelRequest('magi-2', { ...base, referenceImages: 11 }),
    /10 reference images/
  );
  assert.match(
    checkVideoModelRequest('magi-2', { ...base, referenceVideos: 2, referenceVideoSeconds: [20, 15] }),
    /add up to 30/
  );
  assert.match(
    checkVideoModelRequest('magi-2', { ...base, referenceAudios: 1, referenceAudioSeconds: [1] }),
    /2 to 30 seconds/
  );
  assert.equal(checkVideoModelRequest('veo-3', { ...base, durationSeconds: 99 }), null);
  assert.equal(toNumberedReferencePrompt('mail@image1.com @image12'), 'mail@image1.com Image 12');
});

test('submit, report the task, poll to completed', async () => {
  const { adapter, calls, restore } = await setup([
    { body: { code: 200, success: true, data: { task_id: 't1', status: 'processing' } } },
    { body: { code: 200, success: true, data: { task_id: 't1', status: 'processing' } } },
    {
      body: {
        code: 200,
        success: true,
        data: { task_id: 't1', status: 'completed', output: { video_url: 'https://cdn/v.mp4' } },
      },
    },
  ]);
  const reported = [];
  try {
    const res = await adapter.execute({
      capability: 'text-to-video',
      model: 'magi-2',
      prompt: 'dunes',
      parameters: { duration: 10 },
      onProviderTask: task => reported.push(task),
    });
    assert.equal(res.success, true);
    assert.equal(res.outputs[0].url, 'https://cdn/v.mp4');
    assert.equal(res.outputs[0].duration, 10);
    assert.ok(Math.abs(res.usage.estimatedCost - 0.72) < 1e-9);
    assert.deepEqual(reported, [{ provider: 'unifically', taskId: 't1', model: 'magi-2' }]);
    assert.equal(calls[0].url, `${UNIFICALLY_API_BASE}/tasks`);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      model: 'sand-ai/magi-2',
      input: { duration: 10, prompt: 'dunes', aspect_ratio: '16:9' },
    });
    assert.equal(calls[1].url, `${UNIFICALLY_API_BASE}/tasks/t1`);
  } finally {
    restore();
  }
});

test('failed task becomes a generation error with the provider text kept for operators', async () => {
  const { adapter, restore } = await setup([
    { body: { code: 200, success: true, data: { task_id: 't2', status: 'processing' } } },
    {
      body: {
        code: 200,
        success: true,
        data: { task_id: 't2', status: 'failed', error_message: 'render crashed', debug_response: 'secret' },
      },
    },
  ]);
  try {
    const res = await adapter.execute({
      capability: 'text-to-video',
      model: 'magi-2',
      prompt: 'x',
      parameters: { duration: 5 },
    });
    assert.equal(res.success, false);
    assert.match(res.error.code, /^IRIS_GEN_/);
    assert.match(res.error.providerMessage, /render crashed/);
    assert.equal(JSON.stringify(res.rawResponse).includes('secret'), false);
  } finally {
    restore();
  }
});

test('submit errors map by HTTP status (balance, moderation, rate limit)', async () => {
  const cases = [
    [402, 'insufficient_balance'],
    [400, 'nsfw_flagged'],
    [429, 'rate_limit_exceeded'],
  ];
  for (const [status, errorCode] of cases) {
    const { adapter, restore } = await setup([
      {
        status,
        body: { success: false, code: status, data: { message: 'no', error_code: errorCode } },
      },
    ]);
    try {
      const res = await adapter.execute({
        capability: 'text-to-video',
        model: 'magi-2',
        prompt: 'x',
        parameters: { duration: 5 },
      });
      assert.equal(res.success, false);
      assert.equal(res.error.providerStatus, status);
      assert.match(res.error.providerMessage, new RegExp(errorCode));
    } finally {
      restore();
    }
  }
});

test('poll survives a 503 and resumeTask picks a task up again', async () => {
  const { adapter, restore } = await setup([
    { status: 503, body: { success: false, code: 503, data: { message: 'busy' } } },
    {
      body: {
        code: 200,
        success: true,
        data: { task_id: 't3', status: 'completed', output: { video_url: 'https://cdn/r.mp4' } },
      },
    },
  ]);
  try {
    const res = await adapter.resumeTask('t3', 'magi-2');
    assert.equal(res.success, true);
    assert.equal(res.outputs[0].url, 'https://cdn/r.mp4');
  } finally {
    restore();
  }
});
