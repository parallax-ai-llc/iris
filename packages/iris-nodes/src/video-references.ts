/**
 * Reference inputs of video generation (reference-to-video): the Text to
 * Video node's numbered reference ports, which inputs show on the canvas, and
 * the provider fees some models charge per reference (Vivix W1.2).
 *
 * The fee formula is the single one the Parallax server, the web generation
 * dock and workflow billing use, so what the screen shows is what is charged.
 */
import type { PortDefinition } from './types.js';

export type VideoReferenceKind = 'image' | 'video' | 'audio';

/**
 * Reference ports per kind on the Text to Video node. MAGI-2 takes the most
 * of the reference models a node can run (10 images, 5 videos, 5 audio);
 * a model's own limit is checked when it runs.
 */
export const VIDEO_REFERENCE_PORT_COUNTS: Readonly<Record<VideoReferenceKind, number>> = {
  image: 10,
  video: 5,
  audio: 5,
};

const PORT_PREFIX: Readonly<Record<VideoReferenceKind, string>> = {
  image: 'referenceImage',
  video: 'referenceVideo',
  audio: 'referenceAudio',
};

/** `referenceImage1`, `referenceVideo2`, ... (n starts at 1). */
export function videoReferencePortName(kind: VideoReferenceKind, n: number): string {
  return `${PORT_PREFIX[kind]}${n}`;
}

/**
 * Reference values on a node's inputs per kind, in port order (the order the
 * prompt numbers them). Empty ports are skipped; an array on a port counts as
 * several references in its order.
 */
export function collectVideoReferenceInputs(
  inputs: Record<string, unknown>
): Record<VideoReferenceKind, unknown[]> {
  const result: Record<VideoReferenceKind, unknown[]> = { image: [], video: [], audio: [] };
  for (const kind of ['image', 'video', 'audio'] as const) {
    for (let n = 1; n <= VIDEO_REFERENCE_PORT_COUNTS[kind]; n++) {
      const value = inputs[videoReferencePortName(kind, n)];
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        if (item !== undefined && item !== null && item !== '') result[kind].push(item);
      }
    }
  }
  return result;
}

/**
 * Inputs to show for a node: every port, except a `revealAfter` port whose
 * predecessor and itself are both unused.
 */
export function visibleInputPorts(
  inputs: readonly PortDefinition[],
  isUsed: (portName: string) => boolean
): PortDefinition[] {
  return inputs.filter(port => !port.revealAfter || isUsed(port.name) || isUsed(port.revealAfter));
}

/** Provider fees for reference inputs (catalog `referencePricing`), USD. */
export interface ReferencePricing {
  /** Fee for a request with 1 to `imagesPerRequest` reference images. */
  imageRequestUsd: number;
  imagesPerRequest: number;
  /** Fee per reference image past `imagesPerRequest`. */
  extraImageUsd: number;
  /** Fee per started `audioBlockSeconds` of combined reference audio. */
  audioBlockUsd: number;
  audioBlockSeconds: number;
  /** Fee per second (rounded up) of combined reference video. */
  videoSecondUsd: number;
  /** Length assumed for a reference file whose length is not known. */
  unknownFileSeconds: number;
  /** The provider never bills more than this many seconds per kind. */
  maxTotalSeconds: number;
}

/** Reference inputs of one request (lengths in seconds, null = unknown). */
export interface ReferenceUsage {
  images: number;
  audioSeconds: ReadonlyArray<number | null>;
  videoSeconds: ReadonlyArray<number | null>;
}

function combinedSeconds(
  seconds: ReadonlyArray<number | null>,
  pricing: ReferencePricing
): number {
  const total = seconds.reduce<number>(
    (sum, value) =>
      sum + (typeof value === 'number' && value > 0 ? value : pricing.unknownFileSeconds),
    0
  );
  return Math.min(total, pricing.maxTotalSeconds);
}

/**
 * Provider fees for reference inputs in USD (before markup):
 * - images: one request fee for 1 to `imagesPerRequest`, then a fee per extra image
 * - audio: per started `audioBlockSeconds` of combined audio
 * - video: per second (rounded up) of combined video
 */
export function referenceSurchargeUsd(
  pricing: ReferencePricing | undefined,
  references: ReferenceUsage | undefined
): number {
  if (!pricing || !references) return 0;
  let usd = 0;
  if (references.images > 0) {
    usd +=
      pricing.imageRequestUsd +
      Math.max(0, references.images - pricing.imagesPerRequest) * pricing.extraImageUsd;
  }
  if (references.audioSeconds.length > 0) {
    const seconds = combinedSeconds(references.audioSeconds, pricing);
    usd += Math.ceil(seconds / pricing.audioBlockSeconds) * pricing.audioBlockUsd;
  }
  if (references.videoSeconds.length > 0) {
    const seconds = combinedSeconds(references.videoSeconds, pricing);
    usd += Math.ceil(seconds) * pricing.videoSecondUsd;
  }
  return usd;
}
