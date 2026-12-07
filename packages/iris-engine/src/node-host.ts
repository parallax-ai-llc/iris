/**
 * NodeExecutorHost — the concrete host seam the node executor + handlers run
 * against once they move into the engine.
 *
 * Where `ports.ts` sketches the high-level orchestrator contract (Phase 0),
 * this interface is shaped to the *actual* call sites in node-executor.ts and
 * the handler files. It is expressed entirely in **engine-native types** — no
 * `@prisma/client`, no `StorageService`, no GCS `Storage` — so the engine never
 * depends on a server runtime. Each host supplies its own implementation:
 *
 *   Parallax cloud  →  Prisma + GCS StorageService + token plans + Whisper
 *   iris-host-local →  JSON store + local disk + no-op meter + local Whisper
 *   iris/desktop    →  Electron main + disk + OS keychain
 *
 * API-key resolution is intentionally NOT part of this host: the engine reads
 * provider keys from `process.env` via `getApiKeyForProvider` (see
 * `node-executor-config.ts`). The cloud sets server env; a local host populates
 * `process.env` from the user's BYOK settings. That keeps the BYOK seam env-
 * based and host-agnostic.
 */

import type { LlmTokenUsage, ReferenceUsage } from 'iris-nodes';
import type { AssetKind } from './domain.js';
import type {
  NodeDefinition,
  AssetReference,
  UsageInfo,
} from './types.js';
import type { HttpRequestPolicy } from './safe-http.js';

/** A media output emitted by a provider adapter, ready to be persisted. */
export interface AdapterMediaOutput {
  type: 'image' | 'video' | 'audio' | 'text';
  url?: string;
  base64?: string;
  metadata?: Record<string, unknown>;
}

/** Engine-native reference to a stored asset (replaces the Prisma `IrisAsset`
 *  row that the server returns). Only the fields the engine actually reads. */
export interface EngineStoredAsset {
  /** Library asset id, used in the emitted `AssetReference.id`. */
  id: string;
  /** Logical folder/path the asset lives under. */
  path: string;
  /** Host-internal storage path (for later decryption / temp-url). */
  storagePath?: string | null;
}

export interface StoreOutputInput {
  output: AdapterMediaOutput;
  userId: string;
  storagePath?: string;
  workflowId?: string;
  executionId?: string;
  nodeId?: string;
  /** Base file name (e.g. a Suno title, or `generated-<type>`). */
  baseName?: string;
  parentAssetId?: string;
  // AI-generation provenance recorded on the asset.
  prompt?: string;
  negativePrompt?: string;
  model?: string;
  provider?: string;
}

export interface StoreOutputResult {
  success: boolean;
  /** API URL for the stored object (e.g. `/api/iris/assets/{id}/download`). */
  apiUrl?: string;
  asset?: EngineStoredAsset;
  assetType?: 'IMAGE' | 'VIDEO' | 'AUDIO';
  error?: string;
}

/** Source for a public-storage put (the OUTPUT_STORAGE node). */
export type PublicStoreSource =
  | { kind: 'bytes'; buffer: Buffer; contentType: string }
  | { kind: 'text'; text: string }
  | { kind: 'url'; url: string }
  | { kind: 'gcsUri'; uri: string };

export interface StorePublicInput {
  source: PublicStoreSource;
  /** User the object is namespaced under. */
  userId: string;
  /** Optional caller-supplied subfolder. */
  folder?: string;
}

export interface StorePublicResult {
  success: boolean;
  /** Publicly reachable URL of the stored object. */
  publicUrl?: string;
  assetType?: 'IMAGE' | 'VIDEO' | 'AUDIO' | 'OTHER';
  error?: string;
  /** True when the host refused the request on policy grounds (source not
   *  allowed, blocked address, too large). The node then fails instead of
   *  recording a soft error output. See `public-store.ts`. */
  blocked?: boolean;
}

/** Read/write of media + temporary public exposure. Replaces direct GCS +
 *  `media-storage-utils` usage in node-executor and the media/video handlers. */
export interface MediaHost {
  /** Persist a generated adapter output and record it in the library. */
  storeOutput(input: StoreOutputInput): Promise<StoreOutputResult>;

  /** Decrypt + read a stored asset's bytes (e.g. for local image processing).
   *  `userId` is the run user; hosts resolve `storagePath` inside that user's
   *  own storage area only. */
  downloadDecrypted(input: {
    userId: string;
    storagePath: string;
  }): Promise<{ buffer: Buffer; contentType?: string }>;

  /** Expose a stored (encrypted) asset at a temporary public URL so an external
   *  provider (Replicate, fal.ai, …) can fetch it. `userId` is the run user,
   *  as for `downloadDecrypted`. */
  getTempPublicUrlForAsset(input: {
    userId: string;
    storagePath: string;
    provider: string;
    contentType?: string;
  }): Promise<{ success: boolean; publicUrl?: string; error?: string }>;

  /** Store arbitrary data (base64/url/gs:/text) to a public location and return
   *  its URL. Backs the OUTPUT_STORAGE node. Hosts must apply the shared
   *  policy in `public-store.ts`: publish only allowlisted formats, fetch URLs
   *  through an SSRF guard with a size cap, and accept a `gs://` source only
   *  when it lies inside the requesting user's own storage area. */
  storePublic(input: StorePublicInput): Promise<StorePublicResult>;

  /**
   * When `storeOutput` fails, may the executor put the raw bytes inline as a
   * `data:` URI (or the provider's temporary URL) instead? Omitted = true
   * (cloud behavior). A host that hands results around by asset reference
   * only (the desktop app) sets false: the node then fails with the storage
   * error instead of shipping megabytes of base64 through results, events and
   * history (04-workflow-editor.md R-08, 3.10).
   */
  allowInlineFallback?: boolean;
}

/** Read access to library assets (replaces `prisma.irisAsset.findUnique`). */
export interface AssetHost {
  /**
   * Resolve an asset id for a workflow run, or null when it is missing or the
   * requester may not read it. `requesterUserId` is the user the run executes
   * as (the workflow owner), never a value taken from node inputs. A
   * multi-user host must return null unless the asset belongs to that user
   * (and is not deleted). The engine re-checks ownership on the result, see
   * `asset-access.ts`; engine code calls `resolveRunAsset`, not this directly.
   */
  getAssetById(
    id: string,
    requesterUserId: string
  ): Promise<EngineStoredAssetInfo | null>;

  /**
   * Optional: sha256 of an asset's bytes. When present the node result cache
   * keys asset inputs by content instead of id, so a local file that was
   * overwritten under the same id is not served a stale result (R-10).
   * Return null when unknown (the id is used then).
   */
  getContentHash?(id: string, requesterUserId: string): Promise<string | null>;
}

export interface EngineStoredAssetInfo {
  /** Host-internal storage path. Nullable: an asset row may predate storage
   *  migration or be URL-only — the engine must guard before decrypting. */
  storagePath: string | null;
  userId: string;
  mimeType: string | null;
  metadata?: Record<string, unknown> | null;
}

/** A workflow node as the agent tool-selector needs it (replaces the Prisma
 *  `IrisNode` row read in agent mode). */
export interface EngineWorkflowNode {
  nodeId: string;
  type: string;
  label: string;
  config: Record<string, unknown>;
}

/** Read access to a workflow's nodes (replaces `prisma.irisWorkflow.findUnique`
 *  with `include: { nodes }` in GEN_TEXT_TO_TEXT agent mode). */
export interface WorkflowHost {
  listNodes(workflowId: string): Promise<EngineWorkflowNode[]>;
}

export interface TokenCheckResult {
  allowed: boolean;
  message?: string;
  requiredTokens?: number;
  remainingTokens?: number;
}

/**
 * What a node run is billed on. Built by iris-nodes `resolveNodeBillingPlan` +
 * `nodeBillingParams` so the balance check, the charge and the editor's
 * estimate all use the same numbers; a metering host turns it into tokens
 * with iris-nodes `computeNodeBillingTokens`.
 */
export interface TokenUsageOpts {
  durationSeconds?: number;
  textLength?: number;
  /** Mode multiplier (pro / 4K = 2); applies to catalog prices only. */
  multiplier?: number;
  /** Model priced when `modelId` has no catalog price. */
  fallbackModelId?: string;
  /** Usage-based nodes: the actual provider cost in USD (charge only). */
  usdCost?: number;
  /** Usage-based LLM nodes: provider-reported token usage (charge only). */
  llmUsage?: LlmTokenUsage;
  /** Reference inputs of a video run (models with reference fees). */
  references?: ReferenceUsage;
}

/** Pre-check + post-record AI usage. Cloud enforces token plans; local no-ops
 *  (always allow, consume 0). Replaces `getIrisTokenService()`. */
export interface UsageHost {
  checkNodeTokens(
    userId: string,
    nodeType: string,
    modelId: string | undefined,
    opts: TokenUsageOpts,
  ): Promise<TokenCheckResult>;

  consumeNodeTokens(
    userId: string,
    nodeType: string,
    modelId: string | undefined,
    opts: TokenUsageOpts,
  ): Promise<number>;
}

export interface TranscriptionResult {
  srt: string;
  vtt: string;
  text: string;
  /** Media duration in seconds (used for token accounting). */
  duration: number;
}

export interface TranscriptionOpts {
  model?: string;
  language?: string;
  prompt?: string;
}

/** Whisper-style transcription. Cloud uses OpenAI; the engine never imports the
 *  OpenAI SDK itself. Replaces `transcribeBufferToFormats(openai, …)`. */
export interface TranscriptionHost {
  transcribe(
    buffer: Buffer,
    mimeType: string,
    opts: TranscriptionOpts,
  ): Promise<TranscriptionResult>;
}

/** A node-execution result as the heavy-handler seam returns it. Engine-native
 *  shape — no server types leak across the port. */
export interface HostNodeResult {
  outputs: Record<string, unknown>;
  assets: AssetReference[];
  usage?: UsageInfo;
}

/** A handler context (the subset of execution metadata the heavy handlers read). */
export interface HandlerExecutionContext {
  executionId: string;
  workflowId: string;
  userId: string;
}

/**
 * Optional host-provided node handlers for node types whose implementation
 * pulls in heavyweight, non-portable deps the engine intentionally avoids
 * (trap #1): the ffmpeg video/audio editors (`ffmpeg-static` ~80MB binary) and
 * the Google Sheets append (`googleapis`). The engine declares the port; a host
 * that can run them (the Parallax cloud) wires the implementations in
 * `createServerNodeHost`. A host that cannot (e.g. a minimal local host) omits
 * them — the engine then surfaces a clear `NODE_NOT_SUPPORTED` (501) for those
 * node types rather than crashing on a missing dynamic import.
 *
 * The lighter handlers (`genLipSync`, `outputSlackPost`) moved into the engine
 * directly — they have no heavy deps — so they are NOT part of this seam.
 */
export interface ExtraNodeHandlers {
  videoMerge?(
    node: NodeDefinition,
    inputs: Record<string, unknown>,
    context: HandlerExecutionContext,
  ): Promise<HostNodeResult>;
  videoOverlay?(
    node: NodeDefinition,
    inputs: Record<string, unknown>,
    context: HandlerExecutionContext,
  ): Promise<HostNodeResult>;
  audioSeparate?(
    node: NodeDefinition,
    inputs: Record<string, unknown>,
    context: HandlerExecutionContext,
  ): Promise<HostNodeResult>;
  sheetAppend?(
    node: NodeDefinition,
    inputs: Record<string, unknown>,
  ): Promise<HostNodeResult>;
  /** Google Sheets values.get (SHEET_READ) — same googleapis service-account
   *  path as sheetAppend, so it shares the seam rationale. */
  sheetRead?(
    node: NodeDefinition,
    inputs: Record<string, unknown>,
  ): Promise<HostNodeResult>;
  /** OUTPUT_EMAIL — SMTP credentials and the fixed platform sender live with
   *  the host, so the engine never sends mail directly. A host without an
   *  email stack omits this and the node returns NODE_NOT_SUPPORTED. */
  sendEmail?(
    node: NodeDefinition,
    inputs: Record<string, unknown>,
    context: HandlerExecutionContext,
  ): Promise<HostNodeResult>;
}

/** Everything node-executor + handlers need from their host, assembled once. */
export interface NodeExecutorHost {
  media: MediaHost;
  assets: AssetHost;
  workflow: WorkflowHost;
  usage: UsageHost;
  transcription: TranscriptionHost;
  /** Host-provided heavy node handlers (ffmpeg / googleapis). Optional: a host
   *  that omits a handler makes that node type unsupported on that host. */
  handlers?: ExtraNodeHandlers;
  /** Outbound-fetch policy for the UTIL_HTTP_REQUEST node (see safe-http.ts)
   *  and for media downloads (`fetchMediaAsBuffer` on URL sources).
   *  Omitted → strict defaults: SSRF guard ON (private / loopback / link-local
   *  / metadata addresses blocked, redirects re-validated), 30s deadline, 10MB
   *  response cap, 5 redirects. Media downloads share `allowPrivateNetwork` /
   *  `maxRedirects` but use larger default caps (300s / 500MB) when
   *  `timeoutMs` / `maxResponseBytes` are unset — an explicit value here
   *  applies to both paths. A self-hosted host running on the user's own
   *  machine (iris-host-local, iris/desktop) may set
   *  `allowPrivateNetwork: true` — calling localhost is legitimate there; the
   *  timeout and size caps still apply. */
  http?: HttpRequestPolicy;
}

// Re-exported so hosts can annotate AssetKind on stored outputs if desired.
export type { AssetKind };

/**
 * Fail the node when storing its output failed and the host forbids the
 * inline fallback (`media.allowInlineFallback === false`). Hosts that allow it
 * (default) keep the old behavior: the caller falls back to a `data:` URI or
 * the provider URL.
 */
export function requireStoredOutput(
  host: Pick<NodeExecutorHost, 'media'>,
  result: Pick<StoreOutputResult, 'success' | 'error'>,
): void {
  if (result.success || host.media.allowInlineFallback !== false) return;
  throw new Error(`Storing the node output failed: ${result.error ?? 'unknown error'}`);
}
