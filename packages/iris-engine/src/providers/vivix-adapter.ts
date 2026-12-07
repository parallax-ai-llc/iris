/**
 * Parallax Iris - Vivix Provider Adapter
 *
 * Vivix W1.2 through Vivix's own API: text-to-video, first/last frame and
 * reference images, audio and videos. Every input file is uploaded to Vivix
 * first (`/v1/files/*`) and the job uses the returned URL. One Iris model id
 * per output resolution (`VIVIX_VIDEO_MODELS`), because the price is per
 * resolution and the generation screen has no resolution picker.
 *
 * API: docs.vivix.ai (files, video jobs, error codes), checked 2026-12-05.
 */

import { abortableFetch, abortableSleep } from '../abort-scope.js';
import { BaseProviderAdapter } from './base-adapter.js';
import {
  AICapability,
  AIRequest,
  AIResponse,
  MediaInput,
  ModelInfo,
  ProviderName,
} from '../types.js';
import {
  InputValidator,
  OutputBuilder,
  ResponseBuilder,
} from './response-builder.js';
import { mediaInputToBuffer } from './media-utils.js';
import {
  VIVIX_VIDEO_MODELS,
  VideoModelLimits,
  checkVideoModelRequest,
  toNumberedReferencePrompt,
} from './video-model-limits.js';

export const VIVIX_API_BASE = 'https://api.vivix.ai/v1';

/** Long jobs at 1440p can take many minutes. */
const POLL_MAX_WAIT_MS = 30 * 60 * 1000;

/** USD per output second by resolution (Vivix pricing page, 2026-12-05). */
const USD_PER_SECOND: Readonly<Record<string, number>> = {
  '720p': 0.005,
  '1080p': 0.01,
  '1440p': 0.015,
};

type FileKind = 'images' | 'audios' | 'videos';

/** Upload limits per kind (docs.vivix.ai files). */
const FILE_RULES: Readonly<
  Record<FileKind, { maxBytes: number; mimeTypes: readonly string[] }>
> = {
  images: {
    maxBytes: 10 * 1024 * 1024,
    mimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/heic'],
  },
  audios: {
    maxBytes: 10 * 1024 * 1024,
    mimeTypes: [
      'audio/wav',
      'audio/mpeg',
      'audio/mp4',
      'audio/ogg',
      'audio/webm',
    ],
  },
  videos: {
    maxBytes: 20 * 1024 * 1024,
    mimeTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
  },
};

const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

/** Vivix envelope code → HTTP status (docs.vivix.ai error codes). */
const CODE_STATUS: Readonly<Record<number, number>> = {
  10001: 401,
  10003: 403,
  10004: 402,
  10005: 402,
  10008: 429,
  10010: 400,
  10012: 403,
  20004: 400,
  20005: 404,
  20008: 415,
  20019: 400,
  30001: 403,
  30006: 429,
  30008: 429,
  30009: 403,
  50001: 500,
  50003: 503,
};

interface VivixEnvelope<T> {
  code?: number;
  message?: string;
  data?: T;
}

export interface VivixJob {
  job_id?: string;
  status?: 'queued' | 'processing' | 'succeeded' | 'failed' | string;
  video_url?: string;
  duration?: number;
  error?: { code?: string; message?: string } | null;
}

export interface VivixJobSpec {
  prompt: string;
  duration: number;
  aspect_ratio: string;
  resolution: string;
  output_format: 'mp4';
  ref_images?: Array<{ url: string }>;
  ref_audios?: Array<{ url: string }>;
  ref_videos?: Array<{ url: string }>;
  first_frame_image?: string;
  last_frame_image?: string;
}

function startsWith(bytes: Buffer, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, i) => bytes[offset + i] === byte);
}

/**
 * MIME type from the file's first bytes. Vivix rejects an upload whose
 * declared type does not match its bytes (20008), and stored assets often
 * carry a generic type, so the bytes decide.
 */
export function sniffMediaMime(bytes: Buffer): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return 'image/webp';
  }
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8)
  ) {
    return 'audio/wav';
  }
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return 'audio/ogg';
  if (startsWith(bytes, [0x49, 0x44, 0x33])) return 'audio/mpeg';
  if (bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = bytes.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'mif1', 'msf1', 'heim', 'heis'].includes(brand)) {
      return 'image/heic';
    }
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  return undefined;
}

function vivixModelInfo(id: string, limits: VideoModelLimits): ModelInfo {
  const resolution = limits.resolution ?? '720p';
  const label = resolution === '1440p' ? '2K' : resolution;
  return {
    id,
    name: `Vivix W1.2 ${label}`,
    provider: 'vivix',
    capabilities: ['text-to-video', 'image-to-video', 'reference-to-video'],
    inputTypes: ['text', 'image', 'video', 'audio'],
    outputTypes: ['video'],
    constraints: {
      maxVideoDuration: limits.maxSeconds,
      supportedFormats: ['mp4'],
      supportedAspectRatios: [...limits.aspectRatios],
    },
    pricing: {
      unit: 'second',
      inputCost: 0,
      outputCost: USD_PER_SECOND[resolution] ?? 0,
      currency: 'USD',
    },
    defaultParameters: { duration: 5 },
  };
}

export class VivixError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown
  ) {
    super(message);
    this.name = 'VivixError';
  }
}

function envelopeStatus(httpStatus: number, code: number | undefined): number {
  if (code !== undefined && CODE_STATUS[code]) return CODE_STATUS[code];
  if (httpStatus >= 400) return httpStatus;
  return 502;
}

function envelopeText(body: VivixEnvelope<unknown>): string {
  const parts = [
    body.code !== undefined ? String(body.code) : undefined,
    body.message,
  ].filter(Boolean);
  return parts.length ? parts.join(': ') : 'Unknown error';
}

export class VivixAdapter extends BaseProviderAdapter {
  readonly name: ProviderName = 'vivix';
  protected baseUrl = VIVIX_API_BASE;

  readonly capabilities: AICapability[] = [
    'text-to-video',
    'image-to-video',
    'reference-to-video',
  ];

  readonly models: ModelInfo[] = Object.entries(VIVIX_VIDEO_MODELS).map(
    ([id, limits]) => vivixModelInfo(id, limits)
  );

  /** Wait between job polls. Vivix allows 60 requests a minute per key. */
  pollIntervalMs = 10_000;

  protected async validateCredentials(): Promise<void> {
    if (!this.credentials?.apiKey) {
      throw new Error('Vivix API key is required');
    }
  }

  protected async pingApi(): Promise<void> {
    // No dedicated ping endpoint.
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const startTime = Date.now();
    try {
      this.ensureInitialized();
      const limits = VIVIX_VIDEO_MODELS[request.model];
      if (!limits || !this.capabilities.includes(request.capability)) {
        return ResponseBuilder.unsupportedCapability(
          request.capability,
          this.name,
          request.model,
          startTime
        );
      }
      return await this.generateVideo(request, limits, startTime);
    } catch (error) {
      if (error instanceof VivixError) {
        return ResponseBuilder.apiError(
          this.name,
          error.status,
          error.message,
          request.model,
          startTime,
          error.body
        );
      }
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  /** Upload one file and return the URL Vivix gives back for it. */
  async uploadFile(kind: FileKind, media: MediaInput): Promise<string> {
    const fallbackMime =
      kind === 'images' ? 'image/png' : kind === 'audios' ? 'audio/mpeg' : 'video/mp4';
    const { buffer, mimeType } = await mediaInputToBuffer(media, fallbackMime);
    const rules = FILE_RULES[kind];
    const declared = mimeType.split(';')[0].trim().toLowerCase();
    let sniffed = sniffMediaMime(buffer);
    // MP4 and WebM containers hold audio too; the upload kind decides.
    if (kind === 'audios' && sniffed === 'video/mp4') sniffed = 'audio/mp4';
    if (kind === 'audios' && sniffed === 'video/webm') sniffed = 'audio/webm';
    const mime = sniffed ?? declared;
    if (!rules.mimeTypes.includes(mime)) {
      throw new VivixError(
        `Unsupported ${kind.slice(0, -1)} type ${mime || 'unknown'}`,
        415
      );
    }
    if (buffer.length > rules.maxBytes) {
      throw new VivixError(
        `${kind.slice(0, -1)} file is larger than ${rules.maxBytes / 1024 / 1024} MB`,
        413
      );
    }

    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(buffer)], { type: mime }),
      `upload.${EXTENSIONS[mime] ?? 'bin'}`
    );
    const response = await abortableFetch(`${VIVIX_API_BASE}/files/${kind}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.credentials!.apiKey}` },
      body: form,
    });
    const body = (await response.json().catch(() => ({}))) as VivixEnvelope<{
      url?: string;
    }>;
    if (!response.ok || body.code !== 0 || !body.data?.url) {
      throw new VivixError(
        `File upload failed: ${envelopeText(body)}`,
        envelopeStatus(response.status, body.code),
        body
      );
    }
    return body.data.url;
  }

  /** Job body for a request whose files are already uploaded. */
  buildJob(
    request: AIRequest,
    limits: VideoModelLimits,
    uploaded: {
      frames: string[];
      images: string[];
      audios: string[];
      videos: string[];
    }
  ): VivixJobSpec {
    const parameters = request.parameters ?? {};
    const ratio = parameters.aspectRatio as string | undefined;
    const isReference = request.capability === 'reference-to-video';
    const job: VivixJobSpec = {
      prompt: isReference
        ? toNumberedReferencePrompt(request.prompt ?? '')
        : request.prompt ?? '',
      duration: Number(parameters.duration ?? 5),
      aspect_ratio:
        ratio && limits.aspectRatios.includes(ratio)
          ? ratio
          : limits.defaultAspectRatio,
      resolution: limits.resolution ?? '720p',
      output_format: 'mp4',
    };
    if (uploaded.frames[0]) job.first_frame_image = uploaded.frames[0];
    if (uploaded.frames[1]) job.last_frame_image = uploaded.frames[1];
    if (uploaded.images.length) job.ref_images = uploaded.images.map(url => ({ url }));
    if (uploaded.audios.length) job.ref_audios = uploaded.audios.map(url => ({ url }));
    if (uploaded.videos.length) job.ref_videos = uploaded.videos.map(url => ({ url }));
    return job;
  }

  private async generateVideo(
    request: AIRequest,
    limits: VideoModelLimits,
    startTime: number
  ): Promise<AIResponse> {
    if (request.capability === 'text-to-video') {
      const missing = InputValidator.requirePrompt(request, this.name, startTime);
      if (missing) return missing;
    }

    const images = [
      ...(request.inputImage ? [request.inputImage] : []),
      ...(request.inputImages ?? []),
    ];
    const isReference = request.capability === 'reference-to-video';
    const frames = request.capability === 'image-to-video' ? images.slice(0, 2) : [];
    const refImages = isReference ? images : [];
    const refVideos = isReference
      ? [
          ...(request.inputVideo ? [request.inputVideo] : []),
          ...(request.inputVideos ?? []),
        ]
      : [];
    const refAudios = isReference
      ? [
          ...(request.inputAudio ? [request.inputAudio] : []),
          ...(request.inputAudios ?? []),
        ]
      : [];

    const seconds = Number(request.parameters?.duration ?? 5);
    const problem = checkVideoModelRequest(request.model, {
      durationSeconds: seconds,
      promptLength: request.prompt?.length ?? 0,
      hasStartFrame: frames.length > 0,
      hasEndFrame: frames.length > 1,
      referenceImages: refImages.length,
      referenceVideos: refVideos.length,
      referenceAudios: refAudios.length,
    });
    if (problem) {
      return ResponseBuilder.validationError(
        'request',
        problem,
        this.name,
        request.model,
        startTime
      );
    }
    if (
      request.capability !== 'text-to-video' &&
      frames.length + refImages.length + refVideos.length + refAudios.length === 0
    ) {
      return ResponseBuilder.missingInput(
        request.capability === 'image-to-video'
          ? 'Start Frame Image'
          : 'Image, video, or audio reference',
        request.capability,
        this.name,
        request.model,
        startTime
      );
    }

    // Upload in order so the prompt's "Image 1", "Audio 1" keep their files.
    const uploaded = { frames: [] as string[], images: [] as string[], audios: [] as string[], videos: [] as string[] };
    for (const frame of frames) uploaded.frames.push(await this.uploadFile('images', frame));
    for (const image of refImages) uploaded.images.push(await this.uploadFile('images', image));
    for (const audio of refAudios) uploaded.audios.push(await this.uploadFile('audios', audio));
    for (const video of refVideos) uploaded.videos.push(await this.uploadFile('videos', video));

    const job = this.buildJob(request, limits, uploaded);
    const body: Record<string, unknown> = {
      model: limits.apiModel,
      jobs: [job],
    };
    const seed = request.parameters?.seed;
    if (
      typeof seed === 'number' &&
      Number.isInteger(seed) &&
      seed >= 0 &&
      seed <= 2_147_483_647
    ) {
      body.seed = seed;
    }

    const response = await abortableFetch(`${VIVIX_API_BASE}/videos/jobs`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const created = (await response.json().catch(() => ({}))) as VivixEnvelope<
      VivixJob & { results?: VivixJob[] }
    >;
    const jobId = created.data?.results?.[0]?.job_id ?? created.data?.job_id;
    if (!response.ok || created.code !== 0 || !jobId) {
      return ResponseBuilder.apiError(
        this.name,
        envelopeStatus(response.status, created.code),
        envelopeText(created),
        request.model,
        startTime,
        created
      );
    }

    await request.onProviderTask?.({
      provider: this.name,
      taskId: jobId,
      model: request.model,
    });
    return this.waitForJob(jobId, request.model, startTime, job.duration);
  }

  /**
   * Poll a submitted job to the end. Also used after a server restart to
   * pick up a job that was still running.
   */
  async resumeTask(jobId: string, model: string): Promise<AIResponse> {
    const startTime = Date.now();
    try {
      this.ensureInitialized();
      return await this.waitForJob(jobId, model, startTime);
    } catch (error) {
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        model,
        startTime
      );
    }
  }

  private async waitForJob(
    jobId: string,
    model: string,
    startTime: number,
    requestedSeconds?: number
  ): Promise<AIResponse> {
    const deadline = Date.now() + POLL_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await abortableSleep(this.pollIntervalMs);
      const response = await abortableFetch(
        `${VIVIX_API_BASE}/videos/jobs/${encodeURIComponent(jobId)}`,
        { headers: { Authorization: `Bearer ${this.credentials!.apiKey}` } }
      );
      const body = (await response.json().catch(() => ({}))) as VivixEnvelope<VivixJob>;
      const status = envelopeStatus(response.status, body.code);
      if (!response.ok || body.code !== 0) {
        // Outages and rate limits must not fail a running job.
        if (status >= 500 || status === 429) continue;
        return ResponseBuilder.apiError(
          this.name,
          status,
          envelopeText(body),
          model,
          startTime,
          body
        );
      }

      const job = body.data ?? {};
      if (job.status === 'succeeded') {
        if (!job.video_url) {
          return ResponseBuilder.emptyResponse('video', this.name, model, startTime, body);
        }
        const duration = Number(job.duration ?? requestedSeconds ?? 0) || undefined;
        const limits = VIVIX_VIDEO_MODELS[model];
        const rate = USD_PER_SECOND[limits?.resolution ?? '720p'] ?? 0;
        return ResponseBuilder.success()
          .outputs([OutputBuilder.video({ url: job.video_url, duration })])
          .usage({
            durationSeconds: duration,
            estimatedCost: rate * (duration ?? 0),
          })
          .metadata(this.name, model, startTime, jobId)
          .build();
      }
      if (job.status === 'failed') {
        const reason = job.error?.code === 'generation_timeout' ? 504 : 422;
        return ResponseBuilder.apiError(
          this.name,
          reason,
          [job.error?.code, job.error?.message].filter(Boolean).join(': ') ||
            'Video job failed',
          model,
          startTime,
          body
        );
      }
    }
    throw new Error(`Vivix job ${jobId} timed out`);
  }
}
