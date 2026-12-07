/**
 * Iris runtime type definitions — the vocabulary the execution engine and its
 * provider adapters reason about.
 *
 * Moved out of `core/server/src/modules/iris/core/iris.types.ts` so the engine
 * is server-independent. The five enum unions below mirror the Prisma enums of
 * the same name member-for-member, so a value of the Prisma type is freely
 * assignable to/from these (they are structurally identical string-literal
 * unions). The server re-exports everything here from its old `iris.types` path,
 * keeping all existing consumers working unchanged.
 *
 * ⚠️ If you add/rename a member of one of the Prisma `Iris*` enums in
 * `schema.prisma`, mirror the change here or the server typecheck will break.
 */

// ============================================================
// ENUM UNIONS (mirror of Prisma enums — see schema.prisma)
// ============================================================

export type IrisTriggerType =
  | 'MANUAL'
  | 'WEBHOOK'
  | 'SCHEDULE'
  | 'DIRECTORY_WATCH'
  | 'API'
  | 'FORM';

export type IrisNodeType =
  // Triggers
  | 'TRIGGER_MANUAL'
  | 'TRIGGER_WEBHOOK'
  | 'TRIGGER_SCHEDULE'
  | 'TRIGGER_DIRECTORY'
  | 'TRIGGER_EVENT'
  | 'TRIGGER_CHAT'
  | 'TRIGGER_FORM'
  | 'TRIGGER_EMAIL_RECEIVED'
  // Generators (AI)
  | 'GEN_TEXT_TO_TEXT'
  | 'GEN_TEXT_TO_IMAGE'
  | 'GEN_IMAGE_TO_IMAGE'
  | 'GEN_TEXT_TO_VIDEO'
  | 'GEN_IMAGE_TO_VIDEO'
  | 'GEN_TEXT_TO_SPEECH'
  | 'GEN_SPEECH_TO_TEXT'
  | 'GEN_TEXT_TO_MUSIC'
  | 'GEN_SOUND_EFFECT'
  | 'GEN_INPAINT'
  | 'GEN_OUTPAINT'
  | 'GEN_STYLE_TRANSFER'
  | 'GEN_FACE_SWAP'
  | 'GEN_VIDEO_SUBTITLE'
  | 'GEN_LIP_SYNC'
  // Analyzers
  | 'ANALYZE_IMAGE'
  | 'ANALYZE_VIDEO'
  | 'ANALYZE_AUDIO'
  | 'ANALYZE_TEXT'
  | 'ANALYZE_DOCUMENT'
  | 'DOC_LONG_CONTEXT'
  | 'AI_STRUCTURED_EXTRACT'
  | 'AI_CATEGORIZE'
  // Semantic gate (TypeSafe Jev)
  | 'AI_DECISION'
  // Editors
  | 'EDIT_IMAGE_UPSCALE'
  | 'EDIT_IMAGE_INPAINT'
  | 'EDIT_IMAGE_OUTPAINT'
  | 'EDIT_IMAGE_STYLE'
  | 'EDIT_IMAGE_FACE_SWAP'
  | 'EDIT_IMAGE_BG_REMOVE'
  | 'EDIT_IMAGE_CROP'
  | 'EDIT_IMAGE_FILTER'
  | 'EDIT_IMAGE_SKY_REPLACE'
  | 'EDIT_IMAGE_RELIGHT'
  | 'EDIT_IMAGE_AUTO_ENHANCE'
  | 'EDIT_VIDEO_TRIM'
  | 'EDIT_VIDEO_CROP'
  | 'EDIT_VIDEO_UPSCALE'
  | 'EDIT_VIDEO_INPAINT'
  | 'EDIT_AUDIO_TRIM'
  | 'EDIT_MASK_DEFINE'
  | 'EDIT_MOTION_CONTROL'
  | 'EDIT_AUDIO_SEPARATE'
  | 'EDIT_VIDEO_MERGE'
  | 'EDIT_VIDEO_OVERLAY'
  // Utilities
  | 'UTIL_DELAY'
  | 'UTIL_CONDITION'
  | 'UTIL_CONDITIONAL'
  | 'UTIL_LOOP'
  | 'UTIL_MERGE'
  | 'UTIL_SPLIT'
  | 'UTIL_TRANSFORM'
  | 'UTIL_FILE_SAVE'
  | 'UTIL_FILE_LOAD'
  | 'UTIL_HTTP_REQUEST'
  | 'UTIL_SCRIPT'
  | 'UTIL_VARIABLE_SET'
  | 'UTIL_VARIABLE_GET'
  | 'UTIL_TEMPLATE'
  | 'UTIL_ROUTER'
  | 'UTIL_FILTER'
  | 'UTIL_AGGREGATE'
  | 'UTIL_TRY_CATCH'
  | 'UTIL_SUB_WORKFLOW'
  | 'UTIL_REGEX'
  | 'UTIL_DATE'
  | 'UTIL_JSON_PATH'
  | 'DOC_GREP'
  // Phase 4: file & data processing
  | 'UTIL_FILE_EXTRACT'
  | 'UTIL_FILE_CONVERT'
  | 'UTIL_HTML_EXTRACT'
  // Phase 4: reliability & security
  | 'TRIGGER_ERROR'
  | 'UTIL_CRYPTO'
  // Web
  | 'WEB_SEARCH'
  | 'WEB_SCRAPER'
  | 'WEB_YOUTUBE_TRANSCRIPT'
  // Phase 4: credential-free data sources
  | 'WEB_RSS_READ'
  | 'SHEET_READ'
  // Output
  | 'OUTPUT_STORAGE'
  | 'OUTPUT_WEBHOOK'
  | 'OUTPUT_EMAIL'
  | 'OUTPUT_NOTIFICATION'
  | 'OUTPUT_SLACK_POST'
  | 'OUTPUT_SHEET_APPEND'
  // Phase 4: 발신 채널 확장
  | 'OUTPUT_DISCORD';

export type IrisExecutionStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMEOUT';

export type IrisNodeResultStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED'
  | 'CACHED';

export type IrisAssetType =
  | 'IMAGE'
  | 'VIDEO'
  | 'AUDIO'
  | 'TEXT'
  | 'DOCUMENT'
  | 'ARCHIVE'
  | 'OTHER';

// ============================================================
// UNIVERSAL API MANAGER TYPES
// ============================================================

/** Supported AI capabilities across all providers */
export type AICapability =
  | 'text-to-text'
  | 'text-to-image'
  | 'image-to-image'
  | 'image-to-video'
  | 'text-to-video'
  /** Mixed image/video/audio references composed into one clip (Seedance 2.5) */
  | 'reference-to-video'
  | 'text-to-speech'
  | 'speech-to-text'
  | 'text-to-music'
  /** Short sound effects from a text description (ElevenLabs Sound Effects) */
  | 'text-to-sound-effect'
  | 'image-upscale'
  | 'video-upscale'
  | 'inpaint'
  | 'video-inpaint'
  | 'outpaint'
  | 'style-transfer'
  | 'face-swap'
  | 'background-remove'
  | 'sky-replace'
  | 'relight'
  | 'image-enhance'
  | 'motion-control'
  | 'multi-angle'
  | 'image-analysis'
  | 'video-analysis'
  | 'audio-analysis'
  | 'document-analysis'
  /** Typed yes/no, choice or score decisions (TypeSafe Jev) */
  | 'decision';

/** Normalized input types */
export type MediaType = 'text' | 'image' | 'video' | 'audio' | 'document';

/** Provider identification */
export type ProviderName =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'xai'
  | 'perplexity'
  | 'deepseek'
  | 'runway'
  | 'kling'
  | 'luma'
  | 'elevenlabs'
  | 'replicate'
  | 'stability'
  | 'midjourney'
  | 'pika'
  | 'heygen'
  | 'deepgram'
  | 'fal'
  | 'byteplus'
  | 'unifically'
  | 'vivix'
  | 'ideogram'
  | 'recraft'
  | 'bfl'
  | 'suno'
  | 'typesafe';

// ============================================================
// API REQUEST/RESPONSE TYPES
// ============================================================

/** Unified request structure for all AI operations */
export interface AIRequest {
  /** Operation type */
  capability: AICapability;

  /** Model to use (provider-specific) */
  model: string;

  /** Text inputs */
  prompt?: string;
  negativePrompt?: string;
  systemPrompt?: string;

  /** Media inputs (URLs or base64) */
  inputImage?: MediaInput;
  inputImages?: MediaInput[];
  inputVideo?: MediaInput;
  /** Multiple video references — reference-to-video only */
  inputVideos?: MediaInput[];
  inputAudio?: MediaInput;
  /** Multiple audio references — reference-to-video only */
  inputAudios?: MediaInput[];
  maskImage?: MediaInput;

  /** Generation parameters */
  parameters?: GenerationParameters;

  /** Request metadata */
  metadata?: {
    userId: string;
    workflowId?: string;
    executionId?: string;
    nodeId?: string;
  };

  /**
   * Called once the provider accepted an asynchronous job, before polling.
   * Hosts store the task id so a restart can resume polling instead of
   * losing a job the provider already charges for.
   */
  onProviderTask?: (task: ProviderTaskRef) => void | Promise<void>;
}

/** A provider job that is still running (see `AIRequest.onProviderTask`). */
export interface ProviderTaskRef {
  provider: ProviderName;
  taskId: string;
  /** Iris model id the job was submitted for. */
  model: string;
}

/** Media input structure */
export interface MediaInput {
  type: 'url' | 'base64' | 'gcs';
  value: string;
  mimeType?: string;
  metadata?: Record<string, unknown>;
}

/** Common generation parameters */
export interface GenerationParameters {
  // Image parameters
  width?: number;
  height?: number;
  aspectRatio?: string;
  numOutputs?: number;
  seed?: number;
  guidanceScale?: number;
  steps?: number;
  sampler?: string;

  // Video parameters
  duration?: number; // seconds
  fps?: number;
  motionScore?: number; // 1-10 for video motion intensity

  // Audio parameters
  voice?: string;
  speed?: number;
  pitch?: number;
  stability?: number;
  similarity?: number;
  // Music (Suno) parameters
  title?: string;
  /** Explicit lyrics to be sung (custom mode). Distinct from the description. */
  lyrics?: string;
  instrumental?: boolean;
  negativeTags?: string;
  vocalGender?: string;

  // Text parameters
  maxTokens?: number;
  temperature?: number;
  topP?: number;

  // Style/quality
  style?: string;
  quality?: 'draft' | 'standard' | 'hd' | 'ultra';

  // Provider-specific (pass-through)
  [key: string]: unknown;
}

/** Unified response structure */
export interface AIResponse {
  /** Request success status */
  success: boolean;

  /** Generated outputs */
  outputs: GeneratedOutput[];

  /** Usage/billing information */
  usage: UsageInfo;

  /** Provider-specific raw response (for debugging) */
  rawResponse?: unknown;

  /** Error information */
  error?: {
    /** Our classification code (`IRIS_GEN_*`) once normalised; see generation-errors.ts. */
    code: string;
    /** User-facing English text once normalised (never the provider's own text). */
    message: string;
    retryable: boolean;
    retryAfter?: number; // seconds
    /** Adapter / provider code before normalisation (operators only). */
    providerCode?: string;
    /** Provider's own text (operators only). */
    providerMessage?: string;
    /** Provider HTTP status, when there was one. */
    providerStatus?: number;
    /** What the classifier found, e.g. `finishReason=IMAGE_SAFETY` (operators only). */
    reason?: string;
    /** Internal cause behind a generic code, e.g. `provider_quota` (operators only). */
    cause?: string;
  };

  /** Request metadata */
  metadata: {
    provider: ProviderName;
    model: string;
    requestId?: string;
    duration: number; // milliseconds
  };
}

/** Generated output (image, video, audio, text) */
export interface GeneratedOutput {
  type: MediaType;

  /** URL to access the generated content */
  url?: string;

  /** Base64-encoded content */
  base64?: string;

  /** Text output */
  text?: string;

  /** Output dimensions/duration */
  width?: number;
  height?: number;
  duration?: number; // seconds

  /** Additional metadata */
  metadata?: {
    seed?: number;
    format?: string;
    mimeType?: string;
    sizeBytes?: number;
    [key: string]: unknown;
  };
}

/** API usage tracking */
export interface UsageInfo {
  /** Token-based usage */
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /**
   * Prompt-cache tokens reported apart from `inputTokens` (Anthropic counts
   * cache reads / writes outside `input_tokens`). Billed at the cache rates.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;

  /** Time-based usage (video/audio) */
  durationSeconds?: number;

  /** Unit-based usage (images) */
  units?: number;

  /** Estimated cost (USD) */
  estimatedCost: number;

  /** Iris tokens consumed (from user's token balance) */
  tokensConsumed?: number;
}

// ============================================================
// PROVIDER ADAPTER INTERFACE
// ============================================================

/** Model information */
export interface ModelInfo {
  id: string;
  name: string;
  provider: ProviderName;
  capabilities: AICapability[];
  inputTypes: MediaType[];
  outputTypes: MediaType[];

  constraints?: {
    maxImageSize?: number;
    maxVideoDuration?: number;
    maxAudioDuration?: number;
    maxTokens?: number;
    supportedFormats?: string[];
    supportedAspectRatios?: string[];
    /** Specific durations supported by video models (in seconds) */
    supportedDurations?: number[];
    /** Supported target resolutions for video upscaling (e.g., "720p", "1080p", "4k") */
    supportedResolutions?: string[];
    /** Supported target FPS values for video upscaling */
    supportedFps?: number[];
  };

  pricing?: {
    unit: 'token' | 'second' | 'image' | 'video' | 'request';
    inputCost: number;
    outputCost: number;
    currency: 'USD';
  };

  defaultParameters?: GenerationParameters;
  isPreview?: boolean;

  /**
   * Set when the provider has announced the model's retirement. The entry
   * stays listed (and callable) until `sunsetAt` so existing integrations keep
   * working through the notice period; delete it once the date passes.
   */
  deprecated?: {
    /** ISO-8601 instant after which the provider stops serving the model. */
    sunsetAt: string;
    reason: string;
  };
}

/** Provider credentials */
export interface ProviderCredentials {
  apiKey?: string;
  accessToken?: string;
  refreshToken?: string;
  organizationId?: string;
  projectId?: string;
  custom?: Record<string, string>;
}

/** Validation issue detail */
export interface ValidationIssue {
  field: string;
  message: string;
  code: string;
}

/** Request validation result */
export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: string[];
}

/** Health check status */
export interface HealthStatus {
  healthy: boolean;
  latency?: number;
  message?: string;
  rateLimitRemaining?: number;
  rateLimitReset?: Date;
}

// ============================================================
// NODE EXECUTION TYPES
// ============================================================

/** Node execution context */
export interface NodeExecutionContext {
  /** Current execution */
  executionId: string;
  workflowId: string;
  userId: string;

  /** Node being executed */
  node: NodeDefinition;

  /** Input data from connected nodes */
  inputs: Record<string, unknown>;

  /** Workflow variables */
  variables: Record<string, unknown>;

  /** Previous node results (for referencing) */
  nodeResults: Map<string, NodeResult>;

  /** Storage context */
  storage: {
    defaultBucket: string;
    outputPath: string;
    resolvedPath: string;
  };

  /** Logging/debugging */
  log: (
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    data?: unknown
  ) => void;

  /** Progress reporting */
  reportProgress: (percent: number, message?: string) => void;

  /** Check if execution is cancelled */
  isCancelled: () => boolean;
}

/** Node definition (from registry) */
export interface NodeDefinition {
  type: IrisNodeType;
  nodeId: string;
  label: string;

  config: Record<string, unknown>;

  inputPorts: PortDefinition[];
  outputPorts: PortDefinition[];

  providerId?: string;
  modelId?: string;
}

/** Port definition */
export interface PortDefinition {
  id: string;
  label: string;
  type: MediaType | 'any' | 'trigger';
  required?: boolean;
  multiple?: boolean;
}

/** Node execution result */
export interface NodeResult {
  nodeId: string;
  /** `cached` = reused from the node result cache (no execution, no billing). */
  status: 'completed' | 'failed' | 'skipped' | 'cached';

  outputs: Record<string, unknown>;
  assets: AssetReference[];

  usage?: UsageInfo;
  duration: number;

  error?: {
    message: string;
    code: string;
    stack?: string;
    /** Required tokens for INSUFFICIENT_TOKENS error */
    requiredTokens?: number;
    /** Remaining tokens for INSUFFICIENT_TOKENS error */
    remainingTokens?: number;
    /** Generation failures (`IRIS_GEN_*` code): whether a rerun can succeed. */
    retryable?: boolean;
    /** Generation failures: provider's own code / text / reason (operators only). */
    providerCode?: string;
    providerMessage?: string;
    reason?: string;
    cause?: string;
    provider?: string;
  };
}

/** Reference to a stored asset */
export interface AssetReference {
  id: string;
  type: IrisAssetType;
  /** URL to the asset (http/https or data URL) */
  url?: string;
  /** Base64 encoded asset data */
  base64?: string;
  path: string;
  storagePath?: string;
  metadata?: Record<string, unknown>;
}

// ============================================================
// WORKFLOW EXECUTION TYPES
// ============================================================

/** Workflow execution options */
export interface ExecutionOptions {
  /** Input variables */
  inputs?: Record<string, unknown>;

  /** Trigger context */
  trigger?: {
    type: 'manual' | 'webhook' | 'schedule' | 'directory' | 'api' | 'form' | 'error';
    data?: unknown;
  };

  /** Execution mode */
  mode?: 'full' | 'test' | 'dry-run';

  /** 기존 필드. `forceNodeIds=[startNodeId]` 와 같게 재해석한다(호환용).
   *  The whole graph runs; upstream nodes come from the cache when possible. */
  startNodeId?: string;

  /** 기존 필드. 이 노드의 조상만 실행한다("여기까지 실행"), 나머지는 SKIPPED. */
  endNodeId?: string;

  /** 기본 true. false 면 읽기만 끄고 쓰기는 한다("캐시 무시하고 전체 실행"). */
  useCache?: boolean;

  /** 이 노드들은 캐시를 읽지 않고 실행한다("여기부터 다시 실행"). */
  forceNodeIds?: string[];

  /** Timeout in milliseconds */
  timeout?: number;

  /** Batch job reference */
  batchJobId?: string;
  batchRowNumber?: number;

  /**
   * Run this document instead of the stored graph ("run what is on screen",
   * 04-workflow-editor.md 3.7). The stored workflow still supplies the name,
   * owner and output settings. Any saved version is accepted (it goes through
   * `migrateWorkflowDoc`). Hosts whose store maps node ids to database rows
   * must only pass nodes the store knows.
   */
  doc?: unknown;
}

/** Execution state (in-memory during execution) */
export interface ExecutionState {
  id: string;
  workflowId: string;
  /** Owner of the run — set by the engine at execute() time so failure
   *  events can carry it without a store round-trip. */
  userId?: string;
  /** True once `execution:failed` has been emitted for this run — guards
   *  against a second emit when finalizeExecution throws after the failed
   *  branch already fired the event. */
  failedEmitted?: boolean;
  status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled';

  /** Current node being executed */
  currentNodeId?: string;

  /** Aborted by `cancel()` and the run timeout; reaches provider calls through
   *  the run's abort scope (`abort-scope.ts`). */
  abortController?: AbortController;

  /** sha256 of the graph that ran (`workflowDocGraphJson`). */
  docHash?: string;

  /** Completed nodes */
  completedNodes: Set<string>;

  /** Node results */
  nodeResults: Map<string, NodeResult>;

  /** Resolved variables */
  variables: Map<string, unknown>;

  /** Collected assets */
  assets: AssetReference[];

  /** Error info */
  error?: {
    nodeId: string;
    message: string;
    code: string;
  };

  /** Timing */
  startTime: number;
  endTime?: number;

  /** Resource usage */
  totalTokens: number;
  totalCost: number;
}

// ============================================================
// GRAPH TRAVERSAL TYPES
// ============================================================

/** Workflow graph structure */
export interface WorkflowGraph {
  nodes: Map<string, GraphNode>;
  edges: GraphEdge[];

  /** Pre-computed traversal info */
  entryNodes: string[]; // Nodes with no inputs
  exitNodes: string[]; // Nodes with no outputs
  topologicalOrder: string[];

  /** Edges `buildGraph` could not place because an endpoint node is missing
   *  (kept for warnings; they never carry data). */
  droppedEdges?: string[];
}

/** Graph node */
export interface GraphNode {
  id: string;
  type: IrisNodeType;
  config: Record<string, unknown>;

  /** Connected nodes */
  inputs: Map<string, { nodeId: string; portId: string }>;
  outputs: Map<string, { nodeId: string; portId: string }[]>;

  /** Computed properties */
  depth: number; // Distance from entry
  dependencies: Set<string>; // Nodes that must complete first
}

/** Graph edge */
export interface GraphEdge {
  id: string;
  source: { nodeId: string; portId: string };
  target: { nodeId: string; portId: string };
}

// ============================================================
// BATCH PROCESSING TYPES
// ============================================================

/** Parsed row from Excel/CSV */
export interface ParsedRow {
  rowNumber: number;
  data: Record<string, unknown>;
  variables: Record<string, unknown>;
}

/** Batch job options */
export interface BatchJobOptions {
  workflowId: string;
  userId: string;
  name: string;
  description?: string;
  fileUrl: string;
  fileName: string;
  fileType: 'xlsx' | 'csv' | 'json';
  columnMapping: Record<string, string>;
  concurrency?: number;
  stopOnError?: boolean;
  retryFailedRows?: boolean;
  maxRetries?: number;
  notifyOnComplete?: boolean;
  notifyWebhook?: string;
  notifyEmail?: string;
}

/** Parse options for file parsers */
export interface ParseOptions {
  limit?: number;
  sheetIndex?: number;
  hasHeader?: boolean;
}

// ============================================================
// STORAGE TYPES
// ============================================================

/** Path resolution context */
export interface PathContext {
  userId?: string;
  workflowId?: string;
  workflowName?: string;
  executionId?: string;
  nodeId?: string;
  date?: string;
  timestamp?: number;
  batchJobId?: string;
  rowNumber?: number;
  assetType?: string;
  custom?: Record<string, string>;
}

// ============================================================
// EDITOR TYPES
// ============================================================

/** Mask definition for image editing */
export interface MaskDefinition {
  id: string;
  type: 'protect' | 'edit';
  data: string; // Base64 encoded mask image
  label?: string;
}

/** Editor operation */
export interface EditorOperation {
  type: string;
  prompt?: string;
  parameters: Record<string, unknown>;
  maskId?: string;
}
