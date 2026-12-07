/**
 * Luma adapter: a start frame sent as inputImages[0] reaches the request, and
 * an object `detail` in an error body is kept as text instead of
 * "[object Object]". Production cases cmx8utstr0232k2gk36ufeetx and
 * cmx8uupqu0239k2gk66hmxlhn (2026-12-04). Run with
 * `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LumaAdapter } from '../dist/index.js';

async function adapterWithFetch(handler) {
  const adapter = new LumaAdapter();
  await adapter.initialize({ apiKey: 'test-key' });
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    return handler(String(url));
  };
  return { adapter, calls, restore: () => (globalThis.fetch = original) };
}

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

test('image-to-video reads the start frame from inputImages[0]', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(() =>
    json(400, { detail: 'stop here' })
  );
  try {
    const res = await adapter.execute({
      capability: 'image-to-video',
      model: 'ray-2',
      prompt: 'a croissant',
      inputImages: [{ type: 'url', value: 'https://example.test/start.png' }],
      parameters: { aspectRatio: '16:9' },
    });
    assert.equal(res.success, false);
    assert.notEqual(res.error?.code, 'MISSING_INPUT');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.keyframes, {
      frame0: { type: 'image', url: 'https://example.test/start.png' },
    });
  } finally {
    restore();
  }
});

test('an object detail in an error body is kept as text', async () => {
  const { adapter, restore } = await adapterWithFetch(() =>
    json(410, { detail: { message: 'model ray-2 is no longer available' } })
  );
  try {
    const res = await adapter.execute({
      capability: 'text-to-video',
      model: 'ray-2',
      prompt: 'a croissant',
      parameters: {},
    });
    assert.equal(res.success, false);
    // Users get our short text; operators get the provider's own text.
    assert.equal(res.error.code, 'IRIS_GEN_UNSUPPORTED');
    assert.match(res.error.providerMessage, /no longer available/);
    assert.doesNotMatch(res.error.providerMessage, /\[object Object\]/);
  } finally {
    restore();
  }
});
