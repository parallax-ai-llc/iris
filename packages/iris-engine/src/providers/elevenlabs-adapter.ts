/**
 * Parallax Iris - ElevenLabs Provider Adapter
 * Supports: text-to-speech, speech-to-text (Scribe), text-to-sound-effect
 */

import { abortableFetch } from '../abort-scope.js';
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
import { mediaInputToBuffer } from './media-utils.js';

/** Sound effect length limits of POST /v1/sound-generation (`duration_seconds`). */
export const SOUND_EFFECT_MIN_SECONDS = 0.5;
export const SOUND_EFFECT_MAX_SECONDS = 30;
/** Pay-as-you-go API price: $0.12 per minute of sound effect. */
const SOUND_EFFECT_COST_PER_SECOND = 0.12 / 60;
export const DEFAULT_SOUND_EFFECT_MODEL = 'eleven_text_to_sound_v2';
const SOUND_EFFECT_MODELS = new Set([
  'eleven_text_to_sound_v2',
  'eleven_text_to_sound_v3',
]);

/** Clamp a requested length into the API range; missing/invalid = 5 seconds. */
export function clampSoundEffectSeconds(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 5;
  const clamped = Math.min(
    SOUND_EFFECT_MAX_SECONDS,
    Math.max(SOUND_EFFECT_MIN_SECONDS, n)
  );
  return Math.round(clamped * 10) / 10;
}

export class ElevenLabsAdapter extends BaseProviderAdapter {
  readonly name: ProviderName = 'elevenlabs';
  protected baseUrl = 'https://api.elevenlabs.io/v1';

  readonly capabilities: AICapability[] = [
    'text-to-speech',
    'speech-to-text',
    'text-to-sound-effect',
  ];

  readonly models: ModelInfo[] = [
    // Pay-as-you-go API rates per character, checked 2026-10-18 against
    // https://elevenlabs.io/pricing/api ($0.08 / 1K for v4, v3 and
    // Multilingual v2; $0.04 / 1K for v4 Turbo and Flash/Turbo). Character
    // limits per request from https://elevenlabs.io/docs/models.
    {
      id: 'eleven_v4',
      name: 'v4',
      provider: 'elevenlabs',
      capabilities: ['text-to-speech'],
      inputTypes: ['text'],
      outputTypes: ['audio'],
      constraints: {
        maxTokens: 10000,
        supportedFormats: ['mp3', 'wav', 'ogg'],
      },
      pricing: {
        unit: 'token',
        inputCost: 0,
        outputCost: 0.00008,
        currency: 'USD',
      },
      defaultParameters: {
        stability: 0.5,
        similarityBoost: 0.75,
      },
    },
    {
      id: 'eleven_v4_turbo',
      name: 'v4 Turbo',
      provider: 'elevenlabs',
      capabilities: ['text-to-speech'],
      inputTypes: ['text'],
      outputTypes: ['audio'],
      constraints: {
        maxTokens: 10000,
        supportedFormats: ['mp3', 'wav', 'ogg'],
      },
      pricing: {
        unit: 'token',
        inputCost: 0,
        outputCost: 0.00004,
        currency: 'USD',
      },
      defaultParameters: {
        stability: 0.5,
        similarityBoost: 0.75,
      },
    },
    {
      id: 'eleven_v3',
      name: 'v3',
      provider: 'elevenlabs',
      capabilities: ['text-to-speech'],
      inputTypes: ['text'],
      outputTypes: ['audio'],
      constraints: {
        maxTokens: 5000,
        supportedFormats: ['mp3', 'wav', 'ogg'],
      },
      pricing: {
        unit: 'token',
        inputCost: 0,
        outputCost: 0.00008,
        currency: 'USD',
      },
      defaultParameters: {
        stability: 0.5,
        similarityBoost: 0.75,
      },
    },
    {
      id: 'eleven_flash_v2_5',
      name: 'Flash v2.5',
      provider: 'elevenlabs',
      capabilities: ['text-to-speech'],
      inputTypes: ['text'],
      outputTypes: ['audio'],
      constraints: {
        maxTokens: 40000,
        supportedFormats: ['mp3', 'wav', 'ogg'],
      },
      pricing: {
        unit: 'token',
        inputCost: 0,
        outputCost: 0.00004,
        currency: 'USD',
      },
      defaultParameters: {
        stability: 0.5,
        similarityBoost: 0.75,
      },
    },
    {
      id: 'eleven_multilingual_v2',
      name: 'Multilingual v2',
      provider: 'elevenlabs',
      capabilities: ['text-to-speech'],
      inputTypes: ['text'],
      outputTypes: ['audio'],
      constraints: {
        maxTokens: 5000,
        supportedFormats: ['mp3', 'wav', 'ogg'],
      },
      pricing: {
        unit: 'token',
        inputCost: 0,
        outputCost: 0.00008,
        currency: 'USD',
      },
      defaultParameters: {
        stability: 0.5,
        similarityBoost: 0.75,
      },
    },
    {
      id: 'eleven_turbo_v2',
      name: 'Turbo v2',
      provider: 'elevenlabs',
      capabilities: ['text-to-speech'],
      inputTypes: ['text'],
      outputTypes: ['audio'],
      constraints: {
        maxTokens: 5000,
        supportedFormats: ['mp3', 'wav', 'ogg'],
      },
      pricing: {
        unit: 'token',
        inputCost: 0,
        outputCost: 0.00004,
        currency: 'USD',
      },
      defaultParameters: {
        stability: 0.5,
        similarityBoost: 0.75,
      },
    },
    // Sound Effects (POST /v1/sound-generation). $0.12 per minute of
    // generated audio on the pay-as-you-go API, checked 2026-11-27 against
    // https://elevenlabs.io/pricing/api. Length 0.5 to 30 seconds
    // (https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert).
    ...(['eleven_text_to_sound_v2', 'eleven_text_to_sound_v3'] as const).map(
      (id): ModelInfo => ({
        id,
        name: id === 'eleven_text_to_sound_v3' ? 'Sound Effects v3' : 'Sound Effects v2',
        provider: 'elevenlabs',
        capabilities: ['text-to-sound-effect'],
        inputTypes: ['text'],
        outputTypes: ['audio'],
        constraints: {
          maxAudioDuration: SOUND_EFFECT_MAX_SECONDS,
          supportedFormats: ['mp3'],
        },
        pricing: {
          unit: 'second',
          inputCost: 0,
          outputCost: SOUND_EFFECT_COST_PER_SECOND,
          currency: 'USD',
        },
        defaultParameters: {
          duration: 5,
          promptInfluence: 0.3,
          loop: false,
        },
      })
    ),
    // Scribe v2 replaces the deprecated scribe_v1 at $0.22 / hour of audio.
    {
      id: 'scribe_v2',
      name: 'Scribe v2',
      provider: 'elevenlabs',
      capabilities: ['speech-to-text'],
      inputTypes: ['audio'],
      outputTypes: ['text'],
      constraints: {
        maxAudioDuration: 10800,
        supportedFormats: ['mp3', 'wav', 'mp4', 'mov', 'ogg', 'webm'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0.22 / 3600,
        outputCost: 0,
        currency: 'USD',
      },
      defaultParameters: {
        tagAudioEvents: true,
        timestampsGranularity: 'word',
      },
    },
    {
      id: 'scribe_v1',
      name: 'Scribe v1',
      provider: 'elevenlabs',
      capabilities: ['speech-to-text'],
      inputTypes: ['audio'],
      outputTypes: ['text'],
      constraints: {
        maxAudioDuration: 10800,
        supportedFormats: ['mp3', 'wav', 'mp4', 'mov', 'ogg', 'webm'],
      },
      pricing: {
        unit: 'second',
        inputCost: 0.22 / 3600,
        outputCost: 0,
        currency: 'USD',
      },
      defaultParameters: {
        tagAudioEvents: true,
        timestampsGranularity: 'word',
      },
    },
  ];

  protected async validateCredentials(): Promise<void> {
    if (!this.credentials?.apiKey) {
      throw new Error('ElevenLabs API key is required');
    }
    await this.pingApi();
  }

  protected async pingApi(): Promise<void> {
    const response = await abortableFetch(`${this.baseUrl}/user`, {
      headers: { 'xi-api-key': this.credentials!.apiKey! },
    });
    if (!response.ok) {
      throw new Error('Failed to connect to ElevenLabs API');
    }
  }

  async execute(request: AIRequest): Promise<AIResponse> {
    const startTime = Date.now();

    try {
      this.ensureInitialized();

      switch (request.capability) {
        case 'text-to-speech':
          return this.textToSpeech(request, startTime);
        case 'speech-to-text':
          return this.speechToText(request, startTime);
        case 'text-to-sound-effect':
          return this.soundEffect(request, startTime);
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

  private async textToSpeech(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, parameters = {} } = request;

    // Validate text input
    if (!prompt || prompt.trim().length === 0) {
      return ResponseBuilder.missingInput(
        'text',
        'text-to-speech',
        this.name,
        request.model,
        startTime
      );
    }

    const model = request.model || 'eleven_multilingual_v2';
    // Support both 'voice' and 'voiceId' parameter names
    const voiceId =
      (parameters.voice as string) ||
      (parameters.voiceId as string) ||
      '21m00Tcm4TlvDq8ikWAM';

    const response = await abortableFetch(`${this.baseUrl}/text-to-speech/${voiceId}`, {
      method: 'POST',
      headers: {
        'xi-api-key': this.credentials!.apiKey!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: prompt,
        model_id: model,
        voice_settings: {
          stability: parameters.stability || 0.5,
          similarity_boost: parameters.similarityBoost || 0.75,
        },
      }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorData.detail?.message || JSON.stringify(errorData),
        request.model,
        startTime
      );
    }

    const audioBuffer = await response.arrayBuffer();
    const base64Audio = Buffer.from(audioBuffer).toString('base64');

    const modelInfo = this.getModelInfo(model);
    const characterCount = prompt?.length || 0;
    const cost = (modelInfo?.pricing?.outputCost ?? 0.00008) * characterCount;

    return ResponseBuilder.success()
      .outputs([
        OutputBuilder.audio({
          base64: base64Audio,
          mimeType: 'audio/mpeg',
          format: 'mp3',
        }),
      ])
      .usage({ units: characterCount, estimatedCost: cost })
      .metadata(this.name, request.model, startTime)
      .build();
  }

  /**
   * POST /v1/sound-generation. The length is always sent (never left to the
   * model) so the charge, which is per second, is known before the call.
   */
  private async soundEffect(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, parameters = {} } = request;
    if (!prompt || prompt.trim().length === 0) {
      return ResponseBuilder.missingInput(
        'text',
        'text-to-sound-effect',
        this.name,
        request.model,
        startTime
      );
    }

    const model = SOUND_EFFECT_MODELS.has(request.model)
      ? request.model
      : DEFAULT_SOUND_EFFECT_MODEL;
    const durationSeconds = clampSoundEffectSeconds(parameters.duration);
    const rawInfluence = Number(parameters.promptInfluence);
    const promptInfluence = Number.isFinite(rawInfluence)
      ? Math.min(1, Math.max(0, rawInfluence))
      : 0.3;

    const response = await abortableFetch(
      `${this.baseUrl}/sound-generation?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': this.credentials!.apiKey!,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: prompt,
          model_id: model,
          duration_seconds: durationSeconds,
          prompt_influence: promptInfluence,
          loop: parameters.loop === true,
        }),
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      const detail = errorData.detail;
      const message =
        (typeof detail === 'object' && !Array.isArray(detail) && detail?.message) ||
        (Array.isArray(detail) && detail[0]?.msg) ||
        JSON.stringify(errorData);
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        message,
        request.model,
        startTime
      );
    }

    const audioBuffer = await response.arrayBuffer();
    const base64Audio = Buffer.from(audioBuffer).toString('base64');

    return ResponseBuilder.success()
      .outputs([
        OutputBuilder.audio({
          base64: base64Audio,
          mimeType: 'audio/mpeg',
          format: 'mp3',
          duration: durationSeconds,
        }),
      ])
      .usage({
        units: durationSeconds,
        estimatedCost: SOUND_EFFECT_COST_PER_SECOND * durationSeconds,
      })
      .metadata(this.name, model, startTime)
      .build();
  }

  private async speechToText(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { parameters = {} } = request;
    const model = request.model || 'scribe_v2';

    // Validate audio input
    const validationError = InputValidator.requireAudio(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    // Convert audio input to buffer (handles URL, base64, GCS URI, data URI)
    const { buffer, mimeType } = await mediaInputToBuffer(
      request.inputAudio!,
      'audio/mpeg'
    );

    // Determine file extension from mimeType
    const extMap: Record<string, string> = {
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/wav': 'wav',
      'audio/wave': 'wav',
      'audio/x-wav': 'wav',
      'audio/ogg': 'ogg',
      'audio/webm': 'webm',
      'audio/mp4': 'mp4',
      'video/mp4': 'mp4',
      'video/quicktime': 'mov',
    };
    const ext = extMap[mimeType] || 'mp3';
    const filename = `audio.${ext}`;

    const formData = new FormData();
    formData.append(
      'file',
      new Blob([buffer as unknown as BlobPart], { type: mimeType }),
      filename
    );
    formData.append('model_id', model);

    // Optional parameters
    if (parameters.languageCode)
      formData.append('language_code', parameters.languageCode as string);
    if (parameters.tagAudioEvents !== undefined)
      formData.append('tag_audio_events', String(parameters.tagAudioEvents));
    if (parameters.numSpeakers)
      formData.append('num_speakers', String(parameters.numSpeakers));
    if (parameters.timestampsGranularity)
      formData.append(
        'timestamps_granularity',
        parameters.timestampsGranularity as string
      );
    if (parameters.diarize !== undefined)
      formData.append('diarize', String(parameters.diarize));

    const response = await abortableFetch(`${this.baseUrl}/speech-to-text`, {
      method: 'POST',
      headers: { 'xi-api-key': this.credentials!.apiKey! },
      body: formData,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorData.detail?.message || JSON.stringify(errorData),
        request.model,
        startTime
      );
    }

    const result = (await response.json()) as {
      text: string;
      language_code?: string;
      language_probability?: number;
      words?: Array<{
        text: string;
        start: number;
        end: number;
        type: string;
        speaker_id?: string;
      }>;
      transcription_id?: string;
    };

    // Estimate audio duration from words
    let audioDuration = 0;
    if (result.words && result.words.length > 0) {
      audioDuration = result.words[result.words.length - 1].end;
    }

    const modelInfo = this.getModelInfo(model);
    const cost = (modelInfo?.pricing?.inputCost ?? 0.22 / 3600) * audioDuration;

    return ResponseBuilder.success()
      .outputs([
        OutputBuilder.text(result.text, {
          languageCode: result.language_code,
          languageProbability: result.language_probability,
          words: result.words,
          transcriptionId: result.transcription_id,
        }),
      ])
      .usage({ units: audioDuration, estimatedCost: cost })
      .metadata(this.name, request.model, startTime)
      .build();
  }
}
