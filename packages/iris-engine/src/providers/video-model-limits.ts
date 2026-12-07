/**
 * Limits of the video models served by Unifically (MAGI-2) and Vivix (W1.2).
 *
 * One table for the adapters, the server's request check and the screen:
 * length, aspect ratios, how many references of each kind and how long they
 * may be. Both providers reject a request outside these limits, so the server
 * refuses it first (a clear 400 instead of a failed, possibly billed job).
 *
 * Sources (checked 2026-12-05):
 * - docs.unifically.com/models/video/sand-ai/magi-2
 * - docs.vivix.ai/video-generation/w-video-generation
 */

export type VideoResolution = '720p' | '1080p' | '1440p';

export interface VideoModelLimits {
  provider: 'unifically' | 'vivix';
  /** Model id the provider API expects. */
  apiModel: string;
  /** Output resolution sent with every request (Vivix, one catalog entry per resolution). */
  resolution?: VideoResolution;
  minSeconds: number;
  maxSeconds: number;
  aspectRatios: readonly string[];
  defaultAspectRatio: string;
  maxPromptChars?: number;
  maxReferenceImages: number;
  maxReferenceVideos: number;
  maxReferenceAudios: number;
  /** Length of each reference video or audio, seconds. */
  referenceFileSeconds: { min: number; max: number };
  /** Combined length per kind (videos and audios are counted separately), seconds. */
  referenceTotalSeconds: number;
  /** An end frame needs a start frame. */
  endFrameNeedsStart: boolean;
  /** Sound can be turned off at the same price (`parameters.generateAudio`). */
  audioToggle: boolean;
}

const MAGI_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'] as const;
const VIVIX_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'] as const;

/** Catalog model id → Unifically model. */
export const UNIFICALLY_VIDEO_MODELS: Readonly<Record<string, VideoModelLimits>> = {
  'magi-2': {
    provider: 'unifically',
    apiModel: 'sand-ai/magi-2',
    minSeconds: 4,
    maxSeconds: 30,
    aspectRatios: MAGI_RATIOS,
    defaultAspectRatio: '16:9',
    maxPromptChars: 15000,
    maxReferenceImages: 10,
    maxReferenceVideos: 5,
    maxReferenceAudios: 5,
    referenceFileSeconds: { min: 2, max: 30 },
    referenceTotalSeconds: 30,
    endFrameNeedsStart: true,
    audioToggle: true,
  },
};

function vivix(resolution: VideoResolution): VideoModelLimits {
  return {
    provider: 'vivix',
    // The base W1.2 model only: Auto/Fast/Ultrafast are the same quality at a
    // higher price, and a W1.2 credit pack only covers the base model.
    apiModel: 'vivix-w1.2',
    resolution,
    minSeconds: 5,
    maxSeconds: 15,
    aspectRatios: VIVIX_RATIOS,
    defaultAspectRatio: '16:9',
    maxReferenceImages: 8,
    maxReferenceVideos: 4,
    maxReferenceAudios: 4,
    referenceFileSeconds: { min: 0, max: 15 },
    referenceTotalSeconds: 20,
    endFrameNeedsStart: false,
    // W1.2 always generates sound; the API has no switch for it.
    audioToggle: false,
  };
}

/** Catalog model id → Vivix model and output resolution. */
export const VIVIX_VIDEO_MODELS: Readonly<Record<string, VideoModelLimits>> = {
  'vivix-w1.2-720p': vivix('720p'),
  'vivix-w1.2-1080p': vivix('1080p'),
  'vivix-w1.2-1440p': vivix('1440p'),
};

export function getVideoModelLimits(
  modelId: string | undefined
): VideoModelLimits | undefined {
  if (!modelId) return undefined;
  return UNIFICALLY_VIDEO_MODELS[modelId] ?? VIVIX_VIDEO_MODELS[modelId];
}

/** The model takes a sound on/off switch (MAGI-2). */
export function videoModelHasAudioToggle(modelId: string | undefined): boolean {
  return getVideoModelLimits(modelId)?.audioToggle === true;
}

/** Aspect ratios a model takes as-is (undefined for models outside this table). */
export function videoModelAspectRatios(
  modelId: string | undefined
): readonly string[] | undefined {
  return getVideoModelLimits(modelId)?.aspectRatios;
}

export interface VideoRequestShape {
  durationSeconds?: number;
  promptLength?: number;
  hasStartFrame: boolean;
  hasEndFrame: boolean;
  referenceImages: number;
  referenceVideos: number;
  referenceAudios: number;
  /** Known lengths of the reference videos (null = unknown). */
  referenceVideoSeconds?: ReadonlyArray<number | null>;
  /** Known lengths of the reference audios (null = unknown). */
  referenceAudioSeconds?: ReadonlyArray<number | null>;
}

function checkReferenceSeconds(
  label: string,
  seconds: ReadonlyArray<number | null> | undefined,
  limits: VideoModelLimits
): string | null {
  if (!seconds?.length) return null;
  const { min, max } = limits.referenceFileSeconds;
  let total = 0;
  for (const value of seconds) {
    if (value == null || !(value > 0)) continue;
    if (value < min || value > max) {
      return min > 0
        ? `Each reference ${label} must be ${min} to ${max} seconds long.`
        : `Each reference ${label} must be at most ${max} seconds long.`;
    }
    total += value;
  }
  if (total > limits.referenceTotalSeconds) {
    return `Reference ${label}s may add up to ${limits.referenceTotalSeconds} seconds.`;
  }
  return null;
}

/**
 * Why `modelId` cannot run this request, or null when it can (also null for
 * models outside this table). Messages are English, for the API caller.
 */
export function checkVideoModelRequest(
  modelId: string,
  shape: VideoRequestShape
): string | null {
  const limits = getVideoModelLimits(modelId);
  if (!limits) return null;

  if (shape.durationSeconds !== undefined) {
    const seconds = shape.durationSeconds;
    if (
      !Number.isInteger(seconds) ||
      seconds < limits.minSeconds ||
      seconds > limits.maxSeconds
    ) {
      return `Duration must be a whole number from ${limits.minSeconds} to ${limits.maxSeconds} seconds.`;
    }
  }
  if (
    limits.maxPromptChars !== undefined &&
    (shape.promptLength ?? 0) > limits.maxPromptChars
  ) {
    return `Prompt must be at most ${limits.maxPromptChars} characters.`;
  }

  const references =
    shape.referenceImages + shape.referenceVideos + shape.referenceAudios;
  const frames = shape.hasStartFrame || shape.hasEndFrame;
  if (frames && references > 0) {
    return 'Start and end frames cannot be combined with reference images, videos or audio.';
  }
  if (limits.endFrameNeedsStart && shape.hasEndFrame && !shape.hasStartFrame) {
    return 'An end frame needs a start frame.';
  }
  if (shape.referenceImages > limits.maxReferenceImages) {
    return `At most ${limits.maxReferenceImages} reference images are allowed.`;
  }
  if (shape.referenceVideos > limits.maxReferenceVideos) {
    return `At most ${limits.maxReferenceVideos} reference videos are allowed.`;
  }
  if (shape.referenceAudios > limits.maxReferenceAudios) {
    return `At most ${limits.maxReferenceAudios} reference audio files are allowed.`;
  }
  return (
    checkReferenceSeconds('video', shape.referenceVideoSeconds, limits) ??
    checkReferenceSeconds('audio', shape.referenceAudioSeconds, limits)
  );
}

const TOKEN_RE =
  /(?<![A-Za-z0-9_.])@(image|video|audio)(\d{1,2})(?![A-Za-z0-9_])|\[(image|video|audio)\s?(\d{1,2})\]/gi;

/**
 * MAGI-2 and Vivix read references from the prompt as "Image 1", "Video 1",
 * "Audio 1" (array order). Iris prompts write them as `@image1` (generation
 * dock) or `[Image1]` (Seedance style); both become the plain form.
 */
export function toNumberedReferencePrompt(prompt: string): string {
  return prompt.replace(
    TOKEN_RE,
    (_match, atKind?: string, atIndex?: string, bKind?: string, bIndex?: string) => {
      const kind = (atKind ?? bKind ?? '').toLowerCase();
      const index = Number(atIndex ?? bIndex);
      return `${kind.charAt(0).toUpperCase()}${kind.slice(1)} ${index}`;
    }
  );
}
