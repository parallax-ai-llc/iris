/**
 * Recraft image tool inputs (inpaint, outpaint, replaceBackground, enhance).
 *
 * Recraft answers 400 `invalid_request_parameter` when an input breaks its
 * limits, so every image is fitted before it is sent
 * (recraft.ai/docs/api-reference/tools/inpainting.md, checked 2026-12-18):
 * - image: PNG/JPG/WEBP, under 20 MB, at most 16 MP, each side 256 to 4096 px;
 * - mask: grayscale, the same size as the image, every pixel exactly 0 or 255
 *   (white is redrawn, black is kept).
 *
 * Callers send masks in different shapes: iris/web draws a colored brush on a
 * transparent canvas (the alpha channel is the mask), the edit mode and the
 * desktop app send black and white, brush edges are anti-aliased. All of them
 * are turned into one binary mask here.
 */

import sharp from 'sharp';

export const RECRAFT_MAX_SIDE = 4096;
export const RECRAFT_MIN_SIDE = 256;
/** 16 MP. Kept a little under 16 * 2^20 in case Recraft counts in millions. */
export const RECRAFT_MAX_PIXELS = 16_000_000;
/** "under 20 MB", with room for the multipart envelope. */
const RECRAFT_MAX_BYTES = 19 * 1024 * 1024;
/** Prompts are limited to 1,000 characters on every Recraft tool. */
export const RECRAFT_MAX_PROMPT = 1000;

export interface RecraftImage {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

/**
 * Scale (never crop) an image into Recraft's limits. `maxSide` lets outpaint
 * leave room for the area it adds.
 */
export async function fitRecraftImage(
  input: Buffer,
  maxSide: number = RECRAFT_MAX_SIDE
): Promise<RecraftImage> {
  // rotate() applies EXIF orientation: browsers draw masks on the rotated
  // picture, so the image has to be rotated the same way.
  const oriented = await sharp(input, { limitInputPixels: false })
    .rotate()
    .png()
    .toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = oriented.info;

  const side = Math.min(maxSide, RECRAFT_MAX_SIDE);
  let scale = Math.min(1, side / w, side / h, Math.sqrt(RECRAFT_MAX_PIXELS / (w * h)));
  // Small images are enlarged up to the 256 px minimum when that still fits.
  const grow = RECRAFT_MIN_SIDE / Math.min(w, h);
  if (grow > 1 && Math.max(w, h) * grow <= side) scale = grow;

  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const resized =
    width === w && height === h
      ? oriented.data
      : await sharp(oriented.data).resize(width, height, { fit: 'fill' }).png().toBuffer();

  if (resized.length <= RECRAFT_MAX_BYTES) {
    return { buffer: resized, mimeType: 'image/png', width, height };
  }
  const jpeg = await sharp(resized)
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 92 })
    .toBuffer();
  return { buffer: jpeg, mimeType: 'image/jpeg', width, height };
}

/**
 * Turn any mask into a grayscale PNG of `width` x `height` with only 0 and
 * 255. Returns null when nothing is painted (Recraft would reject it and the
 * user would be charged for an unchanged picture).
 */
export async function binaryRecraftMask(
  input: Buffer,
  width: number,
  height: number
): Promise<Buffer | null> {
  const meta = await sharp(input).metadata();
  let useAlpha = false;
  if (meta.hasAlpha) {
    const stats = await sharp(input).stats();
    const alpha = stats.channels[stats.channels.length - 1];
    // A transparent canvas with a brush on it: the alpha channel is the mask.
    // A fully opaque mask carries the mask in its colors instead.
    useAlpha = alpha.min < 255;
  }
  const channel = useAlpha
    ? sharp(input).ensureAlpha().extractChannel(3)
    : sharp(input).flatten({ background: '#000000' }).greyscale();

  const { data, info } = await channel
    .resize(width, height, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  // One gray byte per pixel, exactly 0 or 255.
  const gray = Buffer.alloc(width * height);
  let painted = false;
  for (let i = 0; i < gray.length; i++) {
    const on = data[i * info.channels] >= 128;
    gray[i] = on ? 255 : 0;
    if (on) painted = true;
  }
  if (!painted) return null;
  return sharp(gray, { raw: { width, height, channels: 1 } })
    .toColourspace('b-w')
    .png()
    .toBuffer();
}

/** Pixels to add on each side of an outpaint. */
export interface OutpaintExpand {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

type Side = keyof OutpaintExpand;
const SIDES: Side[] = ['left', 'right', 'top', 'bottom'];

/**
 * Read the outpaint request. iris/web sends `directions` (left/right/top/
 * bottom) with `expandPercent` (share of the image size per side); workflow
 * nodes send one `direction` (all/left/right/up/down) with `pixels`.
 * The result is a fraction of the image (percent mode) or pixels.
 */
export function outpaintPlan(parameters: Record<string, unknown>): {
  sides: Side[];
  percent?: number;
  pixels?: number;
} {
  const directions = Array.isArray(parameters.directions)
    ? (parameters.directions as unknown[]).filter((d): d is Side =>
        SIDES.includes(d as Side)
      )
    : [];
  const percent = Number(parameters.expandPercent);
  if (directions.length > 0 && Number.isFinite(percent) && percent > 0) {
    return { sides: directions, percent: Math.min(percent, 200) };
  }

  const direction = String(parameters.direction ?? 'all');
  const legacy: Record<string, Side[]> = {
    all: SIDES,
    left: ['left'],
    right: ['right'],
    up: ['top'],
    top: ['top'],
    down: ['bottom'],
    bottom: ['bottom'],
  };
  const pixels = Number(parameters.pixels);
  return {
    sides: legacy[direction] ?? SIDES,
    pixels: Number.isFinite(pixels) && pixels > 0 ? Math.round(pixels) : 256,
  };
}

/** Largest image side that still leaves room for a percent expansion. */
export function outpaintMaxSide(plan: ReturnType<typeof outpaintPlan>): number {
  if (plan.percent == null) return RECRAFT_MAX_SIDE;
  const across = (a: Side, b: Side) =>
    1 + ((plan.sides.includes(a) ? 1 : 0) + (plan.sides.includes(b) ? 1 : 0)) * (plan.percent! / 100);
  const factor = Math.max(across('left', 'right'), across('top', 'bottom'));
  return Math.floor(RECRAFT_MAX_SIDE / factor);
}

/** Pixels per side, kept so the result is at most 4096 px on each side. */
export function outpaintExpand(
  plan: ReturnType<typeof outpaintPlan>,
  width: number,
  height: number
): OutpaintExpand {
  const expand: OutpaintExpand = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const side of plan.sides) {
    const base = side === 'left' || side === 'right' ? width : height;
    expand[side] =
      plan.percent != null ? Math.round((base * plan.percent) / 100) : plan.pixels ?? 256;
  }
  const fit = (a: Side, b: Side, size: number) => {
    const room = RECRAFT_MAX_SIDE - size;
    const total = expand[a] + expand[b];
    if (total <= room) return;
    const ratio = Math.max(0, room) / total;
    expand[a] = Math.floor(expand[a] * ratio);
    expand[b] = Math.floor(expand[b] * ratio);
  };
  fit('left', 'right', width);
  fit('top', 'bottom', height);
  return expand;
}

/** Cut a prompt to Recraft's limit without splitting a character. */
export function recraftPrompt(prompt: string | undefined, fallback: string): string {
  const text = (prompt ?? '').trim() || fallback;
  const chars = Array.from(text);
  return chars.length > RECRAFT_MAX_PROMPT
    ? chars.slice(0, RECRAFT_MAX_PROMPT).join('')
    : text;
}
