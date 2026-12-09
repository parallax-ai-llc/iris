/**
 * Local Fastify server — the REST API the workflow editor calls, plus static
 * serving of the editor itself.
 *
 * No user accounts (single local user), but not open to the browser at large:
 * `access-guard.ts` checks Host (DNS rebinding), Origin (cross-site requests)
 * and, for the desktop daemon, a per-launch token. Endpoints mirror the cloud's
 * `/api/iris/*` surface closely enough that the same editor can talk to either.
 * Workflows/executions are read straight from the `LocalWorkflowStore`; runs go
 * through the `WorkflowEngine` (execute/cancel). Schedule/webhook triggers are
 * out of scope for the local MVP — manual execution only.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import {
  GraphTraverser,
  API_KEY_ENV_MAPPING,
  type ExecutionOptions,
  type EngineWorkflowNodeRow,
  type EngineWorkflowEdgeRow,
} from 'iris-engine';
import type { ResolvedConfig } from './config.js';
import { publicBaseUrl } from './config.js';
import { createLocalWorkflowEngine } from './engine-factory.js';
import { registerMediaServer, readLocalAsset } from './local-media-server.js';
import { createLocalGenerator, type GenerateAssetInput } from './local-generate.js';
import { createLocalImporter, type ImportAssetInput } from './local-import.js';
import { LocalProjectStore } from './local-projects.js';
import { validateWorkflowSemantics } from './validate.js';
import { ExecutionEventHub } from './exec-events.js';
import {
  LocalScheduler,
  CRON_PRESETS,
  validateCron,
  nextRunTime,
  supportedTimezones,
} from './scheduler.js';
import { BatchManager, type CreateBatchInput } from './batch.js';
import { isValidWorkflowId } from './local-workflow-store.js';
import {
  DAEMON_TOKEN_HEADER,
  registerAccessGuard,
  tokenMatches,
} from './access-guard.js';

const LOCAL_USER_ID = 'local';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Optional host integration hooks (used by the desktop daemon). */
export interface BuildServerOptions {
  /**
   * When set, registers a loopback-only `POST /api/iris/runtime/keys` endpoint
   * that updates provider API keys in `process.env` at runtime, guarded by this
   * shared token. The desktop app owns the keys (encrypted via Electron
   * safeStorage) and pushes them to the detached daemon — which, as a plain Node
   * process, can't decrypt them itself. Plain `npx iris-flow` omits this (keys
   * come from `.env`).
   */
  runtimeKeyToken?: string;
  /**
   * Per-launch secret required on every browser request (`x-iris-daemon-token`).
   * The desktop daemon sets it because its renderer loads from file:// (Origin
   * "null", indistinguishable from a sandboxed iframe on any website); Electron
   * main attaches the header to the app's own requests. Plain `npx iris-flow`
   * omits it and relies on the Host + Origin checks (its editor is same-origin).
   */
  accessToken?: string;
  /** Origins allowed besides the server's own (e.g. `null`, a dev server). */
  allowedOrigins?: string[];
  /** Hostnames accepted in the Host header besides loopback / the bind address. */
  allowedHosts?: string[];
}

/** Build (but don't start) the local server for the given resolved config. */
export async function buildServer(
  config: ResolvedConfig,
  options: BuildServerOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 100 * 1024 * 1024 });
  // Must run before @fastify/cors (hooks run in registration order).
  const corsOrigin = registerAccessGuard(app, {
    bindHost: config.host,
    fallbackPort: config.port,
    allowedOrigins: [...(config.allowedOrigins ?? []), ...(options.allowedOrigins ?? [])],
    allowedHosts: [...(config.allowedHosts ?? []), ...(options.allowedHosts ?? [])],
    accessToken: options.accessToken,
  });
  await app.register(fastifyCors, { origin: corsOrigin });

  const baseUrl = publicBaseUrl(config.host, config.port);
  // Workflows may not call this API (engine-self-guard.ts). The daemon can
  // fall back to another free port, so the listening port counts too.
  const getEnginePorts = (): number[] => {
    const address = app.server.address();
    const listening = address && typeof address === 'object' ? address.port : null;
    return listening && listening !== config.port
      ? [config.port, listening]
      : [config.port];
  };
  const { engine, store } = createLocalWorkflowEngine({
    dataDir: config.dataDir,
    getPublicBaseUrl: () => baseUrl,
    getEnginePorts,
    userId: LOCAL_USER_ID,
  });
  const traverser = new GraphTraverser();
  const events = new ExecutionEventHub(engine);
  app.addHook('onClose', async () => {
    events.close();
  });

  // Runs a previous engine left RUNNING / PENDING can never finish: close them
  // as FAILED (INTERRUPTED) before accepting new runs (R-04).
  try {
    const closed = await store.recoverInterruptedExecutions();
    if (closed.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[iris-flow] closed ${closed.length} interrupted run(s)`);
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(
      `[iris-flow] interrupted-run cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Node result cache retention: drop entries unused for 7 days at startup.
  try {
    const { removed } = await store.cleanupExpiredNodeCache();
    // eslint-disable-next-line no-console
    console.log(`[iris-flow] node cache: removed ${removed} expired entries`);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(
      `[iris-flow] node cache cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Cron scheduler — fires due workflows every minute (see scheduler.ts).
  const scheduler = new LocalScheduler(store, engine, LOCAL_USER_ID);
  scheduler.start();
  app.addHook('onClose', async () => {
    scheduler.stop();
  });

  // Batch execution — run a workflow once per data row (see batch.ts).
  const batch = new BatchManager(config.dataDir, engine, store, LOCAL_USER_ID);

  await registerMediaServer(app, {
    dataDir: config.dataDir,
    getPublicBaseUrl: () => baseUrl,
  });

  // Single-asset generation (desktop image/video galleries) — runs one
  // GEN_TEXT_TO_IMAGE / GEN_TEXT_TO_VIDEO node through the engine with BYOK and
  // stores the result on disk (then visible via the asset list/single routes).
  const generateAsset = createLocalGenerator({
    dataDir: config.dataDir,
    store,
    getPublicBaseUrl: () => baseUrl,
    getEnginePorts,
    userId: LOCAL_USER_ID,
  });
  app.post<{ Body: GenerateAssetInput }>(
    '/api/iris/assets/generate',
    async (req, reply) => {
      const result = await generateAsset(req.body ?? {});
      if (result.status !== 'completed') {
        // Local host = the user runs it with their own keys, so they are the
        // operator: the provider's own text / reason rides along for
        // debugging next to our short text and IRIS_GEN_* code.
        return reply.code(400).send({
          error: result.error?.message ?? 'Generation failed',
          code: result.error?.code,
          retryable: result.error?.retryable,
          providerMessage: result.error?.providerMessage,
          reason: result.error?.reason,
        });
      }
      const assetId = result.assets[0]?.id;
      const asset = assetId
        ? await readLocalAsset(config.dataDir, baseUrl, assetId)
        : null;
      if (!asset) {
        return reply
          .code(500)
          .send({ error: 'Generation produced no stored asset' });
      }
      return asset;
    },
  );

  // Import a user's local file into the disk asset store (gallery "Upload").
  const importAsset = createLocalImporter({
    dataDir: config.dataDir,
    store,
    getPublicBaseUrl: () => baseUrl,
    getEnginePorts,
    userId: LOCAL_USER_ID,
  });
  app.post<{ Body: ImportAssetInput }>(
    '/api/iris/assets/import',
    async (req, reply) => {
      if (!req.body?.base64) {
        return reply.code(400).send({ error: 'Missing file data' });
      }
      const result = await importAsset(req.body);
      if (!result.success || !result.asset) {
        return reply
          .code(400)
          .send({ error: result.error ?? 'Import failed' });
      }
      const asset = await readLocalAsset(config.dataDir, baseUrl, result.asset.id);
      if (!asset) {
        return reply.code(500).send({ error: 'Import produced no stored asset' });
      }
      return asset;
    },
  );

  // ── Video-editor projects (local JSON store) ────────────────────────────────
  // Bare-entity responses (the desktop apiClient wraps them in {success,data}).
  // Export is omitted: the desktop renders locally via Electron FFmpeg IPC.
  const projects = new LocalProjectStore(config.dataDir, LOCAL_USER_ID);
  const notFound = (reply: FastifyReply) =>
    reply.code(404).send({ error: 'Project not found' });

  app.get('/api/video-projects', async () => projects.list());
  app.post<{ Body: Record<string, unknown> }>(
    '/api/video-projects',
    async req => projects.create(req.body ?? {}),
  );
  app.get<{ Params: { id: string } }>(
    '/api/video-projects/:id',
    async (req, reply) =>
      (await projects.get(req.params.id)) ?? notFound(reply),
  );
  app.get<{ Params: { externalId: string } }>(
    '/api/video-projects/by-asset/:externalId',
    async (req, reply) =>
      (await projects.findByAsset(req.params.externalId)) ?? notFound(reply),
  );
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/video-projects/:id',
    async (req, reply) =>
      (await projects.update(req.params.id, req.body ?? {})) ?? notFound(reply),
  );
  app.delete<{ Params: { id: string } }>(
    '/api/video-projects/:id',
    async (req, reply) => {
      const ok = await projects.remove(req.params.id);
      return ok ? { success: true } : notFound(reply);
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/video-projects/:id/duplicate',
    async (req, reply) =>
      (await projects.duplicate(req.params.id)) ?? notFound(reply),
  );
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/video-projects/:id/timeline',
    async (req, reply) =>
      (await projects.saveTimeline(req.params.id, req.body ?? {})) ??
      notFound(reply),
  );
  app.get<{ Params: { id: string } }>(
    '/api/video-projects/:id/media',
    async req => projects.getMediaPool(req.params.id),
  );
  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/api/video-projects/:id/media',
    async (req, reply) =>
      (await projects.addMedia(req.params.id, req.body ?? {})) ??
      notFound(reply),
  );
  app.delete<{ Params: { id: string; mediaId: string } }>(
    '/api/video-projects/:id/media/:mediaId',
    async (req, reply) => {
      const ok = await projects.removeMedia(req.params.id, req.params.mediaId);
      return ok ? { success: true } : notFound(reply);
    },
  );
  app.patch<{ Params: { id: string; mediaId: string }; Body: Record<string, unknown> }>(
    '/api/video-projects/:id/media/:mediaId/proxy',
    async (req, reply) =>
      (await projects.updateMediaProxy(
        req.params.id,
        req.params.mediaId,
        req.body ?? {},
      )) ?? notFound(reply),
  );

  // ── Health ────────────────────────────────────────────────────────────────
  app.get('/api/health', async () => ({
    status: 'ok',
    providers: config.configuredProviders,
  }));

  // ── Runtime BYOK key push (desktop daemon only, token-guarded) ──────────────
  // The desktop app pushes provider keys here when the user sets/clears them in
  // Settings, so a long-lived daemon picks up changes without a restart. Keys
  // are loopback-only + token-guarded so other local processes can't inject them.
  if (options.runtimeKeyToken) {
    app.post<{ Body: { keys?: Record<string, string | null> } }>(
      '/api/iris/runtime/keys',
      async (req, reply) => {
        if (!tokenMatches(req.headers[DAEMON_TOKEN_HEADER], options.runtimeKeyToken)) {
          return reply.code(403).send({ error: 'Forbidden' });
        }
        const keys = req.body?.keys ?? {};
        for (const [envVar, value] of Object.entries(keys)) {
          if (value) process.env[envVar] = value;
          else delete process.env[envVar];
        }
        // Recompute which providers are configured (cosmetic / health surface).
        config.configuredProviders = Object.entries(API_KEY_ENV_MAPPING)
          .filter(([, envVar]) => !!process.env[envVar])
          .map(([provider]) => provider);
        return { ok: true, providers: config.configuredProviders };
      },
    );
  }

  // ── Workflows ───────────────────────────────────────────────────────────────
  app.get('/api/iris/workflows', async () => {
    return { workflows: await store.listWorkflows() };
  });

  app.post<{
    Body: {
      name?: string;
      /** Optional id chosen by the embedder; 409 when it is taken. */
      id?: string;
      nodes?: EngineWorkflowNodeRow[];
      edges?: EngineWorkflowEdgeRow[];
    };
  }>('/api/iris/workflows', async (req, reply) => {
    const id = req.body?.id;
    if (id !== undefined) {
      if (!isValidWorkflowId(id)) {
        return reply.code(400).send({ error: 'Invalid workflow id', code: 'INVALID_ID' });
      }
      if (await store.getWorkflow(id)) {
        return reply.code(409).send({ error: 'A workflow with this id exists', code: 'ID_TAKEN' });
      }
    }
    const wf = await store.createWorkflow({
      id,
      name: req.body?.name,
      userId: LOCAL_USER_ID,
      nodes: req.body?.nodes,
      edges: req.body?.edges,
    });
    return { workflow: wf };
  });

  app.get<{ Params: { id: string } }>(
    '/api/iris/workflows/:id',
    async (req, reply) => {
      const wf = await store.getWorkflow(req.params.id);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return { workflow: wf };
    },
  );

  // Whole-document save in one atomic write (W-19). `baseRevision` is the
  // revision the editor loaded; a stale one gets 409 and nothing is written.
  app.put<{
    Params: { id: string };
    Body: { doc?: unknown; baseRevision?: number };
  }>('/api/iris/workflows/:id', async (req, reply) => {
    const body = req.body ?? {};
    if (!body.doc || typeof body.doc !== 'object') {
      return reply.code(400).send({ error: 'doc is required', code: 'INVALID_DOC' });
    }
    const base =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : undefined;
    const result = await store.saveDoc(req.params.id, body.doc, base);
    if ('notFound' in result) return reply.code(404).send({ error: 'Workflow not found' });
    if (!result.ok) {
      return reply.code(409).send({
        error: 'The workflow changed since it was loaded',
        code: 'REVISION_CONFLICT',
        revision: result.revision,
      });
    }
    return { workflow: result.workflow, revision: result.revision };
  });

  app.get<{ Params: { id: string } }>(
    '/api/iris/workflows/:id/doc',
    async (req, reply) => {
      const doc = await store.getWorkflowDoc(req.params.id);
      if (!doc) return reply.code(404).send({ error: 'Workflow not found' });
      return { doc };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: Partial<{
      name: string;
      status: string;
      nodes: EngineWorkflowNodeRow[];
      edges: EngineWorkflowEdgeRow[];
      outputBucket: Record<string, unknown> | null;
      outputPath: string | null;
    }>;
  }>('/api/iris/workflows/:id', async (req, reply) => {
    const wf = await store.updateWorkflow(req.params.id, req.body ?? {});
    if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
    return { workflow: wf };
  });

  app.delete<{ Params: { id: string } }>(
    '/api/iris/workflows/:id',
    async (req, reply) => {
      const ok = await store.deleteWorkflow(req.params.id);
      if (!ok) return reply.code(404).send({ error: 'Workflow not found' });
      return { success: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/iris/workflows/:id/clone',
    async (req, reply) => {
      const wf = await store.cloneWorkflow(req.params.id);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return { workflow: wf };
    },
  );

  // ── Nodes / edges (editor bulk save) ────────────────────────────────────────
  app.put<{ Params: { id: string }; Body: { nodes: EngineWorkflowNodeRow[] } }>(
    '/api/iris/workflows/:id/nodes',
    async (req, reply) => {
      const wf = await store.setNodes(req.params.id, req.body?.nodes ?? []);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return { workflow: wf };
    },
  );

  app.delete<{ Params: { id: string }; Body: { nodeIds: string[] } }>(
    '/api/iris/workflows/:id/nodes',
    async (req, reply) => {
      const wf = await store.deleteNodes(req.params.id, req.body?.nodeIds ?? []);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return { workflow: wf };
    },
  );

  app.put<{ Params: { id: string }; Body: { edges: EngineWorkflowEdgeRow[] } }>(
    '/api/iris/workflows/:id/edges',
    async (req, reply) => {
      const wf = await store.setEdges(req.params.id, req.body?.edges ?? []);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return { workflow: wf };
    },
  );

  app.delete<{ Params: { id: string }; Body: { edgeIds: string[] } }>(
    '/api/iris/workflows/:id/edges',
    async (req, reply) => {
      const wf = await store.deleteEdges(req.params.id, req.body?.edgeIds ?? []);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return { workflow: wf };
    },
  );

  // ── Execute / validate ──────────────────────────────────────────────────────
  app.post<{
    Params: { id: string };
    Body: {
      inputs?: Record<string, unknown>;
      trigger?: ExecutionOptions['trigger'];
      /** Node result cache: false = read off, write on ("ignore cache"). */
      useCache?: boolean;
      /** Run these nodes even on a cache hit ("re-run from here"). */
      forceNodeIds?: string[];
      /** Run only this node and its ancestors ("run up to here"). */
      endNodeId?: string;
      /** Legacy alias of forceNodeIds=[startNodeId]. */
      startNodeId?: string;
      /** Run this document (what the editor shows) instead of the saved graph. */
      doc?: unknown;
    };
  }>('/api/iris/workflows/:id/execute', async (req, reply) => {
    const wf = await store.getWorkflow(req.params.id);
    if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
    const body = req.body ?? {};
    const endNodeId =
      typeof body.endNodeId === 'string' && body.endNodeId ? body.endNodeId : undefined;
    const doc =
      body.doc && typeof body.doc === 'object' ? (body.doc as { nodes?: unknown }) : undefined;
    const knownNode = (id: string) =>
      doc && Array.isArray(doc.nodes)
        ? doc.nodes.some(n => (n as { id?: string; nodeId?: string })?.id === id || (n as { nodeId?: string })?.nodeId === id)
        : wf.nodes.some(n => n.nodeId === id);
    if (endNodeId && !knownNode(endNodeId)) {
      return reply.code(400).send({ error: 'Node not found', code: 'INVALID_NODE' });
    }
    const forceNodeIds = Array.isArray(body.forceNodeIds)
      ? body.forceNodeIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    try {
      const execution = await engine.execute(req.params.id, LOCAL_USER_ID, {
        inputs: body.inputs,
        trigger: body.trigger ?? { type: 'manual' },
        useCache: typeof body.useCache === 'boolean' ? body.useCache : undefined,
        forceNodeIds,
        endNodeId,
        startNodeId:
          typeof body.startNodeId === 'string' && body.startNodeId
            ? body.startNodeId
            : undefined,
        doc,
      });
      return {
        executionId: execution.id,
        status: execution.status,
        message: '',
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Execution failed';
      return reply.code(400).send({
        error: message,
        // e.g. an endNodeId inside a loop body (engine re-check)
        ...(message.startsWith('INVALID_NODE:') ? { code: 'INVALID_NODE' } : {}),
      });
    }
  });

  app.post<{
    Params: { id: string };
    Body?: {
      nodes?: Array<{
        nodeId: string;
        type: string;
        label?: string;
        config?: Record<string, unknown>;
      }>;
      edges?: EngineWorkflowEdgeRow[];
    };
  }>('/api/iris/workflows/:id/validate', async (req, reply) => {
    const stored = await store.getWorkflow(req.params.id);
    if (!stored) return reply.code(404).send({ error: 'Workflow not found' });

    // The editor posts its current (possibly unsaved) graph; fall back to the
    // stored graph when no body is provided.
    const bodyNodes = req.body?.nodes;
    const nodes: typeof stored.nodes = bodyNodes
      ? (bodyNodes.map(n => ({
          id: n.nodeId,
          nodeId: n.nodeId,
          type: n.type,
          label: n.label ?? '',
          config: n.config ?? {},
          inputPorts: [],
          outputPorts: [],
        })) as unknown as typeof stored.nodes)
      : stored.nodes;
    const edges = req.body?.edges ?? stored.edges;

    if (nodes.length === 0) {
      return {
        valid: false,
        errors: ['Workflow is empty — add at least one node.'],
        warnings: [],
      };
    }

    const graph = traverser.buildGraph(
      nodes.map(n => ({
        id: n.id || n.nodeId,
        nodeId: n.nodeId,
        type: n.type,
        config: n.config,
        provider: null,
      })),
      edges,
    );
    const structural = traverser.validateGraph(graph);
    const semantic = validateWorkflowSemantics({ ...stored, nodes, edges });
    const errors = [...structural.errors, ...semantic];
    return { valid: errors.length === 0, errors, warnings: [] };
  });

  // ── Schedule (cron) ─────────────────────────────────────────────────────────
  // Static presets + timezones for the editor's schedule picker.
  app.get('/api/iris/schedule/presets', async () => ({
    presets: CRON_PRESETS,
    timezones: supportedTimezones(),
  }));

  app.get<{ Params: { id: string } }>(
    '/api/iris/workflows/:id/schedule',
    async (req, reply) => {
      const wf = await store.getWorkflow(req.params.id);
      if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
      return {
        enabled: wf.scheduleEnabled ?? false,
        cron: wf.scheduleCron ?? null,
        timezone: wf.scheduleTimezone ?? 'UTC',
        nextRun: wf.scheduleNextRun ?? null,
        lastRun: wf.scheduleLastRun ?? null,
      };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { enabled?: boolean; cron?: string | null; timezone?: string };
  }>('/api/iris/workflows/:id/schedule', async (req, reply) => {
    const wf = await store.getWorkflow(req.params.id);
    if (!wf) return reply.code(404).send({ error: 'Workflow not found' });

    const enabled = req.body?.enabled ?? wf.scheduleEnabled ?? false;
    const cron =
      req.body?.cron !== undefined ? req.body.cron : (wf.scheduleCron ?? null);
    const timezone =
      req.body?.timezone ?? wf.scheduleTimezone ?? 'UTC';

    if (enabled) {
      if (!cron) {
        return reply
          .code(400)
          .send({ error: 'A cron expression is required to enable scheduling' });
      }
      const check = validateCron(cron, timezone, 1);
      if (!check.valid) {
        return reply.code(400).send({ error: check.error ?? 'Invalid cron' });
      }
    }

    const next = enabled && cron ? nextRunTime(cron, timezone) : null;
    const updated = await store.updateSchedule(req.params.id, {
      enabled,
      cron,
      timezone,
      nextRun: next ? next.toISOString() : null,
    });
    return {
      enabled: updated?.scheduleEnabled ?? false,
      cron: updated?.scheduleCron ?? null,
      timezone: updated?.scheduleTimezone ?? 'UTC',
      nextRun: updated?.scheduleNextRun ?? null,
      lastRun: updated?.scheduleLastRun ?? null,
    };
  });

  app.post<{
    Params: { id: string };
    Body: { cron: string; timezone?: string; count?: number };
  }>('/api/iris/workflows/:id/schedule/preview', async req => {
    const { cron, timezone = 'UTC', count = 5 } = req.body ?? { cron: '' };
    return validateCron(cron, timezone, count);
  });

  // ── Batch ─────────────────────────────────────────────────────────────────
  app.get('/api/iris/batch', async () => ({ jobs: await batch.listJobs() }));

  app.post<{ Body: CreateBatchInput }>('/api/iris/batch', async (req, reply) => {
    const body = req.body;
    if (!body?.workflowId || !Array.isArray(body?.rows)) {
      return reply
        .code(400)
        .send({ error: 'workflowId and rows[] are required' });
    }
    const wf = await store.getWorkflow(body.workflowId);
    if (!wf) return reply.code(404).send({ error: 'Workflow not found' });
    const job = await batch.createJob(body);
    return { job };
  });

  app.get<{ Params: { id: string } }>(
    '/api/iris/batch/:id',
    async (req, reply) => {
      const job = await batch.getJob(req.params.id);
      if (!job) return reply.code(404).send({ error: 'Batch job not found' });
      return { job };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: Partial<{
      name: string;
      concurrency: number;
      stopOnError: boolean;
      rowDelayMs: number;
      maxRetries: number;
    }>;
  }>('/api/iris/batch/:id', async (req, reply) => {
    const job = await batch.updateJob(req.params.id, req.body ?? {});
    if (!job) return reply.code(404).send({ error: 'Batch job not found' });
    return { job };
  });

  app.delete<{ Params: { id: string } }>(
    '/api/iris/batch/:id',
    async (req, reply) => {
      const ok = await batch.deleteJob(req.params.id);
      if (!ok) return reply.code(404).send({ error: 'Batch job not found' });
      return { success: true };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/iris/batch/:id/status',
    async (req, reply) => {
      const status = await batch.jobStatus(req.params.id);
      if (!status) return reply.code(404).send({ error: 'Batch job not found' });
      return status;
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/iris/batch/:id/rows',
    async (req, reply) => {
      const job = await batch.getJob(req.params.id);
      if (!job) return reply.code(404).send({ error: 'Batch job not found' });
      return { rows: job.rows };
    },
  );

  // Lifecycle actions share a shape: { job } or 404.
  const batchAction =
    (fn: (id: string) => Promise<unknown>) =>
    async (
      req: { params: { id: string } },
      reply: { code: (n: number) => { send: (b: unknown) => unknown } },
    ) => {
      const job = await fn(req.params.id);
      if (!job) return reply.code(404).send({ error: 'Batch job not found' });
      return { job };
    };

  app.post<{ Params: { id: string } }>(
    '/api/iris/batch/:id/start',
    batchAction(id => batch.start(id)),
  );
  app.post<{ Params: { id: string } }>(
    '/api/iris/batch/:id/pause',
    batchAction(id => batch.pause(id)),
  );
  app.post<{ Params: { id: string } }>(
    '/api/iris/batch/:id/resume',
    batchAction(id => batch.resume(id)),
  );
  app.post<{ Params: { id: string } }>(
    '/api/iris/batch/:id/cancel',
    batchAction(id => batch.cancel(id)),
  );
  app.post<{ Params: { id: string } }>(
    '/api/iris/batch/:id/retry',
    batchAction(id => batch.retryFailed(id)),
  );

  // ── Executions ──────────────────────────────────────────────────────────────
  app.get<{ Querystring: { workflowId?: string } }>(
    '/api/iris/executions',
    async req => {
      return { executions: await store.listExecutions(req.query?.workflowId) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/iris/executions/:id/status',
    async (req, reply) => {
      const exec = await store.getExecution(req.params.id);
      if (!exec) return reply.code(404).send({ error: 'Execution not found' });
      return {
        id: exec.id,
        workflowId: exec.workflowId,
        status: exec.status,
        startedAt: exec.startedAt,
        completedAt: exec.completedAt,
        outputAssets: exec.outputAssets,
        totalTokensUsed: exec.totalTokensUsed,
        estimatedCost: exec.estimatedCost,
        errorMessage: exec.errorMessage,
        errorNodeId: exec.errorNodeId,
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/iris/executions/:id/nodes',
    async (req, reply) => {
      const exec = await store.getExecution(req.params.id);
      if (!exec) return reply.code(404).send({ error: 'Execution not found' });
      return { nodeResults: Object.values(exec.nodeResults) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/iris/executions/:id/logs',
    async (req, reply) => {
      const exec = await store.getExecution(req.params.id);
      if (!exec) return reply.code(404).send({ error: 'Execution not found' });
      return { logs: exec.logs };
    },
  );

  // Full value of one node output port (events only carry a 2 KB preview).
  app.get<{ Params: { id: string; nodeId: string; port: string } }>(
    '/api/iris/executions/:id/nodes/:nodeId/output/:port',
    async (req, reply) => {
      const exec = await store.getExecution(req.params.id);
      const result = exec?.nodeResults[req.params.nodeId];
      const outputs = result?.outputData ?? {};
      if (!exec || !result || !Object.prototype.hasOwnProperty.call(outputs, req.params.port)) {
        return reply.code(404).send({ error: 'Output not found' });
      }
      return { value: outputs[req.params.port] };
    },
  );

  // Execution events over SSE (replaces 1 s polling for event-aware clients).
  // Resume with `Last-Event-ID` or `?after=<seq>`; the stream ends after
  // `exec.finished`. A client that lost the buffer window re-reads
  // `/executions/:id/status` and `/nodes` once.
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    '/api/iris/executions/:id/events',
    async (req, reply) => {
      const exec = await store.getExecution(req.params.id);
      if (!exec) return reply.code(404).send({ error: 'Execution not found' });
      const lastId = req.headers['last-event-id'];
      const after = Number(
        (Array.isArray(lastId) ? lastId[0] : lastId) ?? req.query?.after ?? 0,
      );
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        ...corsHeadersFor(reply),
      });
      res.write(': iris-flow events\n\n');
      let unsubscribe: () => void = () => undefined;
      const end = () => {
        unsubscribe();
        clearInterval(keepAlive);
        if (!res.writableEnded) res.end();
      };
      const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
      keepAlive.unref?.();
      unsubscribe = events.subscribe(
        req.params.id,
        Number.isFinite(after) && after > 0 ? after : 0,
        event => {
          res.write(`id: ${event.seq}\nevent: ${event.t}\ndata: ${JSON.stringify(event)}\n\n`);
          if (event.t === 'exec.finished') setImmediate(end);
        },
      );
      // Finished before this host saw it (e.g. restarted): nothing will come.
      const terminal = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT'];
      if (terminal.includes(exec.status) && events.replay(req.params.id, 0).length === 0) {
        const status = exec.status as 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMEOUT';
        res.write(
          `id: 0\nevent: exec.finished\ndata: ${JSON.stringify({ t: 'exec.finished', executionId: exec.id, status, seq: 0 })}\n\n`,
        );
        end();
      }
      req.raw.on('close', end);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/iris/executions/:id/cancel',
    async req => {
      const cancelled = await engine.cancel(req.params.id);
      return { success: cancelled };
    },
  );

  // ── Token costs (no-op locally — unmetered) ─────────────────────────────────
  app.get('/api/iris/token-costs', async () => ({ costs: {}, unmetered: true }));

  // ── Editor static serving ──────────────────────────────────────────────────
  // Serve the built `iris-editor` SPA. Resolve its dist via the package (the
  // forward-looking shared editor), falling back to a bundled `web/` dir, then
  // a minimal landing page if neither is built.
  const editorDir = await resolveEditorDir();

  if (editorDir) {
    await app.register(fastifyStatic, {
      root: editorDir,
      prefix: '/',
      // This (second) registration decorates `reply.sendFile` for the SPA
      // fallback below; the media-server's `/public/` registration set
      // decorateReply:false to avoid the duplicate-decorator error.
      decorateReply: true,
    });
    app.setNotFoundHandler((req, reply) => {
      // Real 404 for API + static asset paths; SPA fallback for everything else.
      const url = req.raw.url ?? '';
      if (
        url.startsWith('/api/') ||
        url.startsWith('/public/') ||
        url.startsWith('/assets/')
      ) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html', editorDir);
    });
  } else {
    app.get('/', async (_req, reply) => {
      reply.header('Content-Type', 'text/html');
      return reply.send(landingPage(config));
    });
  }

  return app;
}

/** Locate the built editor SPA: the `iris-editor` package's dist, or a bundled
 *  `web/` dir next to this package. Returns null if neither has an index.html. */
async function resolveEditorDir(): Promise<string | null> {
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('iris-editor/package.json');
    candidates.push(path.join(path.dirname(pkg), 'dist'));
  } catch {
    // iris-editor not installed — fall back to the bundled web/ dir.
  }
  candidates.push(path.resolve(__dirname, '..', 'web'));

  for (const dir of candidates) {
    const ok = await fs
      .access(path.join(dir, 'index.html'))
      .then(() => true)
      .catch(() => false);
    if (ok) return dir;
  }
  return null;
}

function landingPage(config: ResolvedConfig): string {
  const providers = config.configuredProviders.length
    ? config.configuredProviders.join(', ')
    : 'none configured';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>iris-flow</title>
    <style>
      body { font-family: system-ui, sans-serif; background: #0A0A0A; color: #F4F4F5;
             display: grid; place-items: center; min-height: 100vh; margin: 0; }
      .card { max-width: 560px; padding: 2rem; line-height: 1.6; }
      code { background: #1c1c1e; padding: 0.15em 0.4em; border-radius: 6px; }
      a { color: #9CA3AF; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>iris-flow</h1>
      <p>The local workflow engine is running, but the <code>iris-editor</code>
         build wasn't found. Build it with
         <code>pnpm --filter iris-editor build</code> and reload.</p>
      <p>The REST API is live under <code>/api/iris/*</code> — create a workflow,
         add nodes/edges, then <code>POST /api/iris/workflows/:id/execute</code>.</p>
      <p>Configured providers (BYOK): <strong>${providers}</strong></p>
      <p>Health: <a href="/api/health">/api/health</a></p>
    </div>
  </body>
</html>`;
}

/** CORS headers @fastify/cors already put on the reply (lost on hijack). */
function corsHeadersFor(reply: FastifyReply): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['access-control-allow-origin', 'access-control-allow-credentials', 'vary']) {
    const value = reply.getHeader(name);
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}
