// iris/-local adapter over the shared `iris-nodes` package.
//
// The canonical node catalog (types, configs, ports) lives in
// `packages/iris-nodes/`. This file:
//   1. Re-exports types from iris-nodes for downstream consumers.
//   2. Adds iris/-specific concerns: Lucide icons, provider/model dropdowns,
//      category color theme, and the active subset of nodes shown in the
//      web app's NodePalette.
//
// To add a node to the web picker, just append its type to ENABLED_NODE_TYPES
// after defining it in `packages/iris-nodes/src/nodes/`.

import {
  Zap,
  Clock,
  Webhook,
  Bell,
  MessageSquare,
  Image,
  Video,
  Mic,
  FileText,
  Eye,
  Headphones,
  FileSearch,
  CircleArrowUp as ArrowUpCircle,
  Paintbrush,
  Expand,
  Palette,
  User,
  Eraser,
  Film,
  Layers,
  AudioLines as AudioWaveform,
  Timer,
  GitBranch,
  Repeat,
  Merge,
  Scissors,
  RefreshCw,
  Globe,
  Code,
  HardDrive,
  Mail,
  BellRing,
  Move,
  Music,
  Captions,
  Folder,
  Sun,
  Lightbulb,
  Crop,
  SlidersHorizontal,
  Variable,
  FileOutput,
  FileInput,
  Filter,
  Network,
  Combine,
  ShieldAlert,
  Workflow,
  Regex,
  CalendarClock,
  Braces,
  Search,
  BookOpen,
  TextSearch,
  Tags,
  Youtube,
  MessageCircle,
  ClipboardList,
  Inbox,
  AudioLines,
  UserVoice as Speech,
  MessageSquareText,
  Table as Sheet,
  FileSpreadsheet,
  CodeXml,
  Rss,
  MessagesSquare,
  TriangleAlert,
  KeyRound,
  Volume as Volume2,
  type IconComponent,
} from '@parallax-ai/icons/react';
import {
  NODE_DEFINITIONS as SHARED_NODE_DEFINITIONS,
  getVoicesForProvider as sharedGetVoicesForProvider,
  type NodeDefinition as SharedNodeDefinition,
  type NodeCategory as SharedNodeCategory,
  type PortDefinition as SharedPortDefinition,
  type ConfigFieldDefinition as SharedConfigFieldDefinition,
} from 'iris-nodes';

// Re-export shared types so existing imports keep working.
export type {
  HeaderEntry,
  PortType,
  ConfigFieldType,
} from 'iris-nodes';
export type NodeCategory = SharedNodeCategory;
export type PortDefinition = SharedPortDefinition;
export type ConfigFieldDefinition = SharedConfigFieldDefinition;

// iris/-local NodeDefinition uses a Lucide component instead of an icon name.
export interface NodeDefinition extends Omit<SharedNodeDefinition, 'iconName'> {
  icon: IconComponent;
}

// Map iconName → Lucide component. Add entries here when introducing nodes
// whose iconName isn't yet mapped.
const ICON_MAP: Record<string, IconComponent> = {
  Zap, Clock, Webhook, Bell, MessageSquare, Image, Video, Mic, FileText,
  Eye, Headphones, FileSearch, ArrowUpCircle, Paintbrush, Expand, Palette,
  User, Eraser, Film, Layers, AudioWaveform, Timer, GitBranch, Repeat,
  Merge, Scissors, RefreshCw, Globe, Code, HardDrive, Mail, BellRing, Move,
  Music, Captions, Folder, Sun, Lightbulb, Crop, SlidersHorizontal,
  Variable, FileOutput, FileInput,
  // Phase 1 flow control + data formatter icons
  Filter, Network, Combine, ShieldAlert, Workflow, Regex, CalendarClock, Braces,
  // Phase 2 — WEB / doc / structured-extract / categorize icons
  Search, BookOpen, TextSearch, Tags, Youtube,
  // Phase 3 — new triggers / media-edit / outputs
  MessageCircle, ClipboardList, Inbox, AudioLines, Speech, MessageSquareText, Sheet,
  // Phase 4 — file & data processing + credential-free sources + outputs
  FileSpreadsheet, CodeXml, Rss, MessagesSquare,
  // Phase 4 — reliability & security
  TriangleAlert, KeyRound,
  // Sound effects (ElevenLabs)
  Volume2,
};

function withIcon(shared: SharedNodeDefinition): NodeDefinition {
  const { iconName, ...rest } = shared;
  const icon = ICON_MAP[iconName] ?? RefreshCw;
  return { ...rest, icon };
}

// Category colors (theme hint, not the rendered color)
export const CATEGORY_COLORS: Record<NodeCategory, string> = {
  TRIGGER: 'green',
  GENERATOR: 'purple',
  ANALYZER: 'blue',
  EDITOR: 'orange',
  UTILITY: 'gray',
  WEB: 'indigo',
  OUTPUT: 'teal',
};

export const CATEGORY_ICONS: Record<NodeCategory, IconComponent> = {
  TRIGGER: Zap,
  GENERATOR: Image,
  ANALYZER: Eye,
  EDITOR: Paintbrush,
  UTILITY: RefreshCw,
  WEB: Globe,
  OUTPUT: HardDrive,
};

// ─── iris/-local provider & model catalog ────────────────────────────────────
// (Not in iris-nodes because each consumer may show different available
// providers depending on its env keys / billing.)

export const PROVIDER_OPTIONS = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'google', label: 'Google AI' },
  { value: 'xai', label: 'xAI (Grok)' },
  { value: 'recraft', label: 'Recraft' },
  { value: 'bfl', label: 'Black Forest Labs' },
  { value: 'ideogram', label: 'Ideogram' },
  { value: 'runway', label: 'Runway ML' },
  { value: 'kling', label: 'Kling AI' },
  { value: 'fal', label: 'Fal.ai' },
  { value: 'unifically', label: 'Unifically' },
  { value: 'vivix', label: 'Vivix' },
  { value: 'replicate', label: 'Replicate' },
  { value: 'elevenlabs', label: 'ElevenLabs' },
  { value: 'suno', label: 'Suno AI' },
  { value: 'typesafe', label: 'TypeSafe (Jev)' },
];

// Every entry here must be callable by the engine adapter for that provider
// (packages/iris-engine/src/providers). Retired or deprecated provider models
// are removed rather than kept "for old workflows": a saved workflow keeps its
// model id in the node config and still runs while the provider serves it.
// Last checked against the providers' model and deprecation pages: 2026-10-07
// (Stability removed 2026-12-18).
export const MODEL_OPTIONS: Record<string, Record<string, Array<{ value: string; label: string }>>> = {
  // AI_DECISION — decision-only model; not in the agents store, so the
  // selector falls back to this static list.
  'decision': {
    typesafe: [{ value: 'jev-latest', label: 'Jev (latest)' }],
  },
  'text-to-text': {
    openai: [
      { value: 'gpt-6-astra', label: 'GPT-6 Astra' },
      { value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
      { value: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { value: 'gpt-5.2', label: 'GPT-5.2' },
      { value: 'gpt-4o', label: 'GPT-4o' },
      { value: 'gpt-4o-mini', label: 'GPT-4o Mini' },
    ],
    anthropic: [
      { value: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
      { value: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
      { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { value: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
    ],
    google: [
      { value: 'gemini-helium', label: 'Gemini Helium' },
      { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { value: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (Preview)' },
      { value: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
    ],
    xai: [
      { value: 'grok-4.7', label: 'Grok 4.7' },
      { value: 'grok-4.3', label: 'Grok 4.3' },
    ],
  },
  'text-to-image': {
    openai: [
      { value: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst' },
      { value: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare' },
      { value: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst' },
      { value: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare' },
      { value: 'gpt-image-2', label: 'GPT Image 2' },
    ],
    google: [
      { value: 'gemini-nano-banana-3', label: 'Nano Banana 3' },
      { value: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1' },
      { value: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image' },
      { value: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image' },
    ],
    xai: [
      { value: 'grok-imagine-image-2.0', label: 'Grok Imagine Image 2.0' },
    ],
    bfl: [
      { value: 'flux-3.1-image', label: 'FLUX 3.1 Image' },
    ],
    ideogram: [
      { value: 'ideogram-4.6', label: 'Ideogram 4.6' },
    ],
    // Stability's image API answers 410 since 2026-12-17; its models were
    // removed and saved Stability nodes run on Recraft (iris-nodes billing.ts).
    recraft: [
      { value: 'recraftv4_1', label: 'Recraft V4.1' },
      { value: 'recraftv4_1_flash', label: 'Recraft V4.1 Flash' },
      { value: 'recraftv3', label: 'Recraft V3' },
    ],
    // fal endpoint ids — the adapter POSTs to https://fal.run/<id>.
    fal: [
      { value: 'fal-ai/flux-2-pro', label: 'FLUX.2 [pro]' },
      { value: 'fal-ai/flux-2', label: 'FLUX.2 [dev]' },
      { value: 'fal-ai/flux/schnell', label: 'FLUX.1 [schnell]' },
    ],
    // Replicate official models (runnable without a version id).
    replicate: [
      { value: 'black-forest-labs/flux-2-pro', label: 'FLUX.2 [pro]' },
      { value: 'black-forest-labs/flux-schnell', label: 'FLUX.1 [schnell]' },
    ],
  },
  'image-to-image': {
    openai: [
      { value: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst' },
      { value: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare' },
      { value: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst' },
      { value: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare' },
    ],
    google: [
      { value: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image' },
      { value: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image' },
    ],
    bfl: [
      { value: 'flux-3.1-image', label: 'FLUX 3.1 Image' },
    ],
    ideogram: [
      { value: 'ideogram-4.6', label: 'Ideogram 4.6' },
    ],
    recraft: [
      { value: 'recraftv3', label: 'Recraft V3' },
    ],
    fal: [
      { value: 'fal-ai/flux/schnell/redux', label: 'FLUX.1 [schnell] Redux' },
    ],
  },
  'inpaint': {
    google: [
      { value: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image' },
      { value: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image' },
    ],
    recraft: [
      { value: 'recraft-inpaint', label: 'Recraft V3 Inpaint' },
    ],
    replicate: [
      { value: 'black-forest-labs/flux-fill-pro', label: 'FLUX.1 Fill [pro]' },
    ],
  },
  'text-to-video': {
    // Kling runs through Replicate (see mapKlingModelToReplicate), Kling 3.0
    // through fal (KLING_FAL_MODELS).
    kling: [
      { value: 'kling-4.0', label: 'Kling 4.0' },
      { value: 'kling-3.0', label: 'Kling 3.0' },
      { value: 'kling-2.6', label: 'Kling 2.6' },
      { value: 'kling-2.5-turbo', label: 'Kling 2.5 Turbo Pro' },
      { value: 'kling-2.1', label: 'Kling 2.1' },
      { value: 'kling-2.0', label: 'Kling 2.0' },
    ],
    google: [
      { value: 'gemini-omni-1.2-flash', label: 'Gemini Omni 1.2 Flash' },
      { value: 'veo-3.1-generate-001', label: 'Veo 3.1' },
    ],
    fal: [
      { value: 'seedance-2.5', label: 'Seedance 2.5' },
    ],
    unifically: [
      { value: 'magi-2', label: 'MAGI-2' },
    ],
    vivix: [
      { value: 'vivix-w1.2-720p', label: 'Vivix W1.2 720p' },
      { value: 'vivix-w1.2-1080p', label: 'Vivix W1.2 1080p' },
      { value: 'vivix-w1.2-1440p', label: 'Vivix W1.2 2K' },
    ],
  },
  'image-to-video': {
    google: [
      { value: 'gemini-omni-1.2-flash', label: 'Gemini Omni 1.2 Flash' },
    ],
    kling: [
      { value: 'kling-4.0', label: 'Kling 4.0' },
      { value: 'kling-3.0', label: 'Kling 3.0' },
      { value: 'kling-2.6', label: 'Kling 2.6' },
      { value: 'kling-2.5-turbo', label: 'Kling 2.5 Turbo Pro' },
      { value: 'kling-2.1', label: 'Kling 2.1' },
      { value: 'kling-2.0', label: 'Kling 2.0' },
    ],
    unifically: [
      { value: 'magi-2', label: 'MAGI-2' },
    ],
    vivix: [
      { value: 'vivix-w1.2-720p', label: 'Vivix W1.2 720p' },
      { value: 'vivix-w1.2-1080p', label: 'Vivix W1.2 1080p' },
      { value: 'vivix-w1.2-1440p', label: 'Vivix W1.2 2K' },
    ],
  },
  'text-to-speech': {
    elevenlabs: [
      { value: 'eleven_v4', label: 'Eleven v4' },
      { value: 'eleven_v4_turbo', label: 'Eleven v4 Turbo' },
      { value: 'eleven_multilingual_v2', label: 'Multilingual v2' },
      { value: 'eleven_v3', label: 'Eleven v3' },
      { value: 'eleven_flash_v2_5', label: 'Flash v2.5' },
    ],
    google: [
      { value: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash TTS' },
      { value: 'gemini-3.8-flash-lite-tts', label: 'Gemini 3.8 Flash-Lite TTS' },
    ],
  },
  'speech-to-text': {
    openai: [
      { value: 'gpt-transcribe', label: 'GPT Transcribe' },
    ],
    google: [
      { value: 'chirp', label: 'Chirp' },
    ],
    elevenlabs: [
      { value: 'scribe_v2', label: 'Scribe v2' },
    ],
  },
  'motion-control': {
    replicate: [
      { value: 'kwaivgi/kling-v2.6-motion-control', label: 'Kling 2.6 Motion Control' },
    ],
  },
  'video-upscale': {
    replicate: [
      { value: 'topazlabs/video-upscale', label: 'Topaz Video Upscale' },
    ],
  },
  'video-inpaint': {
    replicate: [
      { value: 'jd7h/propainter', label: 'ProPainter (Object Removal)' },
      { value: 'ayushunleashed/minimax-remover', label: 'MiniMax Remover (Fast)' },
    ],
  },
  'text-to-music': {
    suno: [
      { value: 'suno-v6', label: 'Suno V6' },
      { value: 'suno-v6-wild', label: 'Suno V6 Wild' },
      { value: 'suno-v6-mini', label: 'Suno V6 Mini' },
    ],
  },
  'text-to-sound-effect': {
    elevenlabs: [
      { value: 'eleven_text_to_sound_v2', label: 'Sound Effects v2' },
      { value: 'eleven_text_to_sound_v3', label: 'Sound Effects v3' },
    ],
  },
};

export function getModelsForProvider(capability: string, provider: string): Array<{ value: string; label: string }> {
  return MODEL_OPTIONS[capability]?.[provider] ?? [];
}

export function getProvidersForCapability(capability: string): Array<{ value: string; label: string }> {
  const providers = MODEL_OPTIONS[capability];
  if (!providers) return PROVIDER_OPTIONS;
  return PROVIDER_OPTIONS.filter((p) => providers[p.value] !== undefined);
}

// Voice helper re-exported from iris-nodes
export const getVoicesForProvider = sharedGetVoicesForProvider;

// ─── Active node catalog for the web app ────────────────────────────────────
// Subset of iris-nodes shown in the iris/ NodePalette. To toggle a node on
// or off in the web app, edit this list — definitions stay in iris-nodes.

const ENABLED_NODE_TYPES: readonly string[] = [
  // Triggers
  'TRIGGER_MANUAL',
  'TRIGGER_SCHEDULE',
  'TRIGGER_WEBHOOK',
  // Phase 3 — new entry points
  'TRIGGER_FORM',
  // Phase 4 — error handler (서버 execution:failed 디스패치)
  'TRIGGER_ERROR',
  // 'TRIGGER_CHAT', // Disabled: chat ingestion (websocket/SSE gateway) not yet implemented
  // 'TRIGGER_EMAIL_RECEIVED', // Disabled: email ingestion (Gmail Push / IMAP poller) not yet implemented
  // 'TRIGGER_DIRECTORY', // Disabled: desktop fs watcher not yet implemented
  // 'TRIGGER_EVENT', // Disabled: Event trigger not yet implemented

  // Generators
  'GEN_TEXT_TO_TEXT',
  'GEN_TEXT_TO_IMAGE',
  'GEN_IMAGE_TO_IMAGE',
  'GEN_TEXT_TO_VIDEO',
  'GEN_IMAGE_TO_VIDEO',
  'GEN_TEXT_TO_SPEECH',
  'GEN_SPEECH_TO_TEXT',
  'GEN_VIDEO_SUBTITLE',
  'GEN_TEXT_TO_MUSIC',
  'GEN_SOUND_EFFECT',
  // Phase 3 — talking-head / lip sync
  'GEN_LIP_SYNC',

  // Analyzers
  'ANALYZE_IMAGE',
  'ANALYZE_VIDEO',
  'ANALYZE_TEXT',
  'ANALYZE_AUDIO',
  'ANALYZE_DOCUMENT',
  // Phase 2 — RAG alternatives + structured AI
  'DOC_LONG_CONTEXT',
  'AI_STRUCTURED_EXTRACT',
  'AI_CATEGORIZE',

  // Editors
  'EDIT_IMAGE_UPSCALE',
  'EDIT_IMAGE_INPAINT',
  'EDIT_IMAGE_OUTPAINT',
  'EDIT_IMAGE_STYLE',
  'EDIT_IMAGE_FACE_SWAP',
  'EDIT_IMAGE_BG_REMOVE',
  'EDIT_VIDEO_UPSCALE',
  'EDIT_VIDEO_INPAINT',
  'EDIT_MOTION_CONTROL',
  // Phase 3 — audio split + video composition
  'EDIT_AUDIO_SEPARATE',
  'EDIT_VIDEO_MERGE',
  'EDIT_VIDEO_OVERLAY',

  // Utilities
  'UTIL_DELAY',
  'UTIL_CONDITION',
  'UTIL_LOOP',
  'UTIL_MERGE',
  'UTIL_SPLIT',
  'UTIL_TRANSFORM',
  'UTIL_HTTP_REQUEST',
  // 'UTIL_SCRIPT', // Disabled: Server-side script execution not implemented
  // Phase 1 — flow control
  'UTIL_ROUTER',
  'UTIL_FILTER',
  'UTIL_AGGREGATE',
  'UTIL_TRY_CATCH',
  'UTIL_SUB_WORKFLOW',
  // Semantic gate (TypeSafe Jev)
  'AI_DECISION',
  // Phase 1 — data formatters
  'UTIL_REGEX',
  'UTIL_DATE',
  'UTIL_JSON_PATH',
  // Phase 2 — LLM-free document search
  'DOC_GREP',
  // Phase 4 — file & data processing
  'UTIL_FILE_EXTRACT',
  'UTIL_FILE_CONVERT',
  'UTIL_HTML_EXTRACT',
  // Phase 4 — reliability & security
  'UTIL_CRYPTO',

  // Web (Phase 1 + 2)
  'WEB_SEARCH',
  'WEB_SCRAPER',
  'WEB_YOUTUBE_TRANSCRIPT',
  // Phase 4 — credential-free data sources
  'WEB_RSS_READ',
  'SHEET_READ',

  // Outputs
  'OUTPUT_STORAGE',
  'OUTPUT_WEBHOOK',
  'OUTPUT_EMAIL', // Phase 4 — host.handlers.sendEmail seam (서버 SMTP)
  // 'OUTPUT_NOTIFICATION', // TODO: 알림 기능 구현 후 활성화
  // Phase 3 — Slack post + Google Sheet append
  'OUTPUT_SLACK_POST',
  'OUTPUT_SHEET_APPEND',
  // Phase 4 — Discord Incoming Webhook
  'OUTPUT_DISCORD',
];

export const NODE_DEFINITIONS: Record<string, NodeDefinition> = Object.fromEntries(
  ENABLED_NODE_TYPES.flatMap((type) => {
    const shared = SHARED_NODE_DEFINITIONS[type];
    if (!shared) {
      // eslint-disable-next-line no-console
      console.warn(`[iris/node-definitions] Unknown node type in ENABLED_NODE_TYPES: ${type}`);
      return [];
    }
    return [[type, withIcon(shared)]];
  }),
);

// Helpers
export function getNodesByCategory(category: NodeCategory): NodeDefinition[] {
  return Object.values(NODE_DEFINITIONS).filter((node) => node.category === category);
}

export function getNodeCategories(): Array<{ category: NodeCategory; nodes: NodeDefinition[] }> {
  const categories: NodeCategory[] = [
    'TRIGGER',
    'GENERATOR',
    'ANALYZER',
    'EDITOR',
    'UTILITY',
    // Phase 1+2 신설 — Web data collection (Search / Scraper / YouTube Transcript)
    'WEB',
    'OUTPUT',
  ];
  return categories.map((category) => ({
    category,
    nodes: getNodesByCategory(category),
  }));
}

export function getNodeDefinition(type: string): NodeDefinition | undefined {
  return NODE_DEFINITIONS[type];
}

export function getNodeDefaultSettings(type: string): Record<string, unknown> {
  const nodeDef = NODE_DEFINITIONS[type];
  if (!nodeDef?.configFields) return {};

  const settings: Record<string, unknown> = {};
  for (const field of nodeDef.configFields) {
    if (field.defaultValue !== undefined) {
      settings[field.name] = field.defaultValue;
    }
  }
  return settings;
}
