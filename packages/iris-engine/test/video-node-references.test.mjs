/**
 * Text to Video node with reference ports: runs as reference-to-video with
 * every reference in port order, sends the sound switch only to MAGI-2, and
 * bills the references. fetch is mocked; nothing leaves the machine.
 * Run with `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NodeExecutor } from '../dist/node-executor.js';

function makeHost(charges) {
  return {
    media: {
      async storeOutput() {
        return { success: true, assetId: 'out1', url: '/api/iris/assets/out1/download' };
      },
      async downloadDecrypted() {
        throw new Error('no');
      },
      async getTempPublicUrlForAsset() {
        return { success: false };
      },
      async storePublic() {
        return { success: false };
      },
    },
    assets: {
      async getAssetById() {
        return null;
      },
    },
    workflow: { async listNodes() { return []; } },
    usage: {
      async checkNodeTokens(userId, nodeType, modelId, opts) {
        charges.push({ phase: 'check', modelId, opts });
        return { allowed: true };
      },
      async consumeNodeTokens(userId, nodeType, modelId, opts) {
        charges.push({ phase: 'charge', modelId, opts });
        return 1;
      },
    },
    transcription: {},
    http: { allowPrivateNetwork: true },
  };
}

function mockFetch(responses) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${input}`);
    return new Response(next.bytes ?? JSON.stringify(next.body), { status: next.status ?? 200 });
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}

const node = config => ({
  id: 'n1',
  nodeId: 'n1',
  type: 'GEN_TEXT_TO_VIDEO',
  label: 'Video',
  config,
  inputPorts: [],
  outputPorts: [],
});

const context = { executionId: 'e1', workflowId: 'w1', userId: 'u1' };

test('reference ports go to MAGI-2 as reference-to-video, in port order, with sound off', async () => {
  process.env.UNIFICALLY_API_KEY = 'k';
  const charges = [];
  const executor = new NodeExecutor(makeHost(charges));
  const { calls, restore } = mockFetch([
    { body: { code: 200, success: true, data: { task_id: 't1', status: 'processing' } } },
    {
      body: {
        code: 200,
        success: true,
        data: { task_id: 't1', status: 'completed', output: { video_url: 'https://cdn/v.mp4' } },
      },
    },
    { bytes: new Uint8Array([0, 0, 0, 0x18]) },
  ]);
  try {
    const result = await executor.execute({
      node: node({
        provider: 'unifically',
        model: 'magi-2',
        settings: { duration: '6', generateAudio: false },
      }),
      inputs: {
        prompt: '@image1 meets @image2 to @audio1',
        referenceImage2: 'https://x/i2.png',
        referenceImage1: 'https://x/i1.png',
        referenceAudio1: 'https://x/a1.mp3',
      },
      variables: {},
      context,
    });
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.model, 'sand-ai/magi-2');
    assert.deepEqual(body.input.image_urls, ['https://x/i1.png', 'https://x/i2.png']);
    assert.deepEqual(body.input.audio_urls, ['https://x/a1.mp3']);
    assert.equal(body.input.audio, false);
    assert.equal(body.input.prompt, 'Image 1 meets Image 2 to Audio 1');
    assert.deepEqual(charges[0].opts.references, {
      images: 2,
      videoSeconds: [],
      audioSeconds: [null],
    });
  } finally {
    restore();
    delete process.env.UNIFICALLY_API_KEY;
  }
});

test('no references stays text-to-video; a stale sound switch is not sent to Vivix', async () => {
  process.env.VIVIX_API_KEY = 'k';
  const charges = [];
  const executor = new NodeExecutor(makeHost(charges));
  const { calls, restore } = mockFetch([
    { body: { code: 0, data: { results: [{ job_id: 'j1', status: 'queued' }] } } },
    { body: { code: 0, data: { job_id: 'j1', status: 'succeeded', video_url: 'https://vivix/o.mp4' } } },
    { bytes: new Uint8Array([0, 0, 0, 0x18]) },
  ]);
  try {
    const result = await executor.execute({
      node: node({
        provider: 'vivix',
        model: 'vivix-w1.2-720p',
        settings: { duration: '5', generateAudio: false },
      }),
      inputs: { prompt: 'a river' },
      variables: {},
      context,
    });
    assert.equal(result.status, 'completed', JSON.stringify(result.error));
    const job = JSON.parse(calls[0].init.body).jobs[0];
    assert.equal(job.ref_images, undefined);
    assert.equal('audio' in job || 'generate_audio' in job, false);
    assert.equal(charges[0].opts.references, undefined);
  } finally {
    restore();
    delete process.env.VIVIX_API_KEY;
  }
});
