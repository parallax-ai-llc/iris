/**
 * Parallax Iris - Unifically Provider Adapter
 *
 * Unifically resells many video models behind one task API, so this adapter
 * is generic: an Iris model id maps to a Unifically model id
 * (`UNIFICALLY_VIDEO_MODELS`) and the input fields follow that model's page.
 * The first model is Sand AI MAGI-2 (text-to-video, start/end frame,
 * reference images/videos/audio, synced audio).
 *
 * API: docs.unifically.com (create task, get task), checked 2026-12-05.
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
import { mediaInputToUrl } from './media-utils.js';
import {
  UNIFICALLY_VIDEO_MODELS,
  VideoModelLimits,
  checkVideoModelRequest,
  toNumberedReferencePrompt,
} from './video-model-limits.js';

export const UNIFICALLY_API_BASE = 'https://api.unifically.com/v1';

/** A 30-second MAGI-2 pass can run well past ten minutes. */
const POLL_MAX_WAIT_MS = 30 * 60 * 1000;

/** USD per output second (Unifically price list, 2026-12-05). */
const USD_PER_SECOND: Readonly<Record<string, number>> = {
  'magi-2': 0.072,
};

export interface UnificallyTask {
  task_id?: string;
  status?: 'pending' | 'processing' | 'completed' | 'failed' | string;
  output?: { video_url?: string } | null;
  error_message?: string | null;
}

interface UnificallyEnvelope {
  code?: number;
  success?: boolean;
  data?: UnificallyTask & {
    message?: string;
    error_code?: string;
    request_id?: string;
  };
  message?: string;
}

export interface UnificallyTaskInput {
  prompt?: string;
  start_frame_url?: string;
  end_frame_url?: string;
  image_urls?: string[];
  video_urls?: string[];
  audio_urls?: string[];
  aspect_ratio?: string;
  duration: number;
  audio?: boolean;
  seed?: number;
}

function magiModelInfo(id: string, limits: VideoModelLimits): ModelInfo {
  return {
    id,
    name: 'MAGI-2',
    provider: 'unifically',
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
      outputCost: USD_PER_SECOND[id] ?? 0,
      currency: 'USD',
    },
    defaultParameters: { duration: 5 },
  };
}

function isPublicUrl(value: string): boolean {
  return value.startsWith('https://') || value.startsWith('http://');
}

export class UnificallyAdapter extends BaseProviderAdapter {
  readonly name: ProviderName = 'unifically';
  protected baseUrl = UNIFICALLY_API_BASE;

  readonly capabilities: AICapability[] = [
    'text-to-video',
    'image-to-video',
    'reference-to-video',
  ];

  readonly models: ModelInfo[] = Object.entries(UNIFICALLY_VIDEO_MODELS).map(
    ([id, limits]) => magiModelInfo(id, limits)
  );

  /** Wait between task polls (tests set it to 0). */
  pollIntervalMs = 5000;

  protected async validateCredentials(): Promise<void> {
    if (!this.credentials?.apiKey) {
      throw new Error('Unifically API key is required');
    }
  }

  protected async pingApi(): Promise<void> {
    // No dedicated ping endpoint.
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const startTime = Date.now();
    try {
      this.ensureInitialized();
      const limits = UNIFICALLY_VIDEO_MODELS[request.model];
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
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  /**
   * Task input for a request, or an English error. The caller (server or
   * workflow) sends media as public URLs; Unifically fetches them itself.
   */
  buildTaskInput(
    request: AIRequest,
    limits: VideoModelLimits
  ): { input: UnificallyTaskInput } | { error: string } {
    const parameters = request.parameters ?? {};
    const toUrls = (media: MediaInput[], fallbackMime: string) =>
      media.map(item => mediaInputToUrl(item, fallbackMime));

    const images = toUrls(
      [
        ...(request.inputImage ? [request.inputImage] : []),
        ...(request.inputImages ?? []),
      ],
      'image/png'
    );
    const isReference = request.capability === 'reference-to-video';
    const videos = isReference
      ? toUrls(
          [
            ...(request.inputVideo ? [request.inputVideo] : []),
            ...(request.inputVideos ?? []),
          ],
          'video/mp4'
        )
      : [];
    const audios = isReference
      ? toUrls(
          [
            ...(request.inputAudio ? [request.inputAudio] : []),
            ...(request.inputAudios ?? []),
          ],
          'audio/mpeg'
        )
      : [];

    const frames = request.capability === 'image-to-video' ? images : [];
    const refImages = isReference ? images : [];
    const all = [...frames, ...refImages, ...videos, ...audios];
    if (all.some(url => !isPublicUrl(url))) {
      return {
        error:
          'Media must be reachable by URL. Upload the file to your library first.',
      };
    }

    const seconds = Number(parameters.duration ?? 5);
    const problem = checkVideoModelRequest(request.model, {
      durationSeconds: seconds,
      promptLength: request.prompt?.length ?? 0,
      hasStartFrame: frames.length > 0,
      hasEndFrame: frames.length > 1,
      referenceImages: refImages.length,
      referenceVideos: videos.length,
      referenceAudios: audios.length,
    });
    if (problem) return { error: problem };

    const input: UnificallyTaskInput = { duration: seconds };
    if (request.prompt) {
      input.prompt = isReference
        ? toNumberedReferencePrompt(request.prompt)
        : request.prompt;
    }
    if (frames[0]) input.start_frame_url = frames[0];
    if (frames[1]) input.end_frame_url = frames[1];
    if (refImages.length) input.image_urls = refImages;
    if (videos.length) input.video_urls = videos;
    if (audios.length) input.audio_urls = audios;

    const ratio = parameters.aspectRatio as string | undefined;
    // With a start frame the output follows the frame; otherwise the
    // requested ratio when the model has it.
    if (!frames.length) {
      input.aspect_ratio =
        ratio && limits.aspectRatios.includes(ratio)
          ? ratio
          : limits.defaultAspectRatio;
    }
    // Synced audio is on by default on MAGI-2; only an explicit false turns it off.
    if (typeof parameters.generateAudio === 'boolean') {
      input.audio = parameters.generateAudio;
    }
    if (
      typeof parameters.seed === 'number' &&
      Number.isInteger(parameters.seed) &&
      parameters.seed >= 0
    ) {
      input.seed = parameters.seed;
    }
    return { input };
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

    const built = this.buildTaskInput(request, limits);
    if ('error' in built) {
      return ResponseBuilder.validationError(
        'request',
        built.error,
        this.name,
        request.model,
        startTime
      );
    }
    const hasMedia = Boolean(
      built.input.start_frame_url ||
        built.input.image_urls ||
        built.input.video_urls ||
        built.input.audio_urls
    );
    if (request.capability !== 'text-to-video' && !hasMedia) {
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

    const response = await abortableFetch(`${UNIFICALLY_API_BASE}/tasks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: limits.apiModel, input: built.input }),
    });
    const created = (await response
      .json()
      .catch(() => ({}))) as UnificallyEnvelope;
    const taskId = created.data?.task_id;
    if (!response.ok || created.success === false || !taskId) {
      return ResponseBuilder.apiError(
        this.name,
        response.ok ? 502 : response.status,
        errorText(created),
        request.model,
        startTime,
        created
      );
    }

    await request.onProviderTask?.({
      provider: this.name,
      taskId,
      model: request.model,
    });
    return this.waitForTask(taskId, request.model, startTime, built.input.duration);
  }

  /**
   * Poll a submitted task to the end. Also used after a server restart to
   * pick up a task that was still running.
   */
  async resumeTask(taskId: string, model: string): Promise<AIResponse> {
    const startTime = Date.now();
    try {
      this.ensureInitialized();
      return await this.waitForTask(taskId, model, startTime);
    } catch (error) {
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        model,
        startTime
      );
    }
  }

  private async waitForTask(
    taskId: string,
    model: string,
    startTime: number,
    requestedSeconds?: number
  ): Promise<AIResponse> {
    const deadline = Date.now() + POLL_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      await abortableSleep(this.pollIntervalMs);
      const response = await abortableFetch(
        `${UNIFICALLY_API_BASE}/tasks/${encodeURIComponent(taskId)}`,
        { headers: { Authorization: `Bearer ${this.credentials!.apiKey}` } }
      );
      const body = (await response
        .json()
        .catch(() => ({}))) as UnificallyEnvelope;

      if (!response.ok) {
        // A transient outage or rate limit must not fail a running task.
        if (response.status >= 500 || response.status === 429) continue;
        // Unifically answers 400 when a failed task is polled.
        return ResponseBuilder.apiError(
          this.name,
          response.status,
          body.data?.error_message || errorText(body),
          model,
          startTime,
          body
        );
      }

      const task = body.data ?? {};
      if (task.status === 'completed') {
        const url = task.output?.video_url;
        if (!url) {
          return ResponseBuilder.emptyResponse(
            'video',
            this.name,
            model,
            startTime,
            body
          );
        }
        const duration = requestedSeconds;
        return ResponseBuilder.success()
          .outputs([OutputBuilder.video({ url, duration })])
          .usage({
            durationSeconds: duration,
            estimatedCost: (USD_PER_SECOND[model] ?? 0) * (duration ?? 0),
          })
          .metadata(this.name, model, startTime, taskId)
          .build();
      }
      if (task.status === 'failed') {
        return ResponseBuilder.apiError(
          this.name,
          422,
          task.error_message || 'Video task failed',
          model,
          startTime,
          // The debug field can carry upstream internals; keep it out.
          { task_id: taskId, status: task.status, error_message: task.error_message }
        );
      }
    }
    throw new Error(`Unifically task ${taskId} timed out`);
  }
}

function errorText(body: UnificallyEnvelope): string {
  const data = body.data;
  const parts = [data?.error_code, data?.message || body.message].filter(
    Boolean
  );
  return parts.length ? parts.join(': ') : 'Unknown error';
}
