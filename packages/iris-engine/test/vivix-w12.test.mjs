/**
 * Vivix W1.2: file upload first, job body with the uploaded URLs, poll,
 * envelope error codes. fetch is mocked; nothing leaves the machine.
 * Run with `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VivixAdapter,
  VIVIX_API_BASE,
  VIVIX_VIDEO_MODELS,
  createAdapter,
  sniffMediaMime,
  getApiKeyForProvider,
} from '../dist/index.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom', 'latin1'),
  Buffer.alloc(8),
]);
const b64 = (buffer, mimeType) => ({
  type: 'base64',
  value: buffer.toString('base64'),
  // Stored assets often carry a generic type; the bytes must decide.
  mimeType,
});

async function setup(responses) {
  const adapter = new VivixAdapter();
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

const uploaded = url => ({ body: { code: 0, message: 'ok', data: { file_id: 'f', url } } });

test('registry, key name and one model per resolution', () => {
  assert.equal(createAdapter('vivix').name, 'vivix');
  process.env.VIVIX_API_KEY = 'k';
  assert.equal(getApiKeyForProvider('vivix'), 'k');
  delete process.env.VIVIX_API_KEY;
  assert.deepEqual(
    Object.entries(VIVIX_VIDEO_MODELS).map(([id, l]) => [id, l.apiModel, l.resolution]),
    [
      ['vivix-w1.2-720p', 'vivix-w1.2', '720p'],
      ['vivix-w1.2-1080p', 'vivix-w1.2', '1080p'],
      ['vivix-w1.2-1440p', 'vivix-w1.2', '1440p'],
    ]
  );
});

test('MIME comes from the bytes', () => {
  assert.equal(sniffMediaMime(PNG), 'image/png');
  assert.equal(sniffMediaMime(MP3), 'audio/mpeg');
  assert.equal(sniffMediaMime(MP4), 'video/mp4');
  assert.equal(sniffMediaMime(Buffer.from('hello')), undefined);
});

test('reference-to-video uploads every file, then sends the returned URLs in order', async () => {
  const { adapter, calls, restore } = await setup([
    uploaded('https://vivix/i1.png'),
    uploaded('https://vivix/a1.mp3'),
    uploaded('https://vivix/v1.mp4'),
    { body: { code: 0, data: { results: [{ job_id: 'j1', status: 'queued' }] } } },
    { body: { code: 0, data: { job_id: 'j1', status: 'processing' } } },
    {
      body: {
        code: 0,
        data: { job_id: 'j1', status: 'succeeded', video_url: 'https://vivix/out.mp4', duration: 8 },
      },
    },
  ]);
  const reported = [];
  try {
    const res = await adapter.execute({
      capability: 'reference-to-video',
      model: 'vivix-w1.2-1080p',
      prompt: '@image1 sings @audio1 in the room of @video1',
      inputImages: [b64(PNG, 'application/octet-stream')],
      inputAudios: [b64(MP3)],
      inputVideos: [b64(MP4)],
      parameters: { duration: 8, aspectRatio: '1:1', seed: 9 },
      onProviderTask: task => reported.push(task),
    });
    assert.equal(res.success, true, JSON.stringify(res.error));
    assert.equal(res.outputs[0].url, 'https://vivix/out.mp4');
    assert.ok(Math.abs(res.usage.estimatedCost - 0.08) < 1e-9);
    assert.deepEqual(reported, [{ provider: 'vivix', taskId: 'j1', model: 'vivix-w1.2-1080p' }]);

    assert.deepEqual(
      calls.slice(0, 3).map(c => c.url),
      [`${VIVIX_API_BASE}/files/images`, `${VIVIX_API_BASE}/files/audios`, `${VIVIX_API_BASE}/files/videos`]
    );
    const file = calls[0].init.body.get('file');
    assert.equal(file.type, 'image/png');

    assert.equal(calls[3].url, `${VIVIX_API_BASE}/videos/jobs`);
    assert.deepEqual(JSON.parse(calls[3].init.body), {
      model: 'vivix-w1.2',
      jobs: [
        {
          prompt: 'Image 1 sings Audio 1 in the room of Video 1',
          duration: 8,
          aspect_ratio: '1:1',
          resolution: '1080p',
          output_format: 'mp4',
          ref_images: [{ url: 'https://vivix/i1.png' }],
          ref_audios: [{ url: 'https://vivix/a1.mp3' }],
          ref_videos: [{ url: 'https://vivix/v1.mp4' }],
        },
      ],
      seed: 9,
    });
    assert.equal(calls[4].url, `${VIVIX_API_BASE}/videos/jobs/j1`);
  } finally {
    restore();
  }
});

test('image-to-video sends uploaded first and last frames as strings', async () => {
  const { adapter, calls, restore } = await setup([
    uploaded('https://vivix/first.png'),
    uploaded('https://vivix/last.png'),
    { body: { code: 0, data: { results: [{ job_id: 'j2', status: 'queued' }] } } },
    { body: { code: 0, data: { job_id: 'j2', status: 'succeeded', video_url: 'https://vivix/o.mp4' } } },
  ]);
  try {
    const res = await adapter.execute({
      capability: 'image-to-video',
      model: 'vivix-w1.2-720p',
      prompt: 'turn',
      inputImages: [b64(PNG), b64(PNG)],
      parameters: { duration: 5 },
    });
    assert.equal(res.success, true);
    const job = JSON.parse(calls[2].init.body).jobs[0];
    assert.equal(job.first_frame_image, 'https://vivix/first.png');
    assert.equal(job.last_frame_image, 'https://vivix/last.png');
    assert.equal(job.resolution, '720p');
    assert.equal(job.ref_images, undefined);
  } finally {
    restore();
  }
});

test('length outside 5 to 15 and a wrong file type never reach the job endpoint', async () => {
  const { adapter, calls, restore } = await setup([]);
  try {
    const long = await adapter.execute({
      capability: 'text-to-video',
      model: 'vivix-w1.2-720p',
      prompt: 'x',
      parameters: { duration: 20 },
    });
    assert.equal(long.success, false);
    assert.match(long.error.providerMessage ?? '', /5 to 15/);

    const wrong = await adapter.execute({
      capability: 'reference-to-video',
      model: 'vivix-w1.2-720p',
      prompt: 'x',
      inputAudios: [b64(PNG, 'audio/mpeg')],
      parameters: { duration: 5 },
    });
    assert.equal(wrong.success, false);
    assert.equal(wrong.error.providerStatus, 415);
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test('envelope codes map to HTTP statuses (balance 402, moderation 403, capacity 429)', async () => {
  for (const [code, status] of [
    [10004, 402],
    [30001, 403],
    [30008, 429],
    [10001, 401],
  ]) {
    const { adapter, restore } = await setup([
      { status: 200, body: { code, message: 'nope', data: null } },
    ]);
    try {
      const res = await adapter.execute({
        capability: 'text-to-video',
        model: 'vivix-w1.2-720p',
        prompt: 'x',
        parameters: { duration: 5 },
      });
      assert.equal(res.success, false);
      assert.equal(res.error.providerStatus, status);
      assert.match(res.error.providerMessage, new RegExp(String(code)));
    } finally {
      restore();
    }
  }
});

test('failed job and resume after a restart', async () => {
  const { adapter, restore } = await setup([
    { status: 429, body: { code: 10008, message: 'slow down' } },
    {
      body: {
        code: 0,
        data: { job_id: 'j3', status: 'failed', error: { code: 'generation_failed', message: 'bad frame' } },
      },
    },
  ]);
  try {
    const res = await adapter.resumeTask('j3', 'vivix-w1.2-1440p');
    assert.equal(res.success, false);
    assert.match(res.error.code, /^IRIS_GEN_/);
    assert.match(res.error.providerMessage, /generation_failed/);
  } finally {
    restore();
  }
});
