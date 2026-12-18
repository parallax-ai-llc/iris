/**
 * Recraft image tools that replaced Stability (its v2beta API answers 410
 * endpoint_sunset since 2026-12-17): inpaint, outpaint, replaceBackground and
 * enhance. Checks the request Recraft receives without calling it: fields,
 * endpoint, image limits (<= 4096 px a side, <= 16 MP) and the binary mask
 * (same size, only 0 and 255). Run with `pnpm --filter iris-engine test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { RecraftAdapter } from '../dist/index.js';

async function adapterWithFetch(responseBody) {
  const adapter = new RecraftAdapter();
  await adapter.initialize({ apiKey: 'test-key' });
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const fields = {};
    for (const [key, value] of init.body.entries()) {
      fields[key] =
        typeof value === 'string' ? value : Buffer.from(await value.arrayBuffer());
    }
    calls.push({ url: String(url), fields });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { adapter, calls, restore: () => (globalThis.fetch = original) };
}

const dataUri = (buffer, mime) => ({
  type: 'base64',
  value: `data:${mime};base64,${buffer.toString('base64')}`,
});

const photo = (width, height) =>
  sharp({
    create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } },
  })
    .jpeg()
    .toBuffer();

/** iris/web inpaint brush: a soft yellow circle on a transparent canvas. */
async function softBrushMask(width, height) {
  const r = Math.round(Math.min(width, height) / 4);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><radialGradient id="g"><stop offset="0.7" stop-color="rgb(255,235,120)" stop-opacity="1"/>
    <stop offset="1" stop-color="rgb(255,235,120)" stop-opacity="0"/></radialGradient></defs>
    <circle cx="${width / 2}" cy="${height / 2}" r="${r}" fill="url(#g)"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function distinctGray(buffer) {
  const { channels } = await sharp(buffer).metadata();
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
  return { channels, values: [...new Set(data)].sort((a, b) => a - b), info };
}

const DATA_OK = { data: [{ url: 'https://img.recraft.test/out.png' }] };

test('inpaint fits a 4800x3200 image under 4096 px / 16 MP and sends a binary mask of the same size', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    const image = await photo(4800, 3200);
    const mask = await softBrushMask(4800, 3200);
    const res = await adapter.execute({
      capability: 'inpaint',
      model: 'gemini-3-pro-image',
      prompt: 'x'.repeat(1500),
      inputImage: dataUri(image, 'image/jpeg'),
      maskImage: dataUri(mask, 'image/png'),
      parameters: { aspectRatio: '1:1', numOutputs: 1 },
    });
    assert.equal(res.success, true, JSON.stringify(res.error));
    assert.equal(calls.length, 1);
    const { url, fields } = calls[0];
    assert.equal(url, 'https://external.api.recraft.ai/v1/images/inpaint');
    assert.equal(fields.model, 'recraftv3');
    assert.equal(fields.style, undefined);
    assert.equal(fields.n, '1');
    assert.equal(fields.prompt.length, 1000);

    const img = await sharp(fields.image).metadata();
    assert.ok(img.width <= 4096 && img.height <= 4096);
    assert.ok(img.width * img.height <= 16_000_000);
    assert.equal(Math.round((img.width / img.height) * 100), 150);

    const m = await distinctGray(fields.mask);
    assert.equal(m.info.width, img.width);
    assert.equal(m.info.height, img.height);
    assert.equal(m.channels, 1);
    assert.deepEqual(m.values, [0, 255]);
  } finally {
    restore();
  }
});

test('an opaque black-and-white mask (edit mode, desktop) is read by brightness', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    const image = await photo(800, 600);
    const mask = await sharp({
      create: { width: 400, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 100, height: 100, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
          }).png().toBuffer(),
          left: 150,
          top: 100,
        },
      ])
      .png()
      .toBuffer();
    const res = await adapter.execute({
      capability: 'inpaint',
      model: 'recraft-inpaint',
      prompt: 'a red door',
      inputImage: dataUri(image, 'image/jpeg'),
      maskImage: dataUri(mask, 'image/png'),
      parameters: {},
    });
    assert.equal(res.success, true, JSON.stringify(res.error));
    const m = await distinctGray(calls[0].fields.mask);
    assert.equal(m.info.width, 800);
    assert.equal(m.info.height, 600);
    assert.deepEqual(m.values, [0, 255]);
  } finally {
    restore();
  }
});

test('an empty mask is refused before calling Recraft', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    const image = await photo(512, 512);
    const empty = await sharp({
      create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).png().toBuffer();
    const res = await adapter.execute({
      capability: 'inpaint',
      model: 'recraft-inpaint',
      prompt: 'a red door',
      inputImage: dataUri(image, 'image/jpeg'),
      maskImage: dataUri(empty, 'image/png'),
      parameters: {},
    });
    assert.equal(res.success, false);
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test('outpaint sends expand_* from the sides and percent iris/web picked', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    const res = await adapter.execute({
      capability: 'outpaint',
      model: 'gpt-image-2.5-flare',
      prompt: 'more beach',
      inputImage: dataUri(await photo(1000, 800), 'image/jpeg'),
      parameters: { directions: ['right', 'top'], expandPercent: 50 },
    });
    assert.equal(res.success, true, JSON.stringify(res.error));
    const { url, fields } = calls[0];
    assert.equal(url, 'https://external.api.recraft.ai/v1/images/outpaint');
    assert.equal(fields.model, 'recraftv3');
    assert.deepEqual(
      [fields.expand_left, fields.expand_right, fields.expand_top, fields.expand_bottom],
      ['0', '500', '400', '0']
    );
  } finally {
    restore();
  }
});

test('outpaint shrinks a large image so the result stays within 4096 px', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    await adapter.execute({
      capability: 'outpaint',
      model: 'recraft-outpaint',
      prompt: 'more beach',
      inputImage: dataUri(await photo(4000, 3000), 'image/jpeg'),
      parameters: { directions: ['left', 'right'], expandPercent: 50 },
    });
    const { fields } = calls[0];
    const img = await sharp(fields.image).metadata();
    const total = img.width + Number(fields.expand_left) + Number(fields.expand_right);
    assert.ok(total <= 4096, `result width ${total}`);
    assert.ok(img.width >= 2000);
  } finally {
    restore();
  }
});

test('workflow outpaint (direction all, 256 px) and the legacy default', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    await adapter.execute({
      capability: 'outpaint',
      model: 'recraft-outpaint',
      prompt: '',
      inputImage: dataUri(await photo(600, 600), 'image/jpeg'),
      parameters: { direction: 'all', pixels: 256 },
    });
    const { fields } = calls[0];
    assert.deepEqual(
      [fields.expand_left, fields.expand_right, fields.expand_top, fields.expand_bottom],
      ['256', '256', '256', '256']
    );
    assert.ok(fields.prompt.length > 0);
  } finally {
    restore();
  }
});

test('outpaint with a mask (padded canvas from the desktop app) is inpainted', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    await adapter.execute({
      capability: 'outpaint',
      model: 'recraft-inpaint',
      prompt: 'more beach',
      inputImage: dataUri(await photo(800, 600), 'image/jpeg'),
      maskImage: dataUri(await softBrushMask(800, 600), 'image/png'),
      parameters: {},
    });
    assert.equal(calls[0].url, 'https://external.api.recraft.ai/v1/images/inpaint');
  } finally {
    restore();
  }
});

test('sky replace calls replaceBackground with the background prompt', async () => {
  const { adapter, calls, restore } = await adapterWithFetch(DATA_OK);
  try {
    const res = await adapter.execute({
      capability: 'sky-replace',
      model: 'recraft-replace-background',
      prompt: 'ignored',
      inputImage: dataUri(await photo(1024, 768), 'image/jpeg'),
      parameters: {
        backgroundPrompt: 'sunset sky with pink clouds',
        foregroundPrompt: 'natural lighting, realistic',
      },
    });
    assert.equal(res.success, true, JSON.stringify(res.error));
    const { url, fields } = calls[0];
    assert.equal(url, 'https://external.api.recraft.ai/v1/images/replaceBackground');
    assert.equal(fields.prompt, 'sunset sky with pink clouds');
    assert.equal(fields.model, 'recraftv3');
    assert.ok(Buffer.isBuffer(fields.image));
  } finally {
    restore();
  }
});

test('auto enhance calls enhance with file + subtle and reads the single image', async () => {
  const { adapter, calls, restore } = await adapterWithFetch({
    image: { url: 'https://img.recraft.test/enhanced.webp' },
  });
  try {
    const res = await adapter.execute({
      capability: 'image-enhance',
      model: 'recraft-enhance',
      prompt: 'Enhance clarity',
      inputImage: dataUri(await photo(1200, 900), 'image/jpeg'),
      parameters: {},
    });
    assert.equal(res.success, true, JSON.stringify(res.error));
    const { url, fields } = calls[0];
    assert.equal(url, 'https://external.api.recraft.ai/v1/images/enhance');
    assert.equal(fields.refinement, 'subtle');
    assert.ok(Buffer.isBuffer(fields.file));
    assert.equal(fields.image, undefined);
    assert.equal(res.outputs[0].url, 'https://img.recraft.test/enhanced.webp');
  } finally {
    restore();
  }
});
