/**
 * iris-api-client seam — the editor talks to the backend through this module.
 *
 * The concrete implementation is injected by the host (`IrisEditorProvider`):
 *   - iris/web injects its real `@/lib/apis/iris` client (cloud, authed).
 *   - iris-host-local injects an adapter over the local Fastify endpoints.
 *
 * Components import the `irisApiClient` singleton and call its methods (as they
 * did in iris/web, verbatim); the provider swaps the backing implementation via
 * `setIrisApiClient` at mount. Types mirror iris/web's `@/lib/apis/iris` exactly.
 */

export type WorkflowStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
export type PortType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'image'
  | 'video'
  | 'audio'
  | 'any'
  | 'array';

export interface Port {
  id: string;
  name: string;
  type: PortType;
  required?: boolean;
  defaultValue?: unknown;
}

export interface WorkflowNode {
  id: string;
  nodeId: string;
  type: string;
  label: string;
  positionX: number;
  positionY: number;
  config: Record<string, unknown>;
  inputPorts: Port[];
  outputPorts: Port[];
  providerId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowEdge {
  id: string;
  edgeId: string;
  sourceNodeId: string;
  sourcePortId: string;
  targetNodeId: string;
  targetPortId: string;
  label?: string;
  createdAt: string;
}

export interface Workflow {
  id: string;
  name: string;
  description?: string;
  status: WorkflowStatus;
  nodes?: WorkflowNode[];
  edges?: WorkflowEdge[];
  outputBucketId?: string;
  outputPath?: string;
  isTemplate: boolean;
  templateCategory?: string;
  totalExecutions: number;
  successfulRuns: number;
  failedRuns: number;
  lastExecutedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateWorkflowData {
  name?: string;
  description?: string;
  status?: WorkflowStatus;
  outputBucketId?: string;
  outputPath?: string;
  isTemplate?: boolean;
  templateCategory?: string;
}

export interface ApiNodeInput {
  nodeId: string;
  type: string;
  label: string;
  positionX?: number;
  positionY?: number;
  config?: Record<string, unknown>;
  inputPorts?: Port[];
  outputPorts?: Port[];
  providerId?: string;
}

export interface ApiEdgeInput {
  edgeId: string;
  sourceNodeId: string;
  sourceHandle?: string;
  targetNodeId: string;
  targetHandle?: string;
  label?: string;
  animated?: boolean;
}

export interface ExecuteWorkflowData {
  inputs?: Record<string, unknown>;
  trigger?: { type: string; data?: Record<string, unknown> };
  /** @deprecated Re-interpreted by the engine as `forceNodeIds: [startNodeId]`. */
  startNodeId?: string;
  /** Run only this node's ancestors (and the node); everything else is SKIPPED. */
  endNodeId?: string;
  timeout?: number;
  /** Default true. false turns cache reads off (results are still written). */
  useCache?: boolean;
  /** These nodes skip the cache read and always run. */
  forceNodeIds?: string[];
  /** Run this document (what the editor shows) instead of the saved graph.
   *  Only sent to hosts with `capabilities.runDocument`. */
  doc?: unknown;
}

/** Save of a whole v2 document (`saveWorkflowDoc`). */
export interface SaveWorkflowDocInput {
  doc: unknown;
  /** Revision the editor loaded; a different saved revision is a conflict. */
  baseRevision?: number;
}

/** Thrown by `saveWorkflowDoc` when the saved copy moved on (HTTP 409). */
export class WorkflowRevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly revision: number | null;
  constructor(revision: number | null) {
    super('The workflow changed since it was loaded');
    this.revision = revision;
    this.name = 'WorkflowRevisionConflictError';
  }
}

/** Run events pushed by hosts that stream them (04 3.7). */
export type ExecutionStreamEvent =
  | { t: 'exec.started'; executionId: string; seq: number; docHash?: string }
  | { t: 'node.started'; executionId: string; seq: number; nodeId: string; at?: string }
  | { t: 'node.progress'; executionId: string; seq: number; nodeId: string; percent?: number; message?: string }
  | {
      t: 'node.finished';
      executionId: string;
      seq: number;
      nodeId: string;
      status: 'completed' | 'failed' | 'cached' | 'skipped' | 'cancelled';
      outputs: Record<string, { kind: string; preview?: string; size?: number; ref?: Record<string, unknown> }>;
      error?: { code: string; message: string };
      durationMs?: number;
    }
  | { t: 'exec.finished'; executionId: string; seq: number; status: 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMEOUT' };

/** What an `IrisApiClient` implementation can do beyond the base contract. */
export interface IrisApiCapabilities {
  /** `executeWorkflow` honors `data.doc` (runs the editor's document). */
  runDocument?: boolean;
}

export interface ValidationResultDTO {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface ModelPricingEntry {
  costPerUnit: number;
  unit: 'per-image' | 'per-second' | 'per-request' | 'per-1k-chars';
  displayName: string;
}

export interface TokenCostsResponse {
  costs: Record<string, number>;
  descriptions: Record<string, string>;
  modelPricing: Record<string, ModelPricingEntry>;
  /** Host markup on provider cost (Parallax cloud: env IRIS_MARGIN_PERCENT). */
  markupMultiplier?: number;
  categories: { generator: string[]; analyzer: string[]; free: string[] };
}

import type {
  ExecutionStatusResponse,
  NodeResult,
} from '../../types/execution.types';
export type { ExecutionStatusResponse, NodeResult };

export interface WebhookInfo {
  enabled: boolean;
  hasToken: boolean;
  webhookUrl: string | null;
  rateLimit: number;
  hasSecret: boolean;
}
export interface WebhookTokenResponse {
  token: string;
  webhookUrl: string;
}
export interface WebhookSettings {
  enabled?: boolean;
  secret?: string | null;
  rateLimit?: number;
}
export interface FormInfo {
  enabled: boolean;
  hasToken: boolean;
  formUrl: string | null;
  rateLimit: number;
}
export interface FormTokenResponse {
  token: string;
  formUrl: string;
}
export interface ScheduleInfo {
  enabled: boolean;
  cron: string | null;
  timezone: string;
  nextRun: string | null;
  lastRun: string | null;
  description: string | null;
}
export interface ScheduleSettings {
  enabled?: boolean;
  cron?: string | null;
  timezone?: string;
}
export interface SchedulePreviewResult {
  valid: boolean;
  nextRuns?: string[];
  description?: string;
  error?: string;
}
export interface CronPreset {
  label: string;
  description: string;
  cron: string;
  minPlan?: string;
}
export interface SchedulePresetsResponse {
  presets: CronPreset[];
  timezones: string[];
  userPlan?: string;
  restrictions?: Record<string, string>;
}

/**
 * Why loading a workflow failed. The editor shows a different screen for each:
 *   - `not_found`    404, or a host that returns `null` from `getWorkflow`.
 *   - `unauthorized` 401: no (valid) session. The editor calls the host's
 *                    `onUnauthorized` seam (e.g. send the user to sign-in).
 *   - `forbidden`    403: signed in, but this workflow is not theirs.
 *   - `error`        anything else (5xx, network, timeout): retryable.
 */
export type WorkflowLoadErrorKind =
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'error';

export type WorkflowLoadResult =
  | { ok: true; workflow: Workflow }
  | {
      ok: false;
      error: WorkflowLoadErrorKind;
      /** HTTP status when known. */
      status?: number;
      message?: string;
    };

/** Map an HTTP status (undefined = no response) to a load error kind. */
export function workflowLoadErrorFromStatus(
  status: number | undefined,
): WorkflowLoadErrorKind {
  if (status === 404) return 'not_found';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  return 'error';
}

/** The contract the editor needs from the host's backend. */
export interface IrisApiClient {
  getWorkflow(id: string): Promise<Workflow | null>;
  /**
   * Optional typed load used by the editor. Hosts that implement it let the
   * editor tell not-found / unauthorized / forbidden / other errors apart.
   * Without it the editor falls back to `getWorkflow` (`null` = not found,
   * a throw = generic error), which is the pre-existing behavior.
   */
  loadWorkflow?(id: string): Promise<WorkflowLoadResult>;
  updateWorkflow(
    id: string,
    data: UpdateWorkflowData,
  ): Promise<Workflow | null>;
  updateNodes(
    workflowId: string,
    nodes: ApiNodeInput[],
  ): Promise<Workflow | null>;
  updateEdges(
    workflowId: string,
    edges: ApiEdgeInput[],
  ): Promise<Workflow | null>;
  validateWorkflow(
    id: string,
    nodes: Array<{
      nodeId: string;
      type: string;
      label: string;
      config?: Record<string, unknown>;
    }>,
    edges: ApiEdgeInput[],
  ): Promise<ValidationResultDTO | null>;
  executeWorkflow(
    id: string,
    data?: ExecuteWorkflowData,
  ): Promise<{ executionId: string; status: string; message: string } | null>;
  getTokenCosts(): Promise<TokenCostsResponse | null>;
  getExecutionStatus(
    executionId: string,
  ): Promise<ExecutionStatusResponse | null>;
  getNodeResults(
    executionId: string,
  ): Promise<{ results: NodeResult[] } | null>;
  // Optional cloud-only features (local host returns null → panels hide/no-op).
  getWebhookInfo?(workflowId: string): Promise<WebhookInfo | null>;
  generateWebhookToken?(workflowId: string): Promise<WebhookTokenResponse | null>;
  regenerateWebhookToken?(
    workflowId: string,
  ): Promise<WebhookTokenResponse | null>;
  updateWebhookSettings?(
    workflowId: string,
    settings: WebhookSettings,
  ): Promise<boolean>;
  getFormInfo?(workflowId: string): Promise<FormInfo | null>;
  regenerateFormToken?(workflowId: string): Promise<FormTokenResponse | null>;
  getScheduleInfo?(workflowId: string): Promise<ScheduleInfo | null>;
  updateScheduleSettings?(
    workflowId: string,
    settings: ScheduleSettings,
  ): Promise<ScheduleInfo | null>;
  previewSchedule?(
    workflowId: string,
    cron: string,
    timezone?: string,
    count?: number,
  ): Promise<SchedulePreviewResult | null>;
  getSchedulePresets?(): Promise<SchedulePresetsResponse | null>;
  /** Optional: save the whole document in one request (W-19). Throws
   *  `WorkflowRevisionConflictError` on a stale `baseRevision`. */
  saveWorkflowDoc?(
    workflowId: string,
    input: SaveWorkflowDocInput,
  ): Promise<{ revision: number | null }>;
  /** Optional: stop a running execution (R-01). */
  cancelExecution?(executionId: string): Promise<boolean>;
  /** Optional: push run events instead of polling (the polling seam stays the
   *  default). Returns the unsubscribe function. `onError` fires when the
   *  stream drops; the editor then falls back to polling. */
  subscribeExecution?(
    executionId: string,
    onEvent: (event: ExecutionStreamEvent) => void,
    onError?: (error: unknown) => void,
  ): () => void;
  /** Optional capability flags. */
  capabilities?: IrisApiCapabilities;
}

let _impl: IrisApiClient | null = null;

/** Called by `IrisEditorProvider` at mount to bind the concrete client. */
export function setIrisApiClient(impl: IrisApiClient): void {
  _impl = impl;
}

function client(): IrisApiClient {
  if (!_impl) {
    throw new Error(
      'iris-editor: no IrisApiClient configured. Wrap the editor in <IrisEditorProvider value={{ apiClient, ... }}>.',
    );
  }
  return _impl;
}

/** The singleton proxy always implements every method (delegating / degrading),
 *  so call sites never see an optional method. */
type IrisApiClientProxy = {
  [K in keyof IrisApiClient]-?: NonNullable<IrisApiClient[K]>;
};

/** Singleton proxy — methods delegate to the injected implementation. */
export const irisApiClient: IrisApiClientProxy = {
  getWorkflow: id => client().getWorkflow(id),
  loadWorkflow: async id => {
    const impl = client();
    if (impl.loadWorkflow) return impl.loadWorkflow(id);
    try {
      const workflow = await impl.getWorkflow(id);
      return workflow
        ? { ok: true, workflow }
        : { ok: false, error: 'not_found' };
    } catch (error) {
      return {
        ok: false,
        error: 'error',
        message: error instanceof Error ? error.message : undefined,
      };
    }
  },
  updateWorkflow: (id, data) => client().updateWorkflow(id, data),
  updateNodes: (wid, nodes) => client().updateNodes(wid, nodes),
  updateEdges: (wid, edges) => client().updateEdges(wid, edges),
  validateWorkflow: (id, nodes, edges) =>
    client().validateWorkflow(id, nodes, edges),
  executeWorkflow: (id, data) => client().executeWorkflow(id, data),
  getTokenCosts: () => client().getTokenCosts(),
  getExecutionStatus: id => client().getExecutionStatus(id),
  getNodeResults: id => client().getNodeResults(id),
  getWebhookInfo: id => client().getWebhookInfo?.(id) ?? Promise.resolve(null),
  generateWebhookToken: id =>
    client().generateWebhookToken?.(id) ?? Promise.resolve(null),
  regenerateWebhookToken: id =>
    client().regenerateWebhookToken?.(id) ?? Promise.resolve(null),
  updateWebhookSettings: (id, s) =>
    client().updateWebhookSettings?.(id, s) ?? Promise.resolve(false),
  getFormInfo: id => client().getFormInfo?.(id) ?? Promise.resolve(null),
  regenerateFormToken: id =>
    client().regenerateFormToken?.(id) ?? Promise.resolve(null),
  getScheduleInfo: id =>
    client().getScheduleInfo?.(id) ?? Promise.resolve(null),
  updateScheduleSettings: (id, s) =>
    client().updateScheduleSettings?.(id, s) ?? Promise.resolve(null),
  previewSchedule: (id, cron, tz, count) =>
    client().previewSchedule?.(id, cron, tz, count) ?? Promise.resolve(null),
  getSchedulePresets: () =>
    client().getSchedulePresets?.() ?? Promise.resolve(null),
  saveWorkflowDoc: (id, input) => {
    const impl = client();
    if (!impl.saveWorkflowDoc) return Promise.reject(new Error('saveWorkflowDoc is not supported'));
    return impl.saveWorkflowDoc(id, input);
  },
  cancelExecution: id => client().cancelExecution?.(id) ?? Promise.resolve(false),
  subscribeExecution: (id, onEvent, onError) => {
    const impl = client();
    if (!impl.subscribeExecution) throw new Error('subscribeExecution is not supported');
    return impl.subscribeExecution(id, onEvent, onError);
  },
  get capabilities() {
    return client().capabilities ?? {};
  },
};

/** Which optional host features the bound client has (for UI and fallbacks). */
export function irisApiSupport(): {
  saveDoc: boolean;
  cancel: boolean;
  events: boolean;
  runDocument: boolean;
} {
  const impl = _impl;
  return {
    saveDoc: !!impl?.saveWorkflowDoc,
    cancel: !!impl?.cancelExecution,
    events: !!impl?.subscribeExecution,
    runDocument: !!impl?.capabilities?.runDocument,
  };
}
