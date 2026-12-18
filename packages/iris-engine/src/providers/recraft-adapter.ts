/**
 * Parallax Iris - Recraft Provider Adapter
 * Supports: text-to-image, image-to-image, inpaint, outpaint, sky-replace
 * (replaceBackground), image-enhance, image-upscale, background-remove
 * API Docs: https://www.recraft.ai/docs/api-reference/usage
 */

import { abortableFetch } from '../abort-scope.js';
import { BaseProviderAdapter } from './base-adapter.js';
import {
  AICapability,
  AIRequest,
  AIResponse,
  ProviderName,
  ModelInfo,
  GeneratedOutput,
} from '../types.js';
import {
  ResponseBuilder,
  OutputBuilder,
  InputValidator,
  CostCalculator,
} from './response-builder.js';
import { mediaInputToBuffer } from './media-utils.js';
import {
  RecraftImage,
  binaryRecraftMask,
  fitRecraftImage,
  outpaintExpand,
  outpaintMaxSide,
  outpaintPlan,
  recraftPrompt,
} from './recraft-inputs.js';

/** Raster V3 styles (`realistic_image`, `digital_illustration` and their substyles). */
function isRecraftV3RasterStyle(style: unknown): style is string {
  return (
    typeof style === 'string' &&
    /^(realistic_image|digital_illustration)(\/[a-z0-9_]+)?$/.test(style)
  );
}

export class RecraftAdapter extends BaseProviderAdapter {
  readonly name: ProviderName = 'recraft';
  protected baseUrl = 'https://external.api.recraft.ai/v1';

  readonly capabilities: AICapability[] = [
    'text-to-image',
    'image-to-image',
    'inpaint',
    'outpaint',
    'sky-replace',
    'image-enhance',
    'image-upscale',
    'background-remove',
  ];

  readonly models: ModelInfo[] = [
    {
      id: 'recraftv3',
      name: 'Recraft V3',
      provider: 'recraft',
      capabilities: ['text-to-image', 'image-to-image', 'inpaint', 'outpaint', 'sky-replace'],
      inputTypes: ['text', 'image'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 4096,
        supportedFormats: ['png', 'jpeg', 'webp'],
        supportedAspectRatios: [
          '1:1',
          '16:9',
          '9:16',
          '4:3',
          '3:4',
          '3:2',
          '2:3',
        ],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.04,
        currency: 'USD',
      },
      defaultParameters: { style: 'realistic_image' },
    },
    {
      id: 'recraft-inpaint',
      name: 'Recraft Inpaint',
      provider: 'recraft',
      capabilities: ['inpaint'],
      inputTypes: ['text', 'image'],
      outputTypes: ['image'],
      constraints: { maxImageSize: 4096, supportedFormats: ['png', 'jpeg', 'webp'] },
      pricing: { unit: 'image', inputCost: 0, outputCost: 0.04, currency: 'USD' },
    },
    {
      id: 'recraft-outpaint',
      name: 'Recraft Outpaint',
      provider: 'recraft',
      capabilities: ['outpaint'],
      inputTypes: ['text', 'image'],
      outputTypes: ['image'],
      constraints: { maxImageSize: 4096, supportedFormats: ['png', 'jpeg', 'webp'] },
      pricing: { unit: 'image', inputCost: 0, outputCost: 0.04, currency: 'USD' },
    },
    {
      id: 'recraft-replace-background',
      name: 'Recraft Replace Background',
      provider: 'recraft',
      capabilities: ['sky-replace'],
      inputTypes: ['text', 'image'],
      outputTypes: ['image'],
      constraints: { maxImageSize: 4096, supportedFormats: ['png', 'jpeg', 'webp'] },
      pricing: { unit: 'image', inputCost: 0, outputCost: 0.04, currency: 'USD' },
    },
    {
      id: 'recraft-enhance',
      name: 'Recraft Enhance',
      provider: 'recraft',
      capabilities: ['image-enhance'],
      inputTypes: ['image'],
      outputTypes: ['image'],
      constraints: { maxImageSize: 4096, supportedFormats: ['png', 'jpeg', 'webp'] },
      pricing: { unit: 'image', inputCost: 0, outputCost: 0.21, currency: 'USD' },
    },
    {
      id: 'recraftv2',
      name: 'Recraft V2',
      provider: 'recraft',
      capabilities: ['text-to-image'],
      inputTypes: ['text'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 4096,
        supportedFormats: ['png', 'jpeg', 'webp'],
        supportedAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.02,
        currency: 'USD',
      },
      defaultParameters: { style: 'realistic_image' },
    },
    {
      id: 'recraft-crisp-upscale',
      name: 'Recraft Crisp Upscale',
      provider: 'recraft',
      capabilities: ['image-upscale'],
      inputTypes: ['image'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 4096,
        supportedFormats: ['png', 'jpeg', 'webp'],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.02,
        currency: 'USD',
      },
    },
    {
      id: 'recraft-creative-upscale',
      name: 'Recraft Creative Upscale',
      provider: 'recraft',
      capabilities: ['image-upscale'],
      inputTypes: ['image'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 4096,
        supportedFormats: ['png', 'jpeg', 'webp'],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.04,
        currency: 'USD',
      },
    },
    {
      id: 'recraft-remove-background',
      name: 'Recraft Remove Background',
      provider: 'recraft',
      capabilities: ['background-remove'],
      inputTypes: ['image'],
      outputTypes: ['image'],
      constraints: {
        maxImageSize: 4096,
        supportedFormats: ['png', 'jpeg', 'webp'],
      },
      pricing: {
        unit: 'image',
        inputCost: 0,
        outputCost: 0.02,
        currency: 'USD',
      },
    },
  ];

  /**
   * Supported Recraft styles for reference:
   * - realistic_image, digital_illustration, vector_illustration, icon
   * - realistic_image/b_and_w, realistic_image/hard_flash, realistic_image/hdr
   * - realistic_image/natural_light, realistic_image/studio_portrait
   * - digital_illustration/pixel_art, digital_illustration/hand_drawn
   * - digital_illustration/grain, digital_illustration/infantile_sketch
   * - digital_illustration/2d_art_poster, digital_illustration/handmade_3d
   * - digital_illustration/hand_drawn_outline, digital_illustration/engraving_color
   * - digital_illustration/2d_art_poster_2
   */

  protected async validateCredentials(): Promise<void> {
    if (!this.credentials?.apiKey) {
      throw new Error('Recraft API key is required');
    }
  }

  protected async pingApi(): Promise<void> {
    const response = await abortableFetch(`${this.baseUrl}/users/me`, {
      headers: { Authorization: `Bearer ${this.credentials!.apiKey}` },
    });
    if (!response.ok) {
      throw new Error('Failed to connect to Recraft API');
    }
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
        case 'inpaint':
          return this.inpaint(request, startTime);
        case 'outpaint':
          return this.outpaint(request, startTime);
        case 'sky-replace':
          return this.replaceBackground(request, startTime);
        case 'image-enhance':
          return this.enhance(request, startTime);
        case 'image-upscale':
          return this.imageUpscale(request, startTime);
        case 'background-remove':
          return this.removeBackground(request, startTime);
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

  private mapAspectRatioToSize(aspectRatio?: string): string {
    const mapping: Record<string, string> = {
      '1:1': '1024x1024',
      '16:9': '1365x1024',
      '9:16': '1024x1365',
      '4:3': '1365x1024',
      '3:4': '1024x1365',
      '3:2': '1536x1024',
      '2:3': '1024x1536',
      '21:9': '1820x780',
    };
    return mapping[aspectRatio || '1:1'] || '1024x1024';
  }

  /**
   * V4.x models reject the V2/V3 pixel sizes (`Recraft V4.1 doesn't support
   * 1365x1024 image size`). They take a `w:h` ratio from their own list
   * (recraft.ai/docs/api-reference/appendix, checked 2026-12-13).
   */
  private mapAspectRatioToV4Size(aspectRatio?: string): string {
    const supported = new Set([
      '1:1', '2:1', '1:2', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5',
      '6:10', '14:10', '10:14', '16:9', '9:16',
    ]);
    const ratio = aspectRatio || '1:1';
    if (supported.has(ratio)) return ratio;
    const fallback: Record<string, string> = { '21:9': '2:1', '9:21': '1:2' };
    return fallback[ratio] || '1:1';
  }

  private async textToImage(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, negativePrompt, parameters = {} } = request;
    const model = request.model || 'recraftv3';
    const isV4 = model.startsWith('recraftv4');

    const size = isV4
      ? this.mapAspectRatioToV4Size(parameters.aspectRatio)
      : this.mapAspectRatioToSize(parameters.aspectRatio);

    const requestBody: Record<string, unknown> = {
      prompt: prompt || '',
      model,
      size,
      n: parameters.numOutputs || 1,
      response_format: 'url',
    };

    // V2/V3 styles (realistic_image, ...) do not exist on V4.x: V4/V4.1 take
    // only `any`, and V4.1 Flash rejects `style` altogether
    // (recraft.ai/docs/api-reference/endpoints, checked 2026-10-18).
    if (!isV4) {
      requestBody.style = (parameters.style as string) || 'realistic_image';
    } else if (model !== 'recraftv4_1_flash' && parameters.style === 'any') {
      requestBody.style = 'any';
    }

    // negative_prompt is V2/V3 only; V4.x answers 400 "negative prompt cannot
    // be specified for the selected model".
    if (negativePrompt && !isV4) requestBody.negative_prompt = negativePrompt;

    const response = await abortableFetch(`${this.baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorText = await response.text();
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorText,
        request.model,
        startTime
      );
    }

    const data = (await response.json()) as {
      data: Array<{ url?: string; b64_json?: string }>;
    };

    const outputs: GeneratedOutput[] = (data.data || [])
      .filter(item => item.url || item.b64_json)
      .map(item =>
        OutputBuilder.image({ url: item.url, base64: item.b64_json })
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
    const numImages = (parameters.numOutputs as number) || 1;
    const estimatedCost = CostCalculator.forImages(
      modelInfo?.pricing?.outputCost ?? 0.04,
      numImages
    );

    return ResponseBuilder.success()
      .outputs(outputs)
      .usage({ units: numImages, estimatedCost })
      .rawResponse(data)
      .metadata(this.name, request.model, startTime)
      .build();
  }

  private async imageToImage(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { prompt, inputImage, negativePrompt, parameters = {} } = request;

    const validationError = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    const { buffer: imageBuffer, mimeType } = await mediaInputToBuffer(
      inputImage!
    );

    const style = (parameters.style as string) || 'realistic_image';
    const strength = (parameters.strength as number) ?? 0.5;

    const formData = new FormData();
    const blob = new Blob([imageBuffer as unknown as BlobPart], {
      type: mimeType,
    });
    formData.append('image', blob, `image.${mimeType.split('/')[1] || 'png'}`);
    formData.append('prompt', prompt || 'Transform this image');
    formData.append('strength', String(strength));
    formData.append('style', style);
    formData.append('model', 'recraftv3');
    formData.append('response_format', 'url');
    formData.append('n', String(parameters.numOutputs || 1));

    if (negativePrompt) formData.append('negative_prompt', negativePrompt);

    const response = await abortableFetch(`${this.baseUrl}/images/imageToImage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const errorText = await response.text();
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorText,
        request.model,
        startTime
      );
    }

    const data = (await response.json()) as {
      data: Array<{ url?: string; b64_json?: string }>;
    };

    const outputs: GeneratedOutput[] = (data.data || [])
      .filter(item => item.url || item.b64_json)
      .map(item =>
        OutputBuilder.image({ url: item.url, base64: item.b64_json })
      );

    if (outputs.length === 0) {
      return ResponseBuilder.emptyResponse(
        'edited image',
        this.name,
        request.model,
        startTime,
        data
      );
    }

    const numImages = (parameters.numOutputs as number) || 1;
    const estimatedCost = CostCalculator.forImages(0.04, numImages);

    return ResponseBuilder.success()
      .outputs(outputs)
      .usage({ units: numImages, estimatedCost })
      .rawResponse(data)
      .metadata(this.name, request.model, startTime)
      .build();
  }

  /**
   * Inpaint (`POST /images/inpaint`, recraftv3 only, $0.04 per raster image).
   * The image and mask are fitted to Recraft's limits first
   * (see recraft-inputs.ts).
   */
  private async inpaint(
    request: AIRequest,
    startTime: number,
    capability: 'inpaint' | 'outpaint' = 'inpaint'
  ): Promise<AIResponse> {
    const { prompt, inputImage, maskImage, negativePrompt, parameters = {} } =
      request;

    const imageValidation = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (imageValidation) return imageValidation;

    if (!maskImage) {
      return ResponseBuilder.missingInput(
        'mask image',
        capability,
        this.name,
        request.model,
        startTime
      );
    }

    const { buffer: imageBuffer } = await mediaInputToBuffer(inputImage!);
    const { buffer: maskBuffer } = await mediaInputToBuffer(maskImage);
    const image = await fitRecraftImage(imageBuffer);
    const mask = await binaryRecraftMask(maskBuffer, image.width, image.height);
    if (!mask) {
      return ResponseBuilder.validationError(
        'mask',
        'nothing is painted in the mask',
        this.name,
        request.model,
        startTime
      );
    }

    const formData = new FormData();
    this.appendImage(formData, 'image', image);
    formData.append(
      'mask',
      new Blob([mask as unknown as BlobPart], { type: 'image/png' }),
      'mask.png'
    );
    formData.append(
      'prompt',
      recraftPrompt(
        prompt,
        capability === 'outpaint'
          ? 'Extend the image naturally, matching its style and lighting'
          : 'Fill this region naturally'
      )
    );
    this.appendCommonToolFields(formData, parameters, negativePrompt);

    return this.postImageTool(
      '/images/inpaint',
      formData,
      request,
      startTime,
      capability === 'outpaint' ? 'recraft-outpaint' : 'recraft-inpaint',
      0.04
    );
  }

  /**
   * Outpaint (`POST /images/outpaint`, recraftv3 only, $0.04). Recraft has no
   * mask for outpaint, so a request that already carries a padded canvas and
   * a mask of the new area (the desktop app) is sent to inpaint instead.
   */
  private async outpaint(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    if (request.maskImage) return this.inpaint(request, startTime, 'outpaint');

    const { prompt, inputImage, negativePrompt, parameters = {} } = request;
    const imageValidation = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (imageValidation) return imageValidation;

    const plan = outpaintPlan(parameters);
    const { buffer: imageBuffer } = await mediaInputToBuffer(inputImage!);
    const image = await fitRecraftImage(imageBuffer, outpaintMaxSide(plan));
    const expand = outpaintExpand(plan, image.width, image.height);
    if (expand.left + expand.right + expand.top + expand.bottom === 0) {
      return ResponseBuilder.validationError(
        'outpaint',
        'the image is already at the largest size',
        this.name,
        request.model,
        startTime
      );
    }

    const formData = new FormData();
    this.appendImage(formData, 'image', image);
    formData.append(
      'prompt',
      recraftPrompt(
        prompt,
        'Extend the image naturally, matching its style and lighting'
      )
    );
    formData.append('expand_left', String(expand.left));
    formData.append('expand_right', String(expand.right));
    formData.append('expand_top', String(expand.top));
    formData.append('expand_bottom', String(expand.bottom));
    this.appendCommonToolFields(formData, parameters, negativePrompt);

    return this.postImageTool(
      '/images/outpaint',
      formData,
      request,
      startTime,
      'recraft-outpaint',
      0.04
    );
  }

  /**
   * Sky and background replacement (`POST /images/replaceBackground`,
   * recraftv3 only, $0.04). Recraft finds the background itself; it has no
   * separate foreground lighting prompt.
   */
  private async replaceBackground(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { inputImage, negativePrompt, parameters = {} } = request;
    const imageValidation = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (imageValidation) return imageValidation;

    const { buffer: imageBuffer } = await mediaInputToBuffer(inputImage!);
    const image = await fitRecraftImage(imageBuffer);

    const formData = new FormData();
    this.appendImage(formData, 'image', image);
    formData.append(
      'prompt',
      recraftPrompt(
        (parameters.backgroundPrompt as string) || request.prompt,
        'blue sky with white clouds, golden hour lighting'
      )
    );
    this.appendCommonToolFields(formData, parameters, negativePrompt);

    return this.postImageTool(
      '/images/replaceBackground',
      formData,
      request,
      startTime,
      'recraft-replace-background',
      0.04
    );
  }

  /**
   * Auto enhance (`POST /images/enhance`, $0.21). Recraft redraws the image
   * with V4.1 Pro; `subtle` keeps it closest to the original. Images with a
   * longest side above 2048 px are downscaled by Recraft first.
   */
  private async enhance(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { inputImage, parameters = {} } = request;
    const imageValidation = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (imageValidation) return imageValidation;

    const { buffer: imageBuffer } = await mediaInputToBuffer(inputImage!);
    const image = await fitRecraftImage(imageBuffer);

    const formData = new FormData();
    this.appendImage(formData, 'file', image);
    formData.append(
      'refinement',
      parameters.refinement === 'moderate' ? 'moderate' : 'subtle'
    );
    formData.append('response_format', 'url');

    const response = await abortableFetch(`${this.baseUrl}/images/enhance`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.credentials!.apiKey}` },
      body: formData,
    });
    if (!response.ok) {
      const errorText = await response.text();
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorText,
        request.model,
        startTime
      );
    }

    const data = (await response.json()) as {
      image?: { url?: string; b64_json?: string };
    };
    if (!data.image?.url && !data.image?.b64_json) {
      return ResponseBuilder.emptyResponse(
        'enhanced image',
        this.name,
        request.model,
        startTime,
        data
      );
    }

    return ResponseBuilder.success()
      .outputs([
        OutputBuilder.image({ url: data.image.url, base64: data.image.b64_json }),
      ])
      .usage({ units: 1, estimatedCost: 0.21 })
      .rawResponse(data)
      .metadata(this.name, 'recraft-enhance', startTime)
      .build();
  }

  private appendImage(
    formData: FormData,
    field: 'image' | 'file',
    image: RecraftImage
  ): void {
    formData.append(
      field,
      new Blob([image.buffer as unknown as BlobPart], { type: image.mimeType }),
      image.mimeType === 'image/png' ? 'image.png' : 'image.jpg'
    );
  }

  /**
   * Fields shared by inpaint, outpaint and replaceBackground. These tools run
   * only on recraftv3, whatever model the caller picked for generation.
   * `style` is sent only when a V3 style was asked for: without it Recraft
   * keeps the look of the source image.
   */
  private appendCommonToolFields(
    formData: FormData,
    parameters: Record<string, unknown>,
    negativePrompt: string | undefined
  ): void {
    formData.append('model', 'recraftv3');
    if (isRecraftV3RasterStyle(parameters.style)) {
      formData.append('style', parameters.style);
    }
    formData.append('n', '1');
    formData.append('response_format', 'url');
    formData.append('image_format', 'png');
    if (negativePrompt?.trim()) {
      formData.append('negative_prompt', recraftPrompt(negativePrompt, ''));
    }
  }

  /** POST a tool that answers `{ data: [{ url }] }`. */
  private async postImageTool(
    path: string,
    formData: FormData,
    request: AIRequest,
    startTime: number,
    reportedModel: string,
    costPerImage: number
  ): Promise<AIResponse> {
    const response = await abortableFetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.credentials!.apiKey}` },
      body: formData,
    });

    if (!response.ok) {
      const errorText = await response.text();
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorText,
        request.model,
        startTime
      );
    }

    const data = (await response.json()) as {
      data?: Array<{ url?: string; b64_json?: string }>;
    };
    const outputs: GeneratedOutput[] = (data.data || [])
      .filter(item => item.url || item.b64_json)
      .map(item => OutputBuilder.image({ url: item.url, base64: item.b64_json }));

    if (outputs.length === 0) {
      return ResponseBuilder.emptyResponse(
        'edited image',
        this.name,
        request.model,
        startTime,
        data
      );
    }

    return ResponseBuilder.success()
      .outputs(outputs)
      .usage({
        units: outputs.length,
        estimatedCost: CostCalculator.forImages(costPerImage, outputs.length),
      })
      .rawResponse(data)
      .metadata(this.name, reportedModel, startTime)
      .build();
  }

  private async imageUpscale(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { inputImage, parameters = {} } = request;

    const validationError = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    const { buffer: imageBuffer, mimeType } = await mediaInputToBuffer(
      inputImage!
    );

    // Determine upscale type: crisp (default) or creative
    const upscaleType = (parameters.upscaleType as string) || 'crisp';
    const endpoint =
      upscaleType === 'creative'
        ? '/images/creativeUpscale'
        : '/images/crispUpscale';

    const formData = new FormData();
    const blob = new Blob([imageBuffer as unknown as BlobPart], {
      type: mimeType,
    });
    formData.append('file', blob, `image.${mimeType.split('/')[1] || 'png'}`);
    formData.append('response_format', 'url');

    const response = await abortableFetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const errorText = await response.text();
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorText,
        request.model,
        startTime
      );
    }

    const data = (await response.json()) as {
      image: { url?: string; b64_json?: string };
    };

    if (!data.image?.url && !data.image?.b64_json) {
      return ResponseBuilder.emptyResponse(
        'upscaled image',
        this.name,
        request.model,
        startTime,
        data
      );
    }

    const outputs: GeneratedOutput[] = [
      OutputBuilder.image({ url: data.image.url, base64: data.image.b64_json }),
    ];

    const estimatedCost = upscaleType === 'creative' ? 0.04 : 0.02;

    return ResponseBuilder.success()
      .outputs(outputs)
      .usage({ units: 1, estimatedCost })
      .rawResponse(data)
      .metadata(this.name, request.model || 'recraft-upscale', startTime)
      .build();
  }

  private async removeBackground(
    request: AIRequest,
    startTime: number
  ): Promise<AIResponse> {
    const { inputImage } = request;

    const validationError = InputValidator.requireImage(
      request,
      this.name,
      startTime
    );
    if (validationError) return validationError;

    const { buffer: imageBuffer, mimeType } = await mediaInputToBuffer(
      inputImage!
    );

    const formData = new FormData();
    const blob = new Blob([imageBuffer as unknown as BlobPart], {
      type: mimeType,
    });
    formData.append('file', blob, `image.${mimeType.split('/')[1] || 'png'}`);
    formData.append('response_format', 'url');

    const response = await abortableFetch(`${this.baseUrl}/images/removeBackground`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.credentials!.apiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const errorText = await response.text();
      return ResponseBuilder.apiError(
        this.name,
        response.status,
        errorText,
        request.model,
        startTime
      );
    }

    const data = (await response.json()) as {
      image: { url?: string; b64_json?: string };
    };

    if (!data.image?.url && !data.image?.b64_json) {
      return ResponseBuilder.emptyResponse(
        'background removed image',
        this.name,
        request.model,
        startTime,
        data
      );
    }

    const outputs: GeneratedOutput[] = [
      OutputBuilder.image({ url: data.image.url, base64: data.image.b64_json }),
    ];

    return ResponseBuilder.success()
      .outputs(outputs)
      .usage({ units: 1, estimatedCost: 0.02 })
      .rawResponse(data)
      .metadata(
        this.name,
        request.model || 'recraft-remove-background',
        startTime
      )
      .build();
  }
}
