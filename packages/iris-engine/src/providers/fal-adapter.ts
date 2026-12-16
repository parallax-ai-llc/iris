/**
 * Parallax Iris - Fal.ai Provider Adapter
 * Supports: text-to-image, text-to-video (various models via Fal)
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
  CostCalculator,
} from './response-builder.js';
import { mediaInputToUrl } from './media-utils.js';
import {
  FAL_ORBIT_LORA_MODEL_ID,
  FAL_ORBIT_LORA_ENDPOINT,
  FAL_ORBIT_LORA_COST_PER_SECOND,
  FAL_ORBIT_LORA_MIN_DURATION,
  FAL_ORBIT_LORA_MAX_DURATION,
  buildOrbitLoraInput,
  resolveOrbitLoraDuration,
} from './fal-orbit-lora.js';

/**
 * Queue poll ceiling for video generation. Seedance 2.5 can be asked for a
 * single 30-second pass, which routinely outruns a 10-minute budget.
 */
const FAL_VIDEO_POLL_MAX_WAIT_MS = 30 * 60 * 1000;

/** fal caps Seedance 2.5 reference-to-video at 50 mixed references per request. */
const FAL_MAX_VIDEO_REFERENCES = 50;

/** Catalog/model id for Wan 3.0 (fal alibaba/wan-3.0/*). */
const WAN_3_MODEL_ID = 'wan-3.0';

/**
 * Wan catalog model strings whose fal apps are gone. fal deleted the
 * `wan-i2v`, `wan-i2v-turbo` and `wan-t2v` apps (404 "Application not found",
 * checked 2026-12-16), but the strings stay as the catalog/picker keys, so
 * saved selections keep working. Each one is sent to the live Wan endpoint
 * that replaced it.
 */
const WAN_LEGACY_ENDPOINTS: Record<
  string,
  { textToVideo: string; imageToVideo: string; kind: 'a14b' | 'turbo' | 'v26' }
> = {
  // Wan 2.2 A14B turbo: flat $0.10 per 720p video, fixed length (no duration).
  'fal-ai/wan-i2v-turbo/v2.1': {
    textToVideo: 'fal-ai/wan/v2.2-a14b/text-to-video/turbo',
    imageToVideo: 'fal-ai/wan/v2.2-a14b/image-to-video/turbo',
    kind: 'turbo',
  },
  // Wan 2.2 A14B: $0.08 per video second at 720p, length set by num_frames
  // at 16 fps.
  'fal-ai/wan-i2v/v2.1': {
    textToVideo: 'fal-ai/wan/v2.2-a14b/text-to-video',
    imageToVideo: 'fal-ai/wan/v2.2-a14b/image-to-video',
    kind: 'a14b',
  },
  // Wan 2.6: $0.10/s at 720p, $0.15/s at 1080p (fal default), duration "5" |
  // "10" | "15".
  'fal-ai/wan-t2v/v2.6': {
    textToVideo: 'wan/v2.6/text-to-video',
    imageToVideo: 'wan/v2.6/image-to-video',
    kind: 'v26',
  },
  'fal-ai/wan-i2v/v2.6': {
    textToVideo: 'wan/v2.6/text-to-video',
    imageToVideo: 'wan/v2.6/image-to-video',
    kind: 'v26',
  },
};
/** Wan 2.2 A14B frame rate; fal bills video seconds at this rate. */
const WAN_22_FPS = 16;
/** Wan 2.2 A14B num_frames bounds (inclusive). */
const WAN_22_MIN_FRAMES = 17;
const WAN_22_MAX_FRAMES = 161;
const WAN_26_DURATIONS = [5, 10, 15];
const WAN_26_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'];
const WAN_22_ASPECT_RATIOS = ['16:9', '9:16', '1:1'];

/** Catalog/model id for Kling 3.0 (fal fal-ai/kling-video/v3/standard/*). */
const KLING_3_MODEL_ID = 'kling-3.0';
/** Kling 3.0 durations fal accepts (string enum "3".."15"). */
const KLING_3_MIN_SECONDS = 3;
const KLING_3_MAX_SECONDS = 15;
/** Aspect ratios fal's Kling 3.0 text-to-video accepts. */
const KLING_3_ASPECT_RATIOS = ['16:9', '9:16', '1:1'];

/** Catalog/model id for Kling 4.0 (fal kling/v4/*). */
const KLING_4_MODEL_ID = 'kling-4.0';
/** Kling 4.0 takes an integer duration from 3 to 30 seconds. */
const KLING_4_MIN_SECONDS = 3;
const KLING_4_MAX_SECONDS = 30;
/** Aspect ratios sent to Kling 4.0 text-to-video (fal default 16:9). */
const KLING_4_ASPECT_RATIOS = ['16:9', '9:16', '1:1'];

/**
 * fal FLUX endpoints take `image_size` as a preset name (square_hd,
 * landscape_16_9, …), not a ratio. Nodes store ratios like '16:9', which fal
 * rejects, so ratios are mapped to the closest preset. A preset name passes
 * through unchanged.
 */
const FAL_IMAGE_SIZE_PRESETS: Record<string, string> = {
  '1:1': 'square_hd',
  '16:9': 'landscape_16_9',
  '9:16': 'portrait_16_9',
  '4:3': 'landscape_4_3',
  '3:4': 'portrait_4_3',
};

function toFalImageSize(aspectRatio: unknown): string {
  if (typeof aspectRatio !== 'string' || !aspectRatio) return 'square_hd';
  if (!aspectRatio.includes(':')) return aspectRatio;
  return FAL_IMAGE_SIZE_PRESETS[aspectRatio] ?? 'square_hd';
}

export class FalAdapter extends BaseProviderAdapter {
  readonly name: ProviderName = 'fal';
  protected baseUrl = 'https://fal.run';

  readonly capabilities: AICapability[] = [
    'text-to-image',
    'image-to-image',
    'text-to-video',
    'image-to-video',
    'reference-to-video',
    'relight',
  ];

  readonly models: ModelInfo[] = [
    {
      id: 'fal-ai/flux/schnell',
      name: 'FLUX Schnell',
      provider: 'fal',
      capabilities: ['text-to-image', 'image-to-image'],
      inputTypes: ['text', 'image'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 1024,
        supportedFormats: ['png', 'jpeg'],
        supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.003,
        currency: 'USD',
      },
      defaultParameters: {
        numOutputs: 1,
      },
    },
    {
      id: 'fal-ai/flux-pro',
      name: 'FLUX Pro',
      provider: 'fal',
      capabilities: ['text-to-image', 'image-to-image'],
      inputTypes: ['text', 'image'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 1024,
        supportedFormats: ['png', 'jpeg'],
        supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.05,
        currency: 'USD',
      },
      defaultParameters: {
        numOutputs: 1,
      },
    },
    // Minimax/Hailuo video models via fal.ai
    {
      id: 'fal-ai/minimax/hailuo-02',
      name: 'Hailuo 02',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 10,
        supportedDurations: [6, 10],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.045, // $0.045 per second at 768p
        currency: 'USD',
      },
      defaultParameters: {
        duration: 6,
      },
    },
    {
      id: 'fal-ai/minimax/hailuo-02/1080p',
      name: 'Hailuo 02 (1080p)',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 6,
        supportedDurations: [6], // 1080p only supports 6s
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.06,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 6,
      },
    },
    // Pika video models via fal.ai
    {
      id: 'fal-ai/pika/v2.2',
      name: 'Pika 2.2',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 5,
        supportedDurations: [3, 5],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.05,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 3,
      },
    },
    {
      id: 'pika-2.0',
      name: 'Pika 2.0',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 5,
        supportedDurations: [3, 5],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.04,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 3,
      },
    },
    // Kling 3.0 Standard via fal.ai: $0.084/s without audio, $0.126/s with
    // audio (fal.ai/models/fal-ai/kling-video/v3/standard/text-to-video,
    // checked 2026-12-03). fal defaults generate_audio to true, so
    // buildVideoInput always sends false to stay on the no-audio rate.
    {
      id: KLING_3_MODEL_ID,
      name: 'Kling 3.0',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: KLING_3_MAX_SECONDS,
        supportedDurations: [5, 10, 15],
        supportedFormats: ['mp4'],
        supportedAspectRatios: KLING_3_ASPECT_RATIOS,
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.084,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 5,
      },
    },
    // Kling 4.0 via fal.ai: $0.157/s at 720p, $0.235/s at 1080p, $0.549/s at
    // 4K; HDR adds more (fal.ai/models/kling/v4/image-to-video, checked
    // 2026-12-09). buildVideoInput pins 1080p SDR, so $0.235/s covers it.
    {
      id: KLING_4_MODEL_ID,
      name: 'Kling 4.0',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: KLING_4_MAX_SECONDS,
        supportedDurations: [5, 10, 15, 30],
        supportedFormats: ['mp4'],
        supportedAspectRatios: KLING_4_ASPECT_RATIOS,
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.235,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 5,
      },
    },
    // Wan 3.0 (Alibaba) via fal.ai: $0.05/s 480p, $0.10/s 720p, $0.20/s
    // 1080p, audio included, up to 30 s (fal.ai/wan-3, checked 2026-10-18).
    // buildVideoInput caps it at 720p.
    {
      id: WAN_3_MODEL_ID,
      name: 'Wan 3.0',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 30,
        supportedDurations: [5, 10],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.1,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 5,
      },
    },
    // Seedance (ByteDance) video models via fal.ai
    {
      id: 'seedance-2.5',
      name: 'Seedance 2.5',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video', 'reference-to-video'],
      inputTypes: ['text', 'image', 'video', 'audio'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 30,
        supportedDurations: [4, 5, 6, 8, 10, 15, 20, 25, 30],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        // ~$0.473/s at the default 16:9 720p output (fal bills per token).
        outputCost: 0.473,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 5,
      },
    },
    {
      id: 'seedance-2.0',
      name: 'Seedance 2.0',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 15,
        supportedDurations: [4, 5, 6, 8, 10, 15],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.3,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 5,
      },
    },
    {
      id: 'seedance-2.0-fast',
      name: 'Seedance 2.0 Fast',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 15,
        supportedDurations: [4, 5, 6, 8, 10, 15],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.24,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 5,
      },
    },
    {
      id: 'hailuo-video',
      name: 'Hailuo Video',
      provider: 'fal',
      capabilities: ['text-to-video', 'image-to-video'],
      inputTypes: ['text', 'image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: 6,
        supportedDurations: [6],
        supportedFormats: ['mp4'],
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: 0.045,
        currency: 'USD',
      },
      defaultParameters: {
        duration: 6,
      },
    },
    {
      // MiniMax H3 + 360 Orbit community LoRA (see fal-orbit-lora.ts).
      // Image-to-video only: the photo is pinned as both first and last frame.
      id: FAL_ORBIT_LORA_MODEL_ID,
      name: 'MiniMax H3 360° Orbit',
      provider: 'fal',
      capabilities: ['image-to-video'],
      inputTypes: ['image'],
      outputTypes: ['video'],
      constraints: {
        maxVideoDuration: FAL_ORBIT_LORA_MAX_DURATION,
        supportedDurations: [FAL_ORBIT_LORA_MIN_DURATION],
        supportedFormats: ['mp4'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0,
        outputCost: FAL_ORBIT_LORA_COST_PER_SECOND,
        currency: 'USD',
      },
      defaultParameters: {
        duration: FAL_ORBIT_LORA_MIN_DURATION,
      },
    },
  ];

  protected async validateCredentials(): Promise<void> {
    if (!this.credentials?.apiKey) {
      throw new Error('Fal.ai API key is required');
    }
  }

  protected async pingApi(): Promise<void> {
    // Fal.ai doesn't have a dedicated ping endpoint
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const startTime = Date.now();

    try {
      this.ensureInitialized();

      switch (request.capability) {
        case 'text-to-image':
          return this.textToImage(request, startTime);
        case 'image-to-image':
          return this.imageToImage(request, startTime);
        case 'text-to-video':
          return this.textToVideo(request, startTime);
        case 'image-to-video':
          return this.imageToVideo(request, startTime);
        case 'reference-to-video':
          return this.referenceToVideo(request, startTime);
        case 'relight':
          return this.handleRelight(request, startTime);
        default:
          return ResponseBuilder.unsupportedCapability(
            request.capability,
            this.name,
            request.model,
            startTime
          );
      }
    } catch (error) {
      return this.createErrorResponse(error as Error, request, startTime);
    }
  }

  private async textToImage(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, parameters = {} } = request;
    const model = request.model || 'fal-ai/flux/schnell';

    try {
      const response = await abortableFetch(`${this.baseUrl}/${model}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.credentials!.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt,
          image_size: toFalImageSize(parameters.aspectRatio),
          num_images: parameters.numOutputs || 1,
          enable_safety_checker: true,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return ResponseBuilder.apiError(
          this.name,
          response.status,
          (errorData as { detail?: string }).detail || 'Unknown error',
          request.model,
          startTime
        );
      }

      const data = (await response.json()) as {
        images: Array<{ url: string; width: number; height: number }>;
        has_nsfw_concepts?: boolean[];
      };

      // With the safety checker on, fal returns a black placeholder for each
      // flagged image and marks it in has_nsfw_concepts. Drop those; if none
      // is left the raw body classifies as a content-policy block.
      const outputs = (data.images || [])
        .filter((_img, index) => data.has_nsfw_concepts?.[index] !== true)
        .map(img =>
          OutputBuilder.image({
            url: img.url,
            width: img.width,
            height: img.height,
          })
        );

      if (outputs.length === 0) {
        return ResponseBuilder.emptyResponse(
          'image',
          this.name,
          request.model,
          startTime,
          data
        );
      }

      const modelInfo = this.getModelInfo(model);
      const cost = CostCalculator.forImages(
        modelInfo?.pricing?.outputCost ?? 0.003,
        outputs.length
      );

      return ResponseBuilder.success()
        .outputs(outputs)
        .usage({ units: outputs.length, estimatedCost: cost })
        .metadata(this.name, request.model, startTime)
        .build();
    } catch (error) {
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  private async imageToImage(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, inputImage, parameters = {} } = request;
    const model = request.model || 'fal-ai/flux/schnell';

    // Validate input
    const validationError = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    try {
      // Prepare image URL for Fal.ai
      const imageUrl = mediaInputToUrl(inputImage!);

      // Use flux-dev/canny or flux-dev/depth for image-to-image
      // For basic img2img, we use the redux model
      const img2imgModel = model.includes('pro')
        ? 'fal-ai/flux-pro/v1.1/redux'
        : 'fal-ai/flux/schnell/redux';

      const response = await abortableFetch(`${this.baseUrl}/${img2imgModel}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.credentials!.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt: prompt || 'Generate a variation of this image',
          image_url: imageUrl,
          image_size: toFalImageSize(parameters.aspectRatio),
          num_images: parameters.numOutputs || 1,
          strength: parameters.strength || 0.75,
          enable_safety_checker: true,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        return ResponseBuilder.apiError(
          this.name,
          response.status,
          (errorData as { detail?: string }).detail ||
            JSON.stringify(errorData),
          request.model,
          startTime
        );
      }

      const data = (await response.json()) as {
        images: Array<{ url: string; width: number; height: number }>;
        has_nsfw_concepts?: boolean[];
      };

      // With the safety checker on, fal returns a black placeholder for each
      // flagged image and marks it in has_nsfw_concepts. Drop those; if none
      // is left the raw body classifies as a content-policy block.
      const outputs = (data.images || [])
        .filter((_img, index) => data.has_nsfw_concepts?.[index] !== true)
        .map(img =>
          OutputBuilder.image({
            url: img.url,
            width: img.width,
            height: img.height,
          })
        );

      if (outputs.length === 0) {
        return ResponseBuilder.emptyResponse(
          'image',
          this.name,
          request.model,
          startTime,
          data
        );
      }

      const modelInfo = this.getModelInfo(model);
      const cost = CostCalculator.forImages(
        modelInfo?.pricing?.outputCost ?? 0.003,
        outputs.length
      );

      return ResponseBuilder.success()
        .outputs(outputs)
        .usage({ units: outputs.length, estimatedCost: cost })
        .metadata(this.name, request.model, startTime)
        .build();
    } catch (error) {
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  private async textToVideo(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, parameters = {} } = request;
    const model = request.model || 'fal-ai/minimax/hailuo-02';

    // The orbit LoRA orbits around a photo; without one there is nothing to
    // pin as the first/last frame.
    if (model === FAL_ORBIT_LORA_MODEL_ID) {
      return ResponseBuilder.missingInput(
        'Input image',
        'text-to-video',
        this.name,
        request.model,
        startTime
      );
    }

    // Validate prompt
    const validationError = InputValidator.requirePrompt(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    try {
      // Map model ID to fal.ai endpoint
      const endpoint = this.mapModelToEndpoint(model);
      const input = this.buildVideoInput(model, prompt!, parameters);

      // Submit request to fal.ai queue
      const response = await abortableFetch(`https://queue.fal.run/${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.credentials!.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(input),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('[Fal.ai] API error:', errorData);
        return ResponseBuilder.apiError(
          this.name,
          response.status,
          (errorData as { detail?: string; message?: string }).detail ||
            (errorData as { message?: string }).message ||
            'Unknown error',
          request.model,
          startTime
        );
      }

      const queueData = (await response.json()) as {
        request_id: string;
        status_url?: string;
        response_url?: string;
      };

      // Use URLs provided by fal.ai, fallback to constructed URLs if not provided
      const statusUrl =
        queueData.status_url ||
        `https://queue.fal.run/${endpoint}/requests/${queueData.request_id}/status`;
      const responseUrl =
        queueData.response_url ||
        `https://queue.fal.run/${endpoint}/requests/${queueData.request_id}`;

      // Poll for completion
      const result = await this.pollFalQueue<{ video: { url: string } }>(
        statusUrl,
        responseUrl,
        { interval: 5000, maxWait: FAL_VIDEO_POLL_MAX_WAIT_MS }
      );

      if (!result.video?.url) {
        return ResponseBuilder.emptyResponse(
          'video',
          this.name,
          request.model,
          startTime,
          result
        );
      }

      const duration = (parameters.duration as number) ?? 6;
      const outputs = [
        OutputBuilder.video({
          url: result.video.url,
          duration,
        }),
      ];

      const modelInfo = this.getModelInfo(model);
      const cost = CostCalculator.forVideo(
        modelInfo?.pricing?.outputCost ?? 0.045,
        duration
      );

      return ResponseBuilder.success()
        .outputs(outputs)
        .usage({ durationSeconds: duration, estimatedCost: cost })
        .metadata(this.name, request.model, startTime)
        .build();
    } catch (error) {
      console.error('[Fal.ai] textToVideo error:', error);
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  private async imageToVideo(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const {
      prompt = '',
      inputImage,
      inputImages = [],
      parameters = {},
    } = request;
    const model = request.model || 'fal-ai/minimax/hailuo-02';

    // Support both inputImage (single) and inputImages (array)
    // For Seedance first/last frame: inputImages[0] = start frame, inputImages[1] = end frame (optional)
    const startFrameInput = inputImage || inputImages[0];
    const endFrameInput = inputImages[1];

    if (!startFrameInput) {
      return ResponseBuilder.missingInput(
        'Start Frame Image',
        'image-to-video',
        this.name,
        request.model,
        startTime
      );
    }

    try {
      const isOrbitLora = model === FAL_ORBIT_LORA_MODEL_ID;
      // Map model ID to fal.ai endpoint
      const endpoint = isOrbitLora
        ? FAL_ORBIT_LORA_ENDPOINT
        : this.mapModelToEndpoint(model, 'image-to-video');

      // Get image URLs (start + optional end frame)
      const imageUrl = mediaInputToUrl(startFrameInput);
      const endImageUrl = endFrameInput
        ? mediaInputToUrl(endFrameInput)
        : undefined;
      // The orbit preset ignores any end frame and the user's prompt: the
      // start frame is pinned at both ends and the trigger prompt is fixed.
      const input = isOrbitLora
        ? buildOrbitLoraInput(imageUrl, parameters)
        : this.buildVideoInput(
            model,
            prompt,
            parameters,
            imageUrl,
            endImageUrl
          );

      // Submit request to fal.ai queue
      const response = await abortableFetch(`https://queue.fal.run/${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.credentials!.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(input),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('[Fal.ai] API error:', errorData);
        return ResponseBuilder.apiError(
          this.name,
          response.status,
          (errorData as { detail?: string; message?: string }).detail ||
            (errorData as { message?: string }).message ||
            'Unknown error',
          request.model,
          startTime
        );
      }

      const queueData = (await response.json()) as {
        request_id: string;
        status_url?: string;
        response_url?: string;
      };

      // Use URLs provided by fal.ai, fallback to constructed URLs if not provided
      const statusUrl =
        queueData.status_url ||
        `https://queue.fal.run/${endpoint}/requests/${queueData.request_id}/status`;
      const responseUrl =
        queueData.response_url ||
        `https://queue.fal.run/${endpoint}/requests/${queueData.request_id}`;

      // Poll for completion
      const result = await this.pollFalQueue<{ video: { url: string } }>(
        statusUrl,
        responseUrl,
        { interval: 5000, maxWait: FAL_VIDEO_POLL_MAX_WAIT_MS }
      );

      if (!result.video?.url) {
        return ResponseBuilder.emptyResponse(
          'video',
          this.name,
          request.model,
          startTime,
          result
        );
      }

      const duration = isOrbitLora
        ? resolveOrbitLoraDuration(parameters.duration)
        : ((parameters.duration as number) ?? 6);
      const outputs = [
        OutputBuilder.video({
          url: result.video.url,
          duration,
        }),
      ];

      const modelInfo = this.getModelInfo(model);
      const cost = CostCalculator.forVideo(
        modelInfo?.pricing?.outputCost ?? 0.045,
        duration
      );

      return ResponseBuilder.success()
        .outputs(outputs)
        .usage({ durationSeconds: duration, estimatedCost: cost })
        .metadata(this.name, request.model, startTime)
        .build();
    } catch (error) {
      console.error('[Fal.ai] imageToVideo error:', error);
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  /**
   * Reference-to-video: compose one clip from mixed image/video/audio references.
   *
   * Unlike image-to-video there is no single "start frame" — every reference is
   * addressed positionally from the prompt ([Image1], [Video1], [Audio1]), so the
   * per-type ordering the caller supplies is preserved verbatim.
   */
  private async referenceToVideo(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const {
      prompt = '',
      inputImage,
      inputImages = [],
      inputVideo,
      inputVideos = [],
      inputAudio,
      inputAudios = [],
      parameters = {},
    } = request;
    const model = request.model || 'seedance-2.5';

    if (!this.supportsReferenceToVideo(model)) {
      return ResponseBuilder.unsupportedCapability(
        'reference-to-video',
        this.name,
        request.model,
        startTime
      );
    }

    const validationError = InputValidator.requirePrompt(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    // Singular fields are folded in first so a caller that only sets
    // inputImage/inputVideo/inputAudio still lands as [Image1]/[Video1]/[Audio1].
    // Explicit per-type default MIME so a raw-base64 reference becomes a data
    // URI fal can actually read — the shared default is image/png.
    const imageUrls = [...(inputImage ? [inputImage] : []), ...inputImages].map(
      input => mediaInputToUrl(input, 'image/png')
    );
    const videoUrls = [...(inputVideo ? [inputVideo] : []), ...inputVideos].map(
      input => mediaInputToUrl(input, 'video/mp4')
    );
    const audioUrls = [...(inputAudio ? [inputAudio] : []), ...inputAudios].map(
      input => mediaInputToUrl(input, 'audio/mpeg')
    );

    const totalReferences =
      imageUrls.length + videoUrls.length + audioUrls.length;
    if (totalReferences === 0) {
      return ResponseBuilder.missingInput(
        'Image, video, or audio reference',
        'reference-to-video',
        this.name,
        request.model,
        startTime
      );
    }
    // Truncating would silently desync the prompt's [ImageN] indices from the
    // arrays, so reject instead.
    if (totalReferences > FAL_MAX_VIDEO_REFERENCES) {
      return ResponseBuilder.validationError(
        'references',
        `Seedance 2.5 accepts at most ${FAL_MAX_VIDEO_REFERENCES} references, got ${totalReferences}`,
        this.name,
        request.model,
        startTime
      );
    }

    try {
      const endpoint = this.mapModelToEndpoint(model, 'reference-to-video');
      const input = this.buildVideoInput(
        model,
        prompt,
        parameters,
        undefined,
        undefined,
        { imageUrls, videoUrls, audioUrls }
      );

      const response = await abortableFetch(`https://queue.fal.run/${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.credentials!.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(input),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('[Fal.ai] API error:', errorData);
        return ResponseBuilder.apiError(
          this.name,
          response.status,
          (errorData as { detail?: string; message?: string }).detail ||
            (errorData as { message?: string }).message ||
            'Unknown error',
          request.model,
          startTime
        );
      }

      const queueData = (await response.json()) as {
        request_id: string;
        status_url?: string;
        response_url?: string;
      };

      const statusUrl =
        queueData.status_url ||
        `https://queue.fal.run/${endpoint}/requests/${queueData.request_id}/status`;
      const responseUrl =
        queueData.response_url ||
        `https://queue.fal.run/${endpoint}/requests/${queueData.request_id}`;

      const result = await this.pollFalQueue<{ video: { url: string } }>(
        statusUrl,
        responseUrl,
        { interval: 5000, maxWait: FAL_VIDEO_POLL_MAX_WAIT_MS }
      );

      if (!result.video?.url) {
        return ResponseBuilder.emptyResponse(
          'video',
          this.name,
          request.model,
          startTime,
          result
        );
      }

      const duration = (parameters.duration as number) ?? 6;
      const outputs = [
        OutputBuilder.video({
          url: result.video.url,
          duration,
        }),
      ];

      const modelInfo = this.getModelInfo(model);
      // fal applies a 0.6x multiplier when video references are present.
      const baseRate = modelInfo?.pricing?.outputCost ?? 0.473;
      const cost = CostCalculator.forVideo(
        videoUrls.length > 0 ? baseRate * 0.6 : baseRate,
        duration
      );

      return ResponseBuilder.success()
        .outputs(outputs)
        .usage({ durationSeconds: duration, estimatedCost: cost })
        .metadata(this.name, request.model, startTime)
        .build();
    } catch (error) {
      console.error('[Fal.ai] referenceToVideo error:', error);
      return ResponseBuilder.providerError(
        this.name,
        error as Error,
        request.model,
        startTime
      );
    }
  }

  /**
   * Map model ID to fal.ai endpoint.
   *
   * `mode` picks the endpoint suffix. 'reference-to-video' is Seedance 2.5 only —
   * no other fal video model exposes it, so callers must gate on
   * `supportsReferenceToVideo()` before asking for it.
   */
  private mapModelToEndpoint(
    model: string,
    mode: 'text-to-video' | 'image-to-video' | 'reference-to-video' = 'text-to-video'
  ): string {
    const isImageToVideo = mode === 'image-to-video';

    const wan = WAN_LEGACY_ENDPOINTS[model];
    if (wan) return isImageToVideo ? wan.imageToVideo : wan.textToVideo;

    // Direct fal.ai model IDs
    if (model.startsWith('fal-ai/')) {
      return isImageToVideo ? `${model}/image-to-video` : model;
    }

    // Seedance endpoints include the full path already
    if (model === 'seedance-2.5') {
      // 2.5 is the only Seedance version with a reference-to-video endpoint.
      return `bytedance/seedance-2.5/${mode}`;
    }
    if (model === 'seedance-2.0') {
      return isImageToVideo
        ? 'bytedance/seedance-2.0/image-to-video'
        : 'bytedance/seedance-2.0/text-to-video';
    }
    if (model === 'seedance-2.0-fast') {
      // fal slug uses '/fast/' as a subpath, not '-fast' on the version segment
      return isImageToVideo
        ? 'bytedance/seedance-2.0/fast/image-to-video'
        : 'bytedance/seedance-2.0/fast/text-to-video';
    }

    if (model === KLING_3_MODEL_ID) {
      return `fal-ai/kling-video/v3/standard/${mode}`;
    }

    if (model === KLING_4_MODEL_ID) {
      return isImageToVideo
        ? 'kling/v4/image-to-video'
        : 'kling/v4/text-to-video';
    }

    // Wan 3.0 lives under fal's alibaba/ namespace, not fal-ai/.
    if (model === WAN_3_MODEL_ID) {
      return isImageToVideo
        ? 'alibaba/wan-3.0/image-to-video'
        : 'alibaba/wan-3.0/text-to-video';
    }

    // Map known model IDs to fal endpoints
    // Note: Pika is no longer supported on fal.ai as of 2026
    const modelMap: Record<string, string> = {
      'hailuo-video': 'fal-ai/minimax/hailuo-02',
    };

    const baseEndpoint = modelMap[model] || 'fal-ai/minimax/hailuo-02';
    return isImageToVideo ? `${baseEndpoint}/image-to-video` : baseEndpoint;
  }

  /** Models exposing fal's reference-to-video endpoint (mixed image/video/audio refs). */
  private supportsReferenceToVideo(model: string): boolean {
    return model === 'seedance-2.5';
  }

  /**
   * Build video input parameters based on model
   */
  private buildVideoInput(
    model: string,
    prompt: string,
    parameters: Record<string, unknown>,
    imageUrl?: string,
    endImageUrl?: string,
    references?: {
      imageUrls?: string[];
      videoUrls?: string[];
      audioUrls?: string[];
    }
  ): Record<string, unknown> {
    const input: Record<string, unknown> = { prompt };

    // Legacy Wan strings now run on Wan 2.2 A14B / Wan 2.6. Resolution is
    // pinned to 720p so the catalog rate covers the call
    // (fal.ai/models/fal-ai/wan/v2.2-a14b/*, fal.ai/models/wan/v2.6/*,
    // checked 2026-12-16).
    const wan = WAN_LEGACY_ENDPOINTS[model];
    if (wan) {
      if (imageUrl) input.image_url = imageUrl;
      input.resolution = '720p';
      const ar = parameters.aspectRatio as string | undefined;
      const seconds = Math.round(Number(parameters.duration) || 5);
      if (wan.kind === 'v26') {
        const duration = WAN_26_DURATIONS.reduce((best, d) =>
          Math.abs(d - seconds) < Math.abs(best - seconds) ? d : best
        );
        input.duration = String(duration);
        if (!imageUrl && ar && WAN_26_ASPECT_RATIOS.includes(ar)) {
          input.aspect_ratio = ar;
        }
        if (parameters.negativePrompt) {
          input.negative_prompt = parameters.negativePrompt;
        }
      } else {
        if (endImageUrl && imageUrl) input.end_image_url = endImageUrl;
        if (ar && WAN_22_ASPECT_RATIOS.includes(ar)) input.aspect_ratio = ar;
        if (wan.kind === 'a14b') {
          input.num_frames = Math.min(
            WAN_22_MAX_FRAMES,
            Math.max(WAN_22_MIN_FRAMES, seconds * WAN_22_FPS + 1)
          );
          input.frames_per_second = WAN_22_FPS;
          if (parameters.negativePrompt) {
            input.negative_prompt = parameters.negativePrompt;
          }
        }
      }
      if (parameters.seed !== undefined) input.seed = parameters.seed;
      return input;
    }

    // Wan 3.0 names its frames start_image_url / end_image_url, defaults to
    // 1080p ($0.20/s) and generates audio unless told otherwise. Resolution is
    // capped at 720p so the catalog's flat $0.10/s rate always covers the call
    // (fal.ai/models/alibaba/wan-3.0/image-to-video/api, checked 2026-10-18).
    if (model === WAN_3_MODEL_ID) {
      if (imageUrl) input.start_image_url = imageUrl;
      if (endImageUrl && imageUrl) input.end_image_url = endImageUrl;
      input.resolution = parameters.resolution === '480p' ? '480p' : '720p';
      if (parameters.duration) input.duration = Number(parameters.duration);
      if (parameters.aspectRatio) input.aspect_ratio = parameters.aspectRatio;
      if (parameters.generateAudio !== undefined) {
        input.audio = parameters.generateAudio;
      }
      if (parameters.seed !== undefined) input.seed = parameters.seed;
      return input;
    }

    // Kling 3.0 names its frames start_image_url / end_image_url, takes the
    // duration as a string "3".."15" and only accepts aspect_ratio on
    // text-to-video. Audio is always off so the catalog's no-audio rate
    // covers the call (fal.ai/models/fal-ai/kling-video/v3/standard/*/api,
    // checked 2026-12-03).
    if (model === KLING_3_MODEL_ID) {
      if (imageUrl) {
        input.start_image_url = imageUrl;
        if (endImageUrl) input.end_image_url = endImageUrl;
      } else {
        const ar = parameters.aspectRatio as string | undefined;
        input.aspect_ratio =
          ar && KLING_3_ASPECT_RATIOS.includes(ar) ? ar : '16:9';
      }
      const seconds = Math.round(Number(parameters.duration) || 5);
      input.duration = String(
        Math.min(KLING_3_MAX_SECONDS, Math.max(KLING_3_MIN_SECONDS, seconds))
      );
      if (parameters.negativePrompt) {
        input.negative_prompt = parameters.negativePrompt;
      }
      input.generate_audio = false;
      return input;
    }

    // Kling 4.0 names its frames start_image_url / end_image_url and takes an
    // integer duration 3..30. Resolution is pinned to 1080p SDR so the
    // catalog's $0.235/s rate covers every call; aspect_ratio applies to
    // text-to-video only (fal.ai/models/kling/v4/*/api, checked 2026-12-09).
    if (model === KLING_4_MODEL_ID) {
      if (imageUrl) {
        input.start_image_url = imageUrl;
        if (endImageUrl) input.end_image_url = endImageUrl;
      } else {
        const ar = parameters.aspectRatio as string | undefined;
        input.aspect_ratio =
          ar && KLING_4_ASPECT_RATIOS.includes(ar) ? ar : '16:9';
      }
      const seconds = Math.round(Number(parameters.duration) || 5);
      input.duration = Math.min(
        KLING_4_MAX_SECONDS,
        Math.max(KLING_4_MIN_SECONDS, seconds)
      );
      input.resolution = '1080p';
      input.hdr = false;
      return input;
    }

    // Add image for image-to-video
    if (imageUrl) {
      input.image_url = imageUrl;
    }

    // reference-to-video takes parallel arrays; the prompt addresses them
    // positionally as [Image1], [Video1], [Audio1], so order matters.
    if (references?.imageUrls?.length) {
      input.image_urls = references.imageUrls;
    }
    if (references?.videoUrls?.length) {
      input.video_urls = references.videoUrls;
    }
    if (references?.audioUrls?.length) {
      input.audio_urls = references.audioUrls;
    }

    // Map aspect ratio
    if (parameters.aspectRatio) {
      const ar = parameters.aspectRatio as string;
      if (model.includes('hailuo') || model.includes('minimax')) {
        // Hailuo uses specific aspect ratio format
        if (ar === '16:9') input.aspect_ratio = '16:9';
        else if (ar === '9:16') input.aspect_ratio = '9:16';
        else input.aspect_ratio = '1:1';
      } else {
        input.aspect_ratio = ar;
      }
    }

    // Seedance-specific: resolution param (default 720p), end frame, and string duration
    if (model.includes('seedance')) {
      input.resolution = parameters.resolution || '720p';
      // Duration as string for Seedance
      if (parameters.duration) {
        input.duration = String(parameters.duration);
      }
      if (parameters.seed !== undefined) {
        input.seed = parameters.seed;
      }
      // fal defaults generate_audio to true; only override when asked.
      if (parameters.generateAudio !== undefined) {
        input.generate_audio = parameters.generateAudio;
      }
      // Seedance image-to-video supports end_image_url for A-to-B transition
      if (endImageUrl) {
        input.end_image_url = endImageUrl;
      }
    } else if (parameters.duration) {
      input.duration = parameters.duration;
    }

    return input;
  }

  /**
   * Poll fal.ai queue for result
   * @param statusUrl - The status URL provided by fal.ai queue response
   * @param responseUrl - The response URL provided by fal.ai queue response
   * @param options - Polling options
   */
  private async pollFalQueue<T>(
    statusUrl: string,
    responseUrl: string,
    options: { interval: number; maxWait: number }
  ): Promise<T> {
    const startTime = Date.now();

    while (Date.now() - startTime < options.maxWait) {
      await abortableSleep(options.interval);

      const statusResponse = await abortableFetch(statusUrl, {
        headers: {
          Authorization: `Key ${this.credentials!.apiKey}`,
        },
      });

      // Check response status before parsing JSON
      if (!statusResponse.ok) {
        const errorText = await statusResponse.text();
        console.error(
          `[Fal.ai] Poll status error: ${statusResponse.status} - ${errorText}`
        );
        throw new Error(
          `Fal.ai polling error: ${statusResponse.status} - ${errorText.substring(0, 200)}`
        );
      }

      let statusData: {
        status: string;
        error?: string;
        response_url?: string;
      };

      try {
        statusData = await statusResponse.json();
      } catch (parseError) {
        const text = await statusResponse
          .clone()
          .text()
          .catch(() => 'Unable to read response');
        console.error(
          `[Fal.ai] Failed to parse status response:`,
          text.substring(0, 200)
        );
        throw new Error(
          `Fal.ai returned invalid JSON response: ${text.substring(0, 100)}`
        );
      }

      if (statusData.status === 'COMPLETED') {
        // Fetch the result using the response URL provided by fal.ai
        const resultResponse = await abortableFetch(responseUrl, {
          headers: {
            Authorization: `Key ${this.credentials!.apiKey}`,
          },
        });

        // Check result response status before parsing JSON
        if (!resultResponse.ok) {
          const errorText = await resultResponse.text();
          console.error(
            `[Fal.ai] Result fetch error: ${resultResponse.status} - ${errorText}`
          );
          throw new Error(
            `Fal.ai result fetch error: ${resultResponse.status} - ${errorText.substring(0, 200)}`
          );
        }

        try {
          return (await resultResponse.json()) as T;
        } catch (parseError) {
          const text = await resultResponse
            .clone()
            .text()
            .catch(() => 'Unable to read response');
          console.error(
            `[Fal.ai] Failed to parse result response:`,
            text.substring(0, 200)
          );
          throw new Error(
            `Fal.ai returned invalid JSON result: ${text.substring(0, 100)}`
          );
        }
      } else if (statusData.status === 'FAILED') {
        throw new Error(statusData.error || 'Video generation failed');
      }
    }

    throw new Error('Video generation timed out');
  }

  private async handleRelight(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const validationError = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    const imageUrl = await mediaInputToUrl(
      request.inputImage!,
      `fal-relight-${Date.now()}`
    );
    const prompt = request.prompt || 'soft natural lighting from the left';

    const response = await abortableFetch(`${this.baseUrl}/fal-ai/iclight-v2`, {
      method: 'POST',
      headers: {
        Authorization: `Key ${this.credentials!.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        image_url: imageUrl,
        prompt,
        num_inference_steps: 28,
        guidance_scale: 5,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        JSON.stringify(errorData),
        request.model,
        startTime
      );
    }

    const data = await response.json();
    const images = data.images || [];
    if (!images.length) {
      return ResponseBuilder.apiError(
        this.name,
        500,
        'No images returned from IC-Light',
        request.model,
        startTime
      );
    }

    const outputUrl = images[0].url;

    return ResponseBuilder.success()
      .outputs([
        OutputBuilder.image({
          url: outputUrl,
          mimeType: 'image/png',
          format: 'png',
        }),
      ])
      .usage({ units: 1, estimatedCost: 0.03 })
      .metadata(this.name, 'fal-ai/iclight-v2', startTime)
      .build();
  }
}
