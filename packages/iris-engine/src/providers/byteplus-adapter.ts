/**
 * Parallax Iris - BytePlus ModelArk Provider Adapter
 * Supports: Seedance text-to-video, image-to-video (first/last frame) and
 * reference-to-video through ByteDance's own API.
 *
 * API: docs.byteplus.com/en/docs/modelark/create-video-generation-task-api and
 * get-video-generation-task-api (checked 2026-12-03).
 */

import { abortableFetch, abortableSleep } from '../abort-scope.js';
import { BaseProviderAdapter } from './base-adapter.js';
import {
  AICapability,
  AIRequest,
  AIResponse,
  ProviderName,
  ModelInfo,
} from '../types.js';
import {
  ResponseBuilder,
  OutputBuilder,
  InputValidator,
} from './response-builder.js';
import { mediaInputToUrl } from './media-utils.js';
import { BYTEPLUS_SEEDANCE_MODELS } from './byteplus-models.js';

const BYTEPLUS_TASKS_URL =
  'https://ark.ap-southeast.bytepluses.com/api/v3/contents/generations/tasks';

/** A 30-second Seedance 2.5 pass routinely runs past ten minutes. */
const BYTEPLUS_POLL_MAX_WAIT_MS = 30 * 60 * 1000;
const BYTEPLUS_POLL_INTERVAL_MS = 5000;

/** Output frame rate ModelArk uses in its token formula. */
const SEEDANCE_FPS = 24;

interface SeedanceSpec {
  minSeconds: number;
  maxSeconds: number;
  resolutions: readonly string[];
  /** USD per 1M tokens without video input, by resolution. */
  usdPerMillionTokens: Readonly<Record<string, number>>;
  /** ModelArk only accepts `adaptive` for first-frame tasks on this model. */
  adaptiveRatioForFrames: boolean;
}

/** docs.byteplus.com/en/docs/modelark/model-pricing, checked 2026-12-03. */
const SEEDANCE_SPECS: Readonly<Record<string, SeedanceSpec>> = {
  'seedance-2.5': {
    minSeconds: 4,
    maxSeconds: 30,
    resolutions: ['480p', '720p', '1080p'],
    usdPerMillionTokens: { '480p': 10.7, '720p': 10.7, '1080p': 11.7 },
    adaptiveRatioForFrames: true,
  },
  'seedance-2.0': {
    minSeconds: 4,
    maxSeconds: 15,
    resolutions: ['480p', '720p', '1080p'],
    usdPerMillionTokens: { '480p': 7, '720p': 7, '1080p': 7.7 },
    adaptiveRatioForFrames: false,
  },
  'seedance-2.0-fast': {
    minSeconds: 4,
    maxSeconds: 15,
    resolutions: ['480p', '720p'],
    usdPerMillionTokens: { '480p': 5.6, '720p': 5.6 },
    adaptiveRatioForFrames: false,
  },
};

const SEEDANCE_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];

/** 16:9 output pixels per resolution, for the cost estimate. */
const PIXELS_16_9: Readonly<Record<string, number>> = {
  '480p': 864 * 496,
  '720p': 1280 * 720,
  '1080p': 1920 * 1080,
};

type ContentItem =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string }; role: string }
  | { type: 'video_url'; video_url: { url: string }; role: string }
  | { type: 'audio_url'; audio_url: { url: string }; role: string };

interface TaskResponse {
  id?: string;
  status?:
    | 'queued'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'expired';
  content?: { video_url?: string };
  usage?: { completion_tokens?: number; total_tokens?: number };
  duration?: number;
  resolution?: string;
  error?: { code?: string; message?: string } | null;
}

function seedanceModelInfo(
  id: string,
  name: string,
  spec: SeedanceSpec,
  capabilities: AICapability[]
): ModelInfo {
  const perSecond =
    (spec.usdPerMillionTokens['720p'] * PIXELS_16_9['720p'] * SEEDANCE_FPS) /
    1024 /
    1_000_000;
  return {
    id,
    name,
    provider: 'byteplus',
    capabilities,
    inputTypes: ['text', 'image', 'video', 'audio'],
    outputTypes: ['video'],
    constraints: {
      maxVideoDuration: spec.maxSeconds,
      supportedFormats: ['mp4'],
      supportedAspectRatios: SEEDANCE_RATIOS,
    },
    pricing: {
      unit: 'second',
      inputCost: 0,
      outputCost: Number(perSecond.toFixed(4)),
      currency: 'USD',
    },
    defaultParameters: { duration: 5 },
  };
}

export class BytePlusAdapter extends BaseProviderAdapter {
  readonly name: ProviderName = 'byteplus';
  protected baseUrl = BYTEPLUS_TASKS_URL;

  readonly capabilities: AICapability[] = [
    'text-to-video',
    'image-to-video',
    'reference-to-video',
  ];

  readonly models: ModelInfo[] = [
    seedanceModelInfo('seedance-2.5', 'Seedance 2.5', SEEDANCE_SPECS['seedance-2.5'], [
      'text-to-video',
      'image-to-video',
      'reference-to-video',
    ]),
    seedanceModelInfo('seedance-2.0', 'Seedance 2.0', SEEDANCE_SPECS['seedance-2.0'], [
      'text-to-video',
      'image-to-video',
      'reference-to-video',
    ]),
    seedanceModelInfo(
      'seedance-2.0-fast',
      'Seedance 2.0 Fast',
      SEEDANCE_SPECS['seedance-2.0-fast'],
      ['text-to-video', 'image-to-video']
    ),
  ];

  protected async validateCredentials(): Promise<void> {
    if (!this.credentials?.apiKey) {
      throw new Error('BytePlus ModelArk API key is required');
    }
  }

  protected async pingApi(): Promise<void> {
    // ModelArk has no dedicated ping endpoint.
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const startTime = Date.now();
    try {
      this.ensureInitialized();
      const model = request.model || 'seedance-2.5';
      if (!(model in BYTEPLUS_SEEDANCE_MODELS)) {
        return ResponseBuilder.unsupportedCapability(
          request.capability,
          this.name,
          request.model,
          startTime
        );
      }
      switch (request.capability) {
        case 'text-to-video':
        case 'image-to-video':
        case 'reference-to-video':
          return await this.generateVideo(request, model, startTime);
        default:
          return ResponseBuilder.unsupportedCapability(
            request.capability,
            this.name,
            request.model,
            startTime
          );
      }
    } catch (error) {
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  private async generateVideo(
    request: AIRequest,
    model: string,
    startTime: number
  ): Promise<AIResponse> {
    const validationError = InputValidator.requirePrompt(
      request,
      this.name,
      startTime
    );
    if (validationError && request.capability === 'text-to-video') {
      return validationError;
    }

    const content = this.buildContent(request);
    if (
      request.capability !== 'text-to-video' &&
      !content.some(item => item.type !== 'text')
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

    const body = this.buildTaskBody(model, request, content);

    const createResponse = await abortableFetch(BYTEPLUS_TASKS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const created = (await createResponse.json().catch(() => ({}))) as
      | TaskResponse
      | { error?: { code?: string; message?: string } };
    if (!createResponse.ok || !(created as TaskResponse).id) {
      return ResponseBuilder.apiError(
        this.name,
        createResponse.status,
        created.error?.message || created.error?.code || 'Unknown error',
        request.model,
        startTime
      );
    }

    const task = await this.pollTask((created as TaskResponse).id!);
    if (task.status !== 'succeeded') {
      return ResponseBuilder.apiError(
        this.name,
        422,
        task.error?.message ||
          task.error?.code ||
          `Video task ended with status ${task.status ?? 'unknown'}`,
        request.model,
        startTime
      );
    }

    const url = task.content?.video_url;
    if (!url) {
      return ResponseBuilder.emptyResponse(
        'video',
        this.name,
        request.model,
        startTime,
        task
      );
    }

    const duration = Number(task.duration ?? body.duration);
    const resolution = String(task.resolution ?? body.resolution);
    const spec = SEEDANCE_SPECS[model];
    const rate =
      spec.usdPerMillionTokens[resolution] ?? spec.usdPerMillionTokens['720p'];
    const tokens =
      task.usage?.completion_tokens ??
      ((PIXELS_16_9[resolution] ?? PIXELS_16_9['720p']) *
        SEEDANCE_FPS *
        duration) /
        1024;

    return ResponseBuilder.success()
      .outputs([OutputBuilder.video({ url, duration })])
      .usage({
        durationSeconds: duration,
        estimatedCost: (tokens * rate) / 1_000_000,
      })
      .metadata(this.name, request.model, startTime)
      .build();
  }

  /**
   * Text first, then media in request order. image-to-video pins the first
   * image as the first frame and a second one as the last frame;
   * reference-to-video sends every input as a reference so the prompt's
   * [Image1], [Video1], [Audio1] indices keep pointing at the same files.
   */
  buildContent(request: AIRequest): ContentItem[] {
    const content: ContentItem[] = [];
    if (request.prompt) content.push({ type: 'text', text: request.prompt });

    const images = [
      ...(request.inputImage ? [request.inputImage] : []),
      ...(request.inputImages ?? []),
    ];

    if (request.capability === 'image-to-video') {
      if (images[0]) {
        content.push({
          type: 'image_url',
          image_url: { url: mediaInputToUrl(images[0], 'image/png') },
          role: 'first_frame',
        });
      }
      if (images[1]) {
        content.push({
          type: 'image_url',
          image_url: { url: mediaInputToUrl(images[1], 'image/png') },
          role: 'last_frame',
        });
      }
      return content;
    }

    if (request.capability === 'reference-to-video') {
      for (const image of images) {
        content.push({
          type: 'image_url',
          image_url: { url: mediaInputToUrl(image, 'image/png') },
          role: 'reference_image',
        });
      }
      const videos = [
        ...(request.inputVideo ? [request.inputVideo] : []),
        ...(request.inputVideos ?? []),
      ];
      for (const video of videos) {
        content.push({
          type: 'video_url',
          video_url: { url: mediaInputToUrl(video, 'video/mp4') },
          role: 'reference_video',
        });
      }
      const audios = [
        ...(request.inputAudio ? [request.inputAudio] : []),
        ...(request.inputAudios ?? []),
      ];
      for (const audio of audios) {
        content.push({
          type: 'audio_url',
          audio_url: { url: mediaInputToUrl(audio, 'audio/mpeg') },
          role: 'reference_audio',
        });
      }
    }
    return content;
  }

  /**
   * Body fields instead of `--rs`-style text flags: ModelArk validates body
   * fields strictly. Resolution falls back to 720p (the catalog rate);
   * duration is always sent because 2.5 otherwise lets the model pick the
   * length. Audio keeps ModelArk's default (on) unless the caller sets it,
   * the same as the fal path.
   */
  buildTaskBody(
    model: string,
    request: AIRequest,
    content: ContentItem[]
  ): {
    model: string;
    content: ContentItem[];
    resolution: string;
    ratio: string;
    duration: number;
    watermark: boolean;
    generate_audio?: boolean;
    seed?: number;
  } {
    const spec = SEEDANCE_SPECS[model];
    const parameters = request.parameters ?? {};

    const requestedResolution = parameters.resolution as string | undefined;
    const resolution =
      requestedResolution && spec.resolutions.includes(requestedResolution)
        ? requestedResolution
        : '720p';

    const hasFrame = content.some(
      item => item.type === 'image_url' && item.role === 'first_frame'
    );
    const requestedRatio = parameters.aspectRatio as string | undefined;
    let ratio: string;
    if (hasFrame && spec.adaptiveRatioForFrames) {
      ratio = 'adaptive';
    } else if (requestedRatio && SEEDANCE_RATIOS.includes(requestedRatio)) {
      ratio = requestedRatio;
    } else {
      ratio = request.capability === 'text-to-video' ? '16:9' : 'adaptive';
    }

    const seconds = Math.round(Number(parameters.duration) || 5);
    const duration = Math.min(
      spec.maxSeconds,
      Math.max(spec.minSeconds, seconds)
    );

    const body: ReturnType<BytePlusAdapter['buildTaskBody']> = {
      model: BYTEPLUS_SEEDANCE_MODELS[model],
      content,
      resolution,
      ratio,
      duration,
      watermark: false,
    };
    if (typeof parameters.generateAudio === 'boolean') {
      body.generate_audio = parameters.generateAudio;
    }
    if (typeof parameters.seed === 'number') {
      body.seed = parameters.seed;
    }
    return body;
  }

  private async pollTask(taskId: string): Promise<TaskResponse> {
    const deadline = Date.now() + BYTEPLUS_POLL_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await abortableSleep(BYTEPLUS_POLL_INTERVAL_MS);
      const response = await abortableFetch(`${BYTEPLUS_TASKS_URL}/${taskId}`, {
        headers: { Authorization: `Bearer ${this.credentials!.apiKey}` },
      });
      if (!response.ok) {
        // A transient 5xx should not fail a task that is still running.
        if (response.status >= 500) continue;
        const errorBody = (await response.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string };
        };
        throw new Error(
          `BytePlus task query failed: ${response.status} ${
            errorBody.error?.message ?? ''
          }`.trim()
        );
      }
      const task = (await response.json()) as TaskResponse;
      if (task.status !== 'queued' && task.status !== 'running') return task;
    }
    throw new Error(`BytePlus task ${taskId} timed out`);
  }
}
