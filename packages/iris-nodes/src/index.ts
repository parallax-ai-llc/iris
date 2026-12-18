// Public surface for the iris-nodes package — single source of truth for
// workflow node definitions across iris/, iris-desktop/, server/, llm/, sdk/.

export type {
  NodeCategory,
  PortType,
  PortDefinition,
  ConfigFieldType,
  ConfigFieldDefinition,
  HeaderEntry,
  NodeDefinition,
} from './types.js';

export {
  ASPECT_RATIO_OPTIONS,
  CAMERA_ANGLE_OPTIONS,
  TTS_VOICE_OPTIONS,
  VOICE_OPTIONS,
  getVoicesForProvider,
} from './constants.js';

// Triggers
export {
  TRIGGER_MANUAL,
  TRIGGER_SCHEDULE,
  TRIGGER_WEBHOOK,
  TRIGGER_EVENT,
  TRIGGER_DIRECTORY,
  // Phase 3: 진입점 다양화
  TRIGGER_CHAT,
  TRIGGER_FORM,
  TRIGGER_EMAIL_RECEIVED,
  // Phase 4: reliability
  TRIGGER_ERROR,
} from './nodes/trigger.js';

// Generators
export {
  GEN_TEXT_TO_TEXT,
  GEN_TEXT_TO_IMAGE,
  GEN_IMAGE_TO_IMAGE,
  GEN_TEXT_TO_VIDEO,
  GEN_IMAGE_TO_VIDEO,
  GEN_TEXT_TO_SPEECH,
  GEN_SPEECH_TO_TEXT,
  GEN_VIDEO_SUBTITLE,
  GEN_TEXT_TO_MUSIC,
  GEN_SOUND_EFFECT,
  GEN_INPAINT,
  GEN_OUTPAINT,
  GEN_STYLE_TRANSFER,
  GEN_FACE_SWAP,
  // Phase 3: 미디어 생성 보강
  GEN_LIP_SYNC,
} from './nodes/generator.js';

// Analyzers
export {
  ANALYZE_IMAGE,
  ANALYZE_VIDEO,
  ANALYZE_TEXT,
  ANALYZE_AUDIO,
  ANALYZE_DOCUMENT,
  // Phase 2: RAG 대안 + 구조화 LLM 호출
  DOC_LONG_CONTEXT,
  AI_STRUCTURED_EXTRACT,
  AI_CATEGORIZE,
} from './nodes/analyzer.js';

// Editors
export {
  EDIT_MOTION_CONTROL,
  EDIT_IMAGE_UPSCALE,
  EDIT_IMAGE_INPAINT,
  EDIT_IMAGE_OUTPAINT,
  EDIT_IMAGE_STYLE,
  EDIT_IMAGE_FACE_SWAP,
  EDIT_IMAGE_BG_REMOVE,
  EDIT_VIDEO_UPSCALE,
  EDIT_VIDEO_INPAINT,
  EDIT_IMAGE_SKY_REPLACE,
  EDIT_IMAGE_RELIGHT,
  EDIT_IMAGE_AUTO_ENHANCE,
  EDIT_IMAGE_CROP,
  EDIT_IMAGE_FILTER,
  EDIT_VIDEO_TRIM,
  EDIT_VIDEO_CROP,
  EDIT_AUDIO_TRIM,
  EDIT_MASK_DEFINE,
  // Phase 3: 미디어 보강
  EDIT_AUDIO_SEPARATE,
  EDIT_VIDEO_MERGE,
  EDIT_VIDEO_OVERLAY,
} from './nodes/editor.js';

// Utilities
export {
  UTIL_DELAY,
  UTIL_CONDITION,
  UTIL_LOOP,
  UTIL_MERGE,
  UTIL_SPLIT,
  UTIL_TRANSFORM,
  UTIL_HTTP_REQUEST,
  UTIL_SCRIPT,
  UTIL_CONDITIONAL,
  UTIL_FILE_SAVE,
  UTIL_FILE_LOAD,
  UTIL_VARIABLE_SET,
  UTIL_VARIABLE_GET,
  UTIL_TEMPLATE,
  // Phase 1 flow control
  UTIL_ROUTER,
  UTIL_FILTER,
  UTIL_AGGREGATE,
  UTIL_TRY_CATCH,
  UTIL_SUB_WORKFLOW,
  // Phase 1 data formatters
  UTIL_REGEX,
  UTIL_DATE,
  UTIL_JSON_PATH,
  // Phase 2
  DOC_GREP,
  // Phase 4: file & data processing
  UTIL_FILE_EXTRACT,
  UTIL_FILE_CONVERT,
  UTIL_HTML_EXTRACT,
  // Phase 4: reliability & security
  UTIL_CRYPTO,
  // Semantic gate (TypeSafe Jev)
  AI_DECISION,
} from './nodes/utility.js';

// Web data collection (Phase 1+)
export {
  WEB_SEARCH,
  // Phase 2
  WEB_SCRAPER,
  WEB_YOUTUBE_TRANSCRIPT,
  // Phase 4: credential-free data sources
  WEB_RSS_READ,
  SHEET_READ,
} from './nodes/web.js';

// Outputs
export {
  OUTPUT_STORAGE,
  OUTPUT_WEBHOOK,
  OUTPUT_EMAIL,
  OUTPUT_NOTIFICATION,
  // Phase 3: 통합 출력 확장
  OUTPUT_SLACK_POST,
  OUTPUT_SHEET_APPEND,
  // Phase 4: 발신 채널 확장
  OUTPUT_DISCORD,
} from './nodes/output.js';

export { NODE_DEFINITIONS, getNodeDefinition } from './catalog.js';

// Re-export prompt helpers so consumers can import from the main entry,
// avoiding subpath-export resolution issues in tsconfigs that aren't
// set to moduleResolution: 'node16' | 'nodenext' | 'bundler'.
export {
  renderNodePromptSection,
  renderNodePromptSections,
  renderAllMigratedNodePrompts,
  renderCategorizedNodePrompts,
  renderWorkflowPatterns,
} from './prompt.js';

export {
  DECISION_RESERVED_PORTS,
  parseDecisionOptions,
  parseScoreLevels,
  parseRouterRoutes,
  getDynamicOutputPorts,
} from './dynamic-ports.js';
export type { DecisionOption, RouterRoute } from './dynamic-ports.js';

export { buildSnapshot } from './snapshot.js';
export type {
  Snapshot,
  SnapshotNode,
  SnapshotPort,
  SnapshotConfigField,
} from './snapshot.js';

// Node billing rules (shared by the editor estimate and the engine's
// balance check / charge).
export {
  BILLING_MARKUP_MULTIPLIER,
  IRIS_MARKUP_MULTIPLIER,
  BILLING_TOKENS_PER_USD,
  BILLING_DEFAULT_SECONDS,
  BILLING_DEFAULT_TEXT_LENGTH,
  usdToBillingTokens,
  findBillingChatPrice,
  llmUsageUsd,
  computeNodeBillingTokens,
  IRIS_DEFAULT_NODE_MODELS,
  VIDEO_SUBTITLE_DEFAULT_MODEL,
  AGENT_MODE_DEFAULT_MODEL,
  VIDEO_EDIT_BILLING_MODELS,
  MOTION_CONTROL_BILLING_MODELS,
  resolveMotionControlBillingModel,
  AI_IMAGE_EDITOR_NODE_TYPES,
  AI_VIDEO_EDITOR_NODE_TYPES,
  AI_AUDIO_EDITOR_NODE_TYPES,
  isAIEditorNodeType,
  IMAGE_EDIT_FIXED_BILLING_MODELS,
  RETIRED_IMAGE_PROVIDERS,
  IMAGE_EDITOR_NODE_DEFAULTS,
  resolveImageNodeRoute,
  LLM_USAGE_NODE_TYPES,
  LIP_SYNC_MODELS,
  resolveLipSyncModel,
  AUDIO_SEPARATE_BILLING_MODEL,
  SOUND_EFFECT_BILLING_MODELS,
  resolveSoundEffectModel,
  resolveSoundEffectSeconds,
  pickNodeConfigField,
  toPositiveSeconds,
  resolveRequestedDurationSeconds,
  resolveNodeBillingPlan,
  nodeBillingParams,
} from './billing.js';
export type {
  ImageNodeRoute,
  BillingModelPrice,
  BillingChatPrice,
  LlmTokenUsage,
  NodeBillingPrices,
  NodeBillingParams,
  NodeBillingKind,
  NodeBillingPlan,
} from './billing.js';

// Workflow document v2 + connection rules + semantic checks (shared by the
// editors, the engine and the hosts; 04-workflow-editor.md 3.1~3.3).
export {
  WORKFLOW_DOC_SCHEMA_VERSION,
  edgeIdFor,
  migrateWorkflowDoc,
  migrateWorkflowDocWithReport,
  normalizeWorkflowDoc,
  workflowDocGraphJson,
  workflowDocToRows,
} from './workflow-doc.js';
export type {
  DocInputConfig,
  DocOutputConfig,
  DocNodeConfig,
  DocNode,
  DocEdge,
  WorkflowDoc,
  MigrationChange,
  MigrationResult,
  WorkflowNodeRow,
  WorkflowEdgeRow,
} from './workflow-doc.js';
export {
  PORT_TYPE_COMPATIBILITY,
  isPortTypeCompatible,
  resolvePorts,
  canConnect,
  checkGraph,
  orphanEdgeIds,
  diffDynamicOutputs,
} from './connect.js';
export type {
  NodeDefinitionLookup,
  ResolvedPorts,
  ConnectionRequest,
  ConnectReason,
  ConnectResult,
  GraphIssueCode,
  GraphIssue,
  PortRename,
} from './connect.js';
export {
  DEFAULT_MAX_LOOP_ITERATIONS_TOTAL,
  PROVIDER_REQUIRED_NODE_TYPES,
  validateWorkflowSemantics,
} from './validate-semantics.js';
export type {
  SemanticIssueCode,
  SemanticIssue,
  SemanticValidationOptions,
} from './validate-semantics.js';

// Reference inputs of video generation (Text to Video reference ports, which
// inputs the editor shows, provider fees per reference).
export {
  VIDEO_REFERENCE_PORT_COUNTS,
  videoReferencePortName,
  collectVideoReferenceInputs,
  visibleInputPorts,
  referenceSurchargeUsd,
} from './video-references.js';
export type {
  VideoReferenceKind,
  ReferencePricing,
  ReferenceUsage,
} from './video-references.js';
