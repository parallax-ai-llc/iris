/**
 * Parallax Iris - Workflow Engine
 * Main orchestrator for workflow execution
 */

import { EventEmitter } from 'events';
import {
  ExecutionOptions,
  ExecutionState,
  WorkflowGraph,
  NodeResult,
  AssetReference,
  GraphNode,
  IrisExecutionStatus,
  IrisTriggerType,
} from './types.js';
import {
  WorkflowStore,
  EngineExecution,
  EngineExecutionResult,
  EngineWorkflowData,
  EngineWorkflowEdgeRow,
  EngineWorkflowNodeRow,
  WorkflowRunOutcome,
  NodeCacheEntry,
} from './workflow-store.js';
import { NodeExecutorHost } from './node-host.js';
import {
  DEFAULT_EXECUTION_TIMEOUT,
  MAX_NODE_RETRIES,
  RETRY_DELAY_BASE,
  MAX_LOOP_ITERATIONS_TOTAL,
  LOOP_ITERATION_MIN_DELAY_MS,
} from './execution-constants.js';
import { WorkflowNotFoundError, ExecutionFailedError } from './errors.js';
import { GraphTraverser } from './graph-traverser.js';
import {
  createSkippedResult,
  isConnectionLive,
  shouldSkipNode,
} from './branch-pruning.js';
import { NodeExecutor } from './node-executor.js';
import {
  abortableSleep,
  isAbortError,
  runWithAbortSignal,
} from './abort-scope.js';
import {
  checkGraph,
  migrateWorkflowDocWithReport,
  workflowDocGraphJson,
} from 'iris-nodes';
import {
  collectCacheAssetIds,
  computeNodeCacheKey,
  isNodeCacheable,
  sha256Hex,
  outputsWithinSizeLimit,
  resolveConfigForCacheKey,
} from './node-cache.js';
import { isValidAssetId, resolveRunAsset } from './asset-access.js';

/** Events emitted by the workflow engine */
export interface WorkflowEngineEvents {
  /** `docHash`: sha256 of the graph that runs (compare runs with documents). */
  'execution:started': { executionId: string; workflowId: string; docHash?: string };
  'execution:completed': {
    executionId: string;
    status: string;
    assets: AssetReference[];
    duration: number;
  };
  'execution:cancelled': { executionId: string };
  'execution:error': { executionId: string; error: string };
  /** Emitted whenever an execution ends as failed (node failure, timeout, or
   *  unexpected crash). Hosts use it to dispatch TRIGGER_ERROR handler
   *  workflows — `triggerData` carries the failed run's trigger payload so
   *  dispatchers can skip error-handler runs (`__errorHandler` flag). */
  'execution:failed': {
    executionId: string;
    workflowId: string;
    userId: string;
    workflowName?: string;
    error: { nodeId: string; message: string; code?: string };
    triggerData: Record<string, unknown>;
  };
  'node:started': { executionId: string; nodeId: string };
  /** `cached: true` when the result was reused from the node result cache. */
  'node:completed': {
    executionId: string;
    nodeId: string;
    result: NodeResult;
    cached?: boolean;
  };
  'node:failed': { executionId: string; nodeId: string; error: string };
  'node:progress': {
    executionId: string;
    nodeId: string;
    percent: number;
    message?: string;
  };
}

export class WorkflowEngine extends EventEmitter {
  private store: WorkflowStore;
  private nodeHost: NodeExecutorHost;
  private graphTraverser: GraphTraverser;
  private nodeExecutor: NodeExecutor;

  /** Active executions (for cancellation) */
  private activeExecutions: Map<string, ExecutionState> = new Map();

  /**
   * @param store    persistence seam (workflows / executions / node results /
   *                 logs / stats) — owns the `nodeId ↔ row id` mapping.
   * @param nodeHost media / assets / usage / transcription host the node
   *                 executor + heavy handlers run against.
   */
  constructor(store: WorkflowStore, nodeHost: NodeExecutorHost) {
    super();
    this.store = store;
    this.nodeHost = nodeHost;
    this.graphTraverser = new GraphTraverser();
    this.nodeExecutor = new NodeExecutor(nodeHost);
  }

  /**
   * Execute a workflow
   */
  async execute(
    workflowId: string,
    userId: string,
    options: ExecutionOptions = {}
  ): Promise<EngineExecution> {
    // 1. Load workflow with nodes and edges, then read the graph through the
    //    v2 document rules (or run the caller's document snapshot).
    const stored = await this.loadWorkflow(workflowId);

    // Nodes run as the workflow's owner (credits, assets), so a run may only be
    // started by that owner. This also covers UTIL_SUB_WORKFLOW, whose target
    // id is a plain node setting; someone else's workflow reads as missing.
    if (!stored || stored.userId !== userId) {
      throw new WorkflowNotFoundError(workflowId);
    }
    const { workflow, docHash, graphWarnings } = this.prepareWorkflow(
      stored,
      options.doc
    );

    // 2. Build execution graph
    const graph = this.graphTraverser.buildGraph(
      workflow.nodes,
      workflow.edges
    );

    // 3. Validate graph
    const validation = this.graphTraverser.validateGraph(graph);
    if (!validation.valid) {
      throw new ExecutionFailedError(
        `Invalid workflow: ${validation.errors.join(', ')}`
      );
    }

    // "Run up to here" target must exist (hosts map this to 400 INVALID_NODE).
    if (options.endNodeId && !graph.nodes.has(options.endNodeId)) {
      throw new ExecutionFailedError(`INVALID_NODE: ${options.endNodeId}`);
    }
    // A loop-body node cannot be a run-to target: the loop always runs its
    // whole body (siblings included), so the target would not limit the run.
    if (
      options.endNodeId &&
      this.collectLoopBodyNodes(graph).has(options.endNodeId)
    ) {
      throw new ExecutionFailedError(
        `INVALID_NODE: ${options.endNodeId} (inside a loop body; run the loop node instead)`
      );
    }

    // 4. Create execution record
    const execution = await this.store.createExecution({
      workflowId,
      userId,
      triggerType: this.mapTriggerType(options.trigger?.type),
      triggerData: options.trigger?.data ?? {},
      inputData: options.inputs ?? {},
      batchJobId: options.batchJobId,
    });

    // 5. Initialize execution state
    // Merge trigger data into variables so it's accessible by nodes
    const triggerData = options.trigger?.data ?? {};
    const initialVariables = {
      ...options.inputs,
      ...triggerData,
      // Also store as _triggerInput for explicit access
      _triggerInput:
        (triggerData as Record<string, unknown>).inputValue ?? null,
      _triggerType:
        (triggerData as Record<string, unknown>).inputType ?? 'text',
    };

    const state: ExecutionState = {
      id: execution.id,
      workflowId,
      userId,
      status: 'pending',
      completedNodes: new Set(),
      nodeResults: new Map(),
      variables: new Map(Object.entries(initialVariables)),
      assets: [],
      startTime: Date.now(),
      totalTokens: 0,
      totalCost: 0,
      abortController: new AbortController(),
      docHash,
    };

    this.activeExecutions.set(execution.id, state);

    // 6. Run execution in background. Everything the run awaits sees its
    //    abort signal (provider fetches, poll sleeps), see abort-scope.ts.
    const warnings = [
      ...graphWarnings,
      ...(graph.droppedEdges ?? []).map(
        edgeId =>
          `Connection ${edgeId} points at a node that does not exist and was ignored`
      ),
    ];
    runWithAbortSignal(state.abortController!.signal, () =>
      this.runExecution(execution.id, workflow, graph, state, options, warnings)
    ).catch(error => {
      this.handleExecutionError(execution.id, error);
    });

    return execution;
  }

  /**
   * Main execution loop
   */
  private async runExecution(
    executionId: string,
    workflow: Awaited<ReturnType<typeof this.loadWorkflow>>,
    graph: WorkflowGraph,
    state: ExecutionState,
    options: ExecutionOptions,
    graphWarnings: string[] = []
  ): Promise<void> {
    if (!workflow) return;

    const timeout = options.timeout ?? DEFAULT_EXECUTION_TIMEOUT;
    const timeoutTimer = setTimeout(() => {
      state.status = 'failed';
      state.error = {
        nodeId: state.currentNodeId ?? 'unknown',
        message: 'Execution timed out',
        code: 'TIMEOUT',
      };
      // Stop the provider call in flight, not only the next node (R-03).
      state.abortController?.abort('timeout');
    }, timeout);

    try {
      // Update status to running
      state.status = 'running';
      await this.updateExecutionStatus(executionId, 'RUNNING');

      // Log execution start
      await this.createLog(executionId, {
        eventType: 'EXECUTION_START',
        message: `Started workflow execution: ${workflow.name}`,
        data: {
          workflowId: state.workflowId,
          inputs: options.inputs,
          docHash: state.docHash,
          fromSnapshot: options.doc !== undefined,
        },
      });

      // Structural problems that do not stop the run (orphan or dangling
      // connections, missing ports) are logged instead of dropped silently.
      for (const warning of graphWarnings) {
        await this.createLog(executionId, {
          level: 'WARN',
          eventType: 'GRAPH_WARNING',
          message: warning,
        });
      }

      this.emit('execution:started', {
        executionId,
        workflowId: state.workflowId,
        docHash: state.docHash,
      });

      // Get execution order. The whole graph runs (upstream results come from
      // the node result cache when unchanged); "run up to here" (`endNodeId`)
      // limits the run to that node and its ancestors.
      let executionOrder: string[] = graph.topologicalOrder;
      if (options.endNodeId) {
        const included = new Set<string>([
          ...this.graphTraverser.getDependencies(graph, options.endNodeId),
          options.endNodeId,
        ]);
        executionOrder = graph.topologicalOrder.filter(id => included.has(id));

        // The end node is never inside a loop body (execute() rejects that).
        // When a loop is an ancestor of the end node, the loop runs as a whole
        // (its entire body, even nodes that are not ancestors of the end
        // node), so those body nodes are not pre-skipped.
        const runByLoop = this.collectLoopBodyNodes(
          graph,
          executionOrder.filter(id => graph.nodes.get(id)?.type === 'UTIL_LOOP')
        );

        for (const nodeId of graph.topologicalOrder) {
          if (included.has(nodeId) || runByLoop.has(nodeId)) continue;
          const skipped = createSkippedResult(nodeId);
          await this.persistAggregatedResult(
            executionId,
            workflow,
            nodeId,
            skipped
          );
          state.nodeResults.set(nodeId, skipped);
          state.completedNodes.add(nodeId);
          await this.createLog(executionId, {
            nodeId,
            eventType: 'NODE_SKIPPED',
            message: `Skipped node (outside run-to target): ${nodeId}`,
            data: { nodeType: graph.nodes.get(nodeId)?.type },
          });
          this.emit('node:completed', {
            executionId,
            nodeId,
            result: skipped,
          });
        }
      }

      // Node result cache: which nodes must run even on a cache hit.
      // `startNodeId` is the legacy spelling of forceNodeIds=[startNodeId].
      // Unknown ids, non-cacheable nodes and loop-body nodes (the body never
      // reads the cache) are ignored (not an error).
      const forceSet = new Set<string>();
      const loopBodyNodes = this.collectLoopBodyNodes(graph);
      for (const id of [
        ...(options.forceNodeIds ?? []),
        ...(options.startNodeId ? [options.startNodeId] : []),
      ]) {
        const forcedNode = graph.nodes.get(id);
        if (!forcedNode) continue;
        if (loopBodyNodes.has(id)) continue;
        if (!isNodeCacheable(forcedNode.type, forcedNode.config)) continue;
        forceSet.add(id);
      }

      // Track nodes already executed as part of a loop body (skip in main pass)
      const skipNodes = new Set<string>();

      // Execute nodes in order
      for (const nodeId of executionOrder) {
        // Check cancellation (cast to check all possible status values)
        if ((state.status as string) === 'cancelled') {
          break;
        }

        // Check timeout
        if (state.error?.code === 'TIMEOUT') {
          break;
        }

        // Skip nodes that were executed as part of a loop body
        if (skipNodes.has(nodeId)) {
          continue;
        }

        // Check if dependencies are satisfied
        const graphNode = graph.nodes.get(nodeId)!;
        const dependenciesMet = Array.from(graphNode.dependencies).every(
          depId => state.completedNodes.has(depId)
        );

        if (!dependenciesMet) {
          throw new ExecutionFailedError(
            `Dependencies not met for node: ${nodeId}`
          );
        }

        // Branch pruning: every incoming edge is dead (source skipped or
        // source port untaken by a gate) → record SKIPPED and move on. The
        // skipped result makes this node's own outgoing edges dead, so the
        // whole untaken branch is pruned transitively.
        if (shouldSkipNode(graphNode, state)) {
          const skipped = createSkippedResult(nodeId);
          await this.persistAggregatedResult(
            executionId,
            workflow,
            nodeId,
            skipped
          );
          state.nodeResults.set(nodeId, skipped);
          state.completedNodes.add(nodeId);
          await this.createLog(executionId, {
            nodeId,
            eventType: 'NODE_SKIPPED',
            message: `Skipped node (untaken branch): ${nodeId}`,
            data: { nodeType: graphNode.type },
          });
          this.emit('node:completed', {
            executionId,
            nodeId,
            result: skipped,
          });
          continue;
        }

        // Execute the node
        state.currentNodeId = nodeId;
        const nodeStartTime = Date.now();

        // Log node start
        await this.createLog(executionId, {
          nodeId,
          eventType: 'NODE_START',
          message: `Started node: ${nodeId}`,
          data: { nodeType: graphNode.type },
        });

        // Loop nodes: fan-out the body subgraph
        if (graphNode.type === 'UTIL_LOOP') {
          const accumulator = new Map<string, NodeResult[]>();
          const loopResult = await this.executeLoopBlock(
            graphNode,
            graph,
            state,
            workflow,
            executionId,
            accumulator
          );

          // Save loop node's own result
          await this.persistAggregatedResult(
            executionId,
            workflow,
            nodeId,
            loopResult
          );
          state.nodeResults.set(nodeId, loopResult);
          state.completedNodes.add(nodeId);
          this.emit('node:completed', {
            executionId,
            nodeId,
            result: loopResult,
          });

          // Save aggregated results for each body node
          for (const [bodyNodeId, iterations] of accumulator) {
            const bodyNodeType = graph.nodes.get(bodyNodeId)?.type;
            const aggregated = this.aggregateIterationResults(
              bodyNodeId,
              iterations,
              bodyNodeType
            );
            await this.persistAggregatedResult(
              executionId,
              workflow,
              bodyNodeId,
              aggregated
            );
            state.nodeResults.set(bodyNodeId, aggregated);
            state.completedNodes.add(bodyNodeId);
            skipNodes.add(bodyNodeId);
            this.emit('node:completed', {
              executionId,
              nodeId: bodyNodeId,
              result: aggregated,
            });
          }

          await this.createLog(executionId, {
            nodeId,
            eventType: 'NODE_END',
            message: `Loop completed: ${(loopResult.outputs?.iterationCount as number) ?? 0} iterations`,
            data: {
              iterationCount: loopResult.outputs?.iterationCount,
              bodySize: accumulator.size,
            },
            duration: Date.now() - nodeStartTime,
          });
          continue;
        }

        // UTIL_SUB_WORKFLOW is intercepted here so it can call execute()
        // recursively with depth + cycle guards. The bare handler in
        // node-executor only emits an error message.
        let result: NodeResult;
        let cacheEligible = false;
        let cacheKey: string | null = null;
        if (graphNode.type === 'UTIL_SUB_WORKFLOW') {
          result = await this.executeSubWorkflow(
            graphNode,
            workflow,
            state,
            options
          );
        } else {
          const nodeData = workflow.nodes.find(n => n.nodeId === nodeId);
          const inputs = this.gatherInputs(graphNode, state, nodeData);

          // Node result cache. The key is computed even when reading is off
          // (useCache:false / forced node) so the fresh result is still
          // written back.
          const nodeConfig = (nodeData?.config ?? {}) as Record<string, unknown>;
          cacheEligible =
            !!nodeData && isNodeCacheable(graphNode.type, nodeConfig);
          if (cacheEligible) {
            try {
              const runVariables = Object.fromEntries(state.variables);
              const assetHashes = await this.resolveAssetHashes(
                inputs,
                nodeConfig,
                workflow.userId
              );
              cacheKey = computeNodeCacheKey({
                type: graphNode.type,
                config: resolveConfigForCacheKey(nodeConfig, runVariables),
                inputs,
                variables: runVariables,
                assetHashes,
              });
            } catch {
              cacheKey = null;
            }
          }
          const readAllowed =
            cacheEligible &&
            cacheKey !== null &&
            options.useCache !== false &&
            !forceSet.has(nodeId);

          if (readAllowed && cacheKey !== null) {
            const entry = await this.readCachedResult(
              executionId,
              state.workflowId,
              workflow.userId,
              nodeId,
              cacheKey
            );
            if (entry) {
              await this.store.startNodeResult(executionId, nodeId, inputs);
              this.emit('node:started', { executionId, nodeId });

              const cachedResult: NodeResult = {
                nodeId,
                status: 'cached',
                outputs: entry.outputData ?? {},
                assets: (Array.isArray(entry.assets)
                  ? entry.assets
                  : []) as AssetReference[],
                usage: { estimatedCost: 0, totalTokens: 0, tokensConsumed: 0 },
                duration: 0,
              };

              for (const [key, value] of Object.entries(cachedResult.outputs)) {
                state.variables.set(`${nodeId}.${key}`, value);
              }
              state.nodeResults.set(nodeId, cachedResult);
              state.completedNodes.add(nodeId);
              // The assets already live in the library — collect them for the
              // run's outputs without saving them again.
              if (cachedResult.assets.length > 0) {
                state.assets.push(...cachedResult.assets);
              }

              await this.createLog(executionId, {
                nodeId,
                eventType: 'NODE_CACHE_HIT',
                message: `cache hit ${nodeData?.label || nodeId}`,
                data: {
                  nodeType: graphNode.type,
                  sourceExecutionId: entry.sourceExecutionId,
                },
              });
              await this.saveNodeResult(executionId, nodeId, cachedResult);
              this.emit('node:completed', {
                executionId,
                nodeId,
                result: cachedResult,
                cached: true,
              });
              continue;
            }
          }

          result = await this.executeNode(
            executionId,
            graphNode,
            graph,
            state,
            workflow,
            inputs
          );
        }

        // Store result
        state.nodeResults.set(nodeId, result);

        // Handle node result
        const nodeDuration = Date.now() - nodeStartTime;

        // Cancelled or timed out while this node ran: record the node as
        // stopped (never cached, never routed to a TRY_CATCH) and end the run
        // with the status cancel() / the timeout already set.
        if (
          state.abortController?.signal.aborted &&
          result.status === 'failed'
        ) {
          const timedOut = state.error?.code === 'TIMEOUT';
          const stopped: NodeResult = {
            ...result,
            error: {
              message: timedOut ? 'Execution timed out' : 'Cancelled',
              code: timedOut ? 'TIMEOUT' : 'CANCELLED',
            },
          };
          state.nodeResults.set(nodeId, stopped);
          await this.saveNodeResult(executionId, nodeId, stopped);
          await this.createLog(executionId, {
            nodeId,
            level: 'WARN',
            eventType: 'NODE_CANCELLED',
            message: `Node stopped: ${stopped.error!.message}`,
            duration: nodeDuration,
          });
          this.emit('node:completed', { executionId, nodeId, result: stopped });
          break;
        }

        if (result.status === 'failed') {
          // Look for a downstream UTIL_TRY_CATCH — if one exists, convert
          // this failure into an error envelope flowing along the edge
          // instead of killing the whole workflow. Retries happen inside
          // executeNode already (MAX_NODE_RETRIES); TRY_CATCH absorbs what
          // remains.
          const tryCatchDownstream = this.hasDownstreamTryCatch(
            graphNode.id,
            graph
          );
          if (
            tryCatchDownstream &&
            result.error?.code !== 'INSUFFICIENT_TOKENS'
          ) {
            const envelope = {
              __irisError: true as const,
              message: result.error?.message ?? 'Unknown error',
              stack: result.error?.stack,
              retryCount: 0,
              code: result.error?.code,
            };
            // Stamp envelope on every declared output port + a sentinel key
            // so gatherInputs picks it up regardless of which port the
            // TRY_CATCH's `input` edge sources from.
            const stampedOutputs: Record<string, unknown> = {
              ...result.outputs,
              __irisError: envelope,
            };
            const sourceGraphNode = graph.nodes.get(graphNode.id);
            if (sourceGraphNode) {
              for (const portId of sourceGraphNode.outputs.keys()) {
                stampedOutputs[portId] = envelope;
              }
            }
            const recovered: NodeResult = {
              ...result,
              status: 'completed',
              outputs: stampedOutputs,
              error: undefined,
            };
            state.nodeResults.set(nodeId, recovered);
            state.completedNodes.add(nodeId);

            await this.createLog(executionId, {
              nodeId,
              level: 'WARN',
              eventType: 'NODE_ERROR_CAUGHT',
              message: `Node failed; routed to downstream UTIL_TRY_CATCH: ${envelope.message}`,
              data: { errorCode: envelope.code },
              duration: nodeDuration,
            });

            this.emit('node:completed', {
              executionId,
              nodeId,
              result: recovered,
            });
            continue;
          }

          // Log node failure
          await this.createLog(executionId, {
            nodeId,
            level: 'ERROR',
            eventType: 'NODE_ERROR',
            message: `Node failed: ${result.error?.message ?? 'Unknown error'}`,
            data: {
              errorCode: result.error?.code,
              errorMessage: result.error?.message,
              stack: result.error?.stack,
            },
            duration: nodeDuration,
          });

          state.status = 'failed';
          state.error = {
            nodeId,
            message: result.error?.message ?? 'Unknown error',
            code: result.error?.code ?? 'UNKNOWN',
          };

          // If tokens are insufficient during automated execution, pause the workflow
          if (
            result.error?.code === 'INSUFFICIENT_TOKENS' &&
            options.trigger?.type &&
            options.trigger.type !== 'manual'
          ) {
            await this.pauseWorkflowDueToInsufficientTokens(
              state.workflowId,
              result.error.requiredTokens,
              result.error.remainingTokens
            );
          }

          // Persist the failure so the node-result row leaves RUNNING.
          // The success path saves further down; without this the row
          // stays RUNNING after the execution is finalized as FAILED.
          await this.saveNodeResult(executionId, nodeId, result);

          break;
        }

        // Log node success
        await this.createLog(executionId, {
          nodeId,
          eventType: 'NODE_END',
          message: `Completed node: ${nodeId}`,
          data: {
            assetsCount: result.assets?.length || 0,
            tokensUsed: result.usage?.totalTokens,
          },
          duration: nodeDuration,
        });

        // Log node result with outputs
        if (result.outputs || (result.assets && result.assets.length > 0)) {
          const resultData: Record<string, unknown> = {};

          // Include text/string outputs
          if (result.outputs) {
            for (const [key, value] of Object.entries(result.outputs)) {
              if (typeof value === 'string') {
                // Truncate long text but keep it readable
                resultData[key] =
                  value.length > 500 ? `${value.substring(0, 500)}...` : value;
              } else if (
                typeof value === 'number' ||
                typeof value === 'boolean'
              ) {
                resultData[key] = value;
              } else if (Array.isArray(value)) {
                resultData[key] = `[Array: ${value.length} items]`;
              } else if (value && typeof value === 'object') {
                resultData[key] = '[Object]';
              }
            }
          }

          // Include asset info with IDs for encrypted access
          if (result.assets && result.assets.length > 0) {
            resultData.assets = result.assets.map(asset => ({
              id: asset.id,
              type: asset.type,
              url: asset.url,
            }));
          }

          await this.createLog(executionId, {
            nodeId,
            eventType: 'NODE_RESULT',
            message: `Node output: ${Object.keys(resultData).join(', ')}`,
            data: resultData,
          });
        }

        // Mark as completed
        state.completedNodes.add(nodeId);

        // Collect assets and save to library
        if (result.assets && result.assets.length > 0) {
          state.assets.push(...result.assets);

          // Save each IMAGE/VIDEO/AUDIO asset to the IrisAsset table
          for (const asset of result.assets) {
            await this.saveAssetToLibrary(
              asset,
              workflow.userId,
              state.workflowId,
              executionId,
              nodeId
            );
          }
        }

        // Track usage
        if (result.usage) {
          state.totalTokens += result.usage.totalTokens ?? 0;
          state.totalCost += result.usage.estimatedCost;
        }

        // Save node result to database
        await this.saveNodeResult(executionId, nodeId, result);

        // Node result cache write-back (a performance optimization: a failed
        // write never fails the run).
        if (
          cacheEligible &&
          cacheKey !== null &&
          result.status === 'completed' &&
          !state.abortController?.signal.aborted &&
          outputsWithinSizeLimit(result.outputs ?? {})
        ) {
          const now = new Date().toISOString();
          try {
            await this.store.putCachedResult(state.workflowId, workflow.userId, {
              cacheKey,
              nodeType: graphNode.type,
              outputData: result.outputs ?? {},
              assets: result.assets ?? [],
              sourceExecutionId: executionId,
              createdAt: now,
              lastUsedAt: now,
            });
          } catch (error) {
            await this.createLog(executionId, {
              nodeId,
              level: 'WARN',
              eventType: 'NODE_CACHE_WRITE_FAILED',
              message: `Node cache write failed: ${(error as Error)?.message ?? 'unknown error'}`,
            });
          }
        }

        // Gate nodes that make a metered decision (AI_DECISION) attach a
        // compact `__decision` record. Persist it as its own log event so
        // operators can tune thresholds from data: confidence distribution,
        // uncertain rate, latency, fallback usage (see the server's
        // /executions/decisions/stats aggregation).
        const decision = result.outputs?.__decision;
        if (decision && typeof decision === 'object') {
          await this.createLog(executionId, {
            nodeId,
            eventType: 'NODE_DECISION',
            message: `Decision: ${String((decision as { taken?: unknown }).taken ?? 'none')}`,
            data: { nodeType: graphNode.type, ...(decision as Record<string, unknown>) },
          });
        }

        this.emit('node:completed', {
          executionId,
          nodeId,
          result,
        });
      }

      // Finalize execution
      state.endTime = Date.now();
      const totalDuration = state.endTime - state.startTime;

      const nodesSkipped = Array.from(state.nodeResults.values()).filter(
        r => r.status === 'skipped'
      ).length;
      const nodesCached = Array.from(state.nodeResults.values()).filter(
        r => r.status === 'cached'
      ).length;

      if (
        (state.status as string) !== 'failed' &&
        (state.status as string) !== 'cancelled'
      ) {
        state.status = 'completed';

        // Save final outputs to storage
        await this.saveOutputAssets(executionId, state, workflow);

        // Log successful completion
        await this.createLog(executionId, {
          eventType: 'EXECUTION_END',
          message: `Workflow completed successfully`,
          data: {
            nodesExecuted: state.completedNodes.size - nodesSkipped,
            nodesSkipped,
            nodesCached,
            totalAssets: state.assets.length,
            totalTokens: state.totalTokens,
            totalCost: state.totalCost,
          },
          duration: totalDuration,
        });
      } else if ((state.status as string) === 'failed' && state.error) {
        // Log failed completion
        await this.createLog(executionId, {
          level: 'ERROR',
          eventType: 'EXECUTION_END',
          message: `Workflow failed at node: ${state.error.nodeId}`,
          data: {
            errorNodeId: state.error.nodeId,
            errorMessage: state.error.message,
            errorCode: state.error.code,
          },
          duration: totalDuration,
        });

        // Phase 4: let the host dispatch TRIGGER_ERROR handler workflows.
        state.failedEmitted = true;
        this.emit('execution:failed', {
          executionId,
          workflowId: state.workflowId,
          userId: state.userId ?? '',
          workflowName: workflow.name,
          error: state.error,
          triggerData: (options.trigger?.data ?? {}) as Record<string, unknown>,
        });
      } else if ((state.status as string) === 'cancelled') {
        // Log cancelled execution
        await this.createLog(executionId, {
          level: 'WARN',
          eventType: 'EXECUTION_CANCELLED',
          message: `Workflow execution cancelled`,
          duration: totalDuration,
        });
      }

      // Update execution record
      await this.finalizeExecution(executionId, state);

      // Cleanup
      this.activeExecutions.delete(executionId);

      this.emit('execution:completed', {
        executionId,
        status: state.status,
        assets: state.assets,
        duration: totalDuration,
      });
    } catch (error) {
      this.handleExecutionError(executionId, error as Error);
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  /**
   * Execute a single node
   */
  private async executeNode(
    executionId: string,
    graphNode: GraphNode,
    _graph: WorkflowGraph,
    state: ExecutionState,
    workflow: NonNullable<Awaited<ReturnType<typeof this.loadWorkflow>>>,
    inputs: Record<string, unknown>
  ): Promise<NodeResult> {
    const startTime = Date.now();

    // Find the actual node data (inputs were gathered by the caller, which
    // also used them for the node result cache key)
    const nodeData = workflow.nodes.find(n => n.nodeId === graphNode.id);

    if (!nodeData) {
      return {
        nodeId: graphNode.id,
        status: 'failed',
        outputs: {},
        assets: [],
        duration: Date.now() - startTime,
        error: {
          message: `Node data not found: ${graphNode.id}`,
          code: 'NODE_NOT_FOUND',
        },
      };
    }

    // Create node result record (store resolves nodeId → row id)
    await this.store.startNodeResult(executionId, nodeData.nodeId, inputs);

    this.emit('node:started', { executionId, nodeId: graphNode.id });

    // Retry logic
    let lastError: Error | null = null;
    let retryCount = 0;

    while (retryCount <= MAX_NODE_RETRIES) {
      try {
        const result = await this.nodeExecutor.execute({
          node: {
            type: nodeData.type,
            nodeId: nodeData.nodeId,
            label: nodeData.label,
            config: nodeData.config as Record<string, unknown>,
            inputPorts: nodeData.inputPorts as any,
            outputPorts: nodeData.outputPorts as any,
            providerId: nodeData.providerId ?? undefined,
          },
          inputs,
          variables: Object.fromEntries(state.variables),
          context: {
            executionId,
            workflowId: state.workflowId,
            userId: workflow.userId,
          },
        });

        result.duration = Date.now() - startTime;

        // Store outputs in variables if needed
        if (result.outputs) {
          for (const [key, value] of Object.entries(result.outputs)) {
            state.variables.set(`${graphNode.id}.${key}`, value);
          }
        }

        return result;
      } catch (error) {
        lastError = error as Error;
        retryCount++;

        // A cancelled run is not retried.
        if (state.abortController?.signal.aborted || isAbortError(error)) {
          return {
            nodeId: graphNode.id,
            status: 'failed',
            outputs: {},
            assets: [],
            duration: Date.now() - startTime,
            error: {
              message: lastError?.message ?? 'Cancelled',
              code: 'CANCELLED',
            },
          };
        }

        if (retryCount <= MAX_NODE_RETRIES) {
          // Exponential backoff
          const delay = Math.min(
            RETRY_DELAY_BASE * Math.pow(2, retryCount - 1),
            30000
          );
          try {
            await abortableSleep(delay);
          } catch {
            // cancelled during the backoff: the next attempt returns early
          }
        }
      }
    }

    // All retries failed
    return {
      nodeId: graphNode.id,
      status: 'failed',
      outputs: {},
      assets: [],
      duration: Date.now() - startTime,
      error: {
        message: lastError?.message ?? 'Unknown error',
        code: 'EXECUTION_ERROR',
        stack: lastError?.stack,
      },
    };
  }

  /**
   * Gather inputs from connected nodes and node config
   */
  private gatherInputs(
    graphNode: GraphNode,
    state: ExecutionState,
    nodeData?: NonNullable<
      Awaited<ReturnType<typeof this.loadWorkflow>>
    >['nodes'][0]
  ): Record<string, unknown> {
    const inputs: Record<string, unknown> = {};

    // First, gather inputs from node config (URL, storage, user inputs)
    // These serve as defaults/fallbacks when no edge connection exists
    if (nodeData?.config) {
      const config = nodeData.config as Record<string, unknown>;
      const configInputs = config.inputs as
        | Record<
            string,
            {
              source?: string;
              value?: string;
              storageAssetId?: string;
              nodeId?: string;
              outputName?: string;
            }
          >
        | undefined;

      if (configInputs) {
        for (const [inputName, inputConfig] of Object.entries(configInputs)) {
          if (!inputConfig) continue;

          // Handle URL source - direct URL value
          if (inputConfig.source === 'url' && inputConfig.value) {
            inputs[inputName] = inputConfig.value;
          }
          // Handle storage source - storageAssetId as the value
          else if (
            inputConfig.source === 'storage' &&
            inputConfig.storageAssetId
          ) {
            inputs[inputName] = inputConfig.storageAssetId;
          }
          // Handle user input source - direct value
          else if (inputConfig.source === 'user' && inputConfig.value) {
            inputs[inputName] = inputConfig.value;
          }
        }
      }
    }

    // Then, override with connected node outputs (edge connections take priority)
    for (const [portId, connection] of graphNode.inputs) {
      // A dead edge (skipped source, or a gate port that wasn't taken)
      // contributes nothing — the port stays absent, as if unconnected, so
      // config fallbacks above still apply.
      if (!isConnectionLive(state, connection)) continue;
      const sourceResult = state.nodeResults.get(connection.nodeId);
      if (
        sourceResult?.outputs &&
        Object.prototype.hasOwnProperty.call(
          sourceResult.outputs,
          connection.portId
        )
      ) {
        // Get the output from the source port
        const value = sourceResult.outputs[connection.portId];
        if (value !== undefined) {
          inputs[portId] = value;
        }
      }
    }

    return inputs;
  }

  /**
   * Cancel an active execution
   */
  async cancel(executionId: string): Promise<boolean> {
    const state = this.activeExecutions.get(executionId);

    if (!state) {
      return false;
    }

    state.status = 'cancelled';
    // Abort the provider request in flight (R-02).
    state.abortController?.abort('cancelled');
    await this.updateExecutionStatus(executionId, 'CANCELLED');

    this.emit('execution:cancelled', { executionId });

    return true;
  }

  /**
   * Get execution status
   */
  getExecutionState(executionId: string): ExecutionState | undefined {
    return this.activeExecutions.get(executionId);
  }

  /**
   * Check if execution is active
   */
  isExecutionActive(executionId: string): boolean {
    return this.activeExecutions.has(executionId);
  }

  /**
   * Read the loaded graph (or a caller's document snapshot) through the v2
   * document rules shared with the editors (`iris-nodes`
   * `migrateWorkflowDoc`): one edge per input handle (the last, as before),
   * v1 config-only node links turned into edges, duplicate edges collapsed.
   * Rows keep their host fields (providerId, ports); a stored node's config is
   * only rewritten when migration changed its inputs, so cache keys of
   * untouched nodes stay the same. Returns the graph hash and the structural
   * warnings to log.
   */
  private prepareWorkflow(
    stored: EngineWorkflowData,
    snapshot: unknown
  ): {
    workflow: EngineWorkflowData;
    docHash: string;
    graphWarnings: string[];
  } {
    const fromSnapshot = snapshot !== undefined;
    const source = fromSnapshot
      ? snapshot
      : { nodes: stored.nodes, edges: stored.edges };
    const { doc, changes } = migrateWorkflowDocWithReport(source);
    const touched = new Set<string>();
    for (const c of changes) {
      if (c.kind === 'node-link-to-edge' || c.kind === 'node-link-dropped') {
        touched.add(c.nodeId);
      }
    }
    const rows = new Map(stored.nodes.map(n => [n.nodeId, n]));
    const nodes: EngineWorkflowNodeRow[] = doc.nodes.map(n => {
      const row = rows.get(n.id);
      let config = n.config as Record<string, unknown>;
      if (row && !fromSnapshot) {
        config = touched.has(n.id)
          ? { ...row.config, inputs: n.config.inputs }
          : row.config;
      }
      return {
        inputPorts: [],
        outputPorts: [],
        ...(row ?? {}),
        id: n.id,
        nodeId: n.id,
        type: n.type as EngineWorkflowNodeRow['type'],
        label: n.label,
        config,
      };
    });
    const edges: EngineWorkflowEdgeRow[] = doc.edges.map(e => ({
      edgeId: e.id,
      sourceNodeId: e.source,
      targetNodeId: e.target,
      sourceHandle: e.sourceHandle,
      targetHandle: e.targetHandle,
    }));

    const graphWarnings: string[] = [];
    for (const c of changes) {
      if (c.kind === 'extra-input-edge-dropped') {
        graphWarnings.push(
          `Connection ${c.edgeId} feeds an input that already has connection ${c.keptEdgeId}; only ${c.keptEdgeId} is used`
        );
      }
    }
    for (const issue of checkGraph(doc)) {
      // Cycles fail the run in buildGraph; multiple inputs were collapsed above.
      if (issue.code === 'cycle' || issue.code === 'multiple-inputs') continue;
      graphWarnings.push(issue.message);
    }

    return {
      workflow: { ...stored, nodes, edges },
      docHash: sha256Hex(workflowDocGraphJson(doc)),
      graphWarnings,
    };
  }

  /** Content hashes of the assets a cache key involves, when the host offers
   *  them (`AssetHost.getContentHash`, local hosts). Cloud: undefined. */
  private async resolveAssetHashes(
    inputs: Record<string, unknown>,
    config: Record<string, unknown>,
    userId: string
  ): Promise<Map<string, string> | undefined> {
    const assets = this.nodeHost.assets;
    if (!assets.getContentHash) return undefined;
    const ids = collectCacheAssetIds(inputs, config);
    if (ids.length === 0) return undefined;
    const hashes = new Map<string, string>();
    for (const id of ids) {
      try {
        const hash = await assets.getContentHash(id, userId);
        if (hash) hashes.set(id, hash);
      } catch {
        // unknown hash: the id stands in for it
      }
    }
    return hashes;
  }

  /**
   * Load workflow with all nodes and edges (delegated to the store, which owns
   * Prisma access and the nodeId↔dbId mapping).
   */
  private async loadWorkflow(workflowId: string) {
    return this.store.loadWorkflow(workflowId);
  }

  private mapTriggerType(type?: string): IrisTriggerType {
    switch (type) {
      case 'webhook':
        return 'WEBHOOK';
      case 'schedule':
        return 'SCHEDULE';
      case 'directory':
        return 'DIRECTORY_WATCH';
      case 'api':
        return 'API';
      case 'form':
        return 'FORM';
      default:
        return 'MANUAL';
    }
  }

  private async updateExecutionStatus(
    executionId: string,
    status: IrisExecutionStatus
  ): Promise<void> {
    await this.store.updateExecutionStatus(executionId, status);
  }

  private async saveNodeResult(
    executionId: string,
    nodeId: string,
    result: NodeResult
  ): Promise<void> {
    // The store owns the nodeId → row id mapping and the status-enum cast.
    await this.store.saveNodeResult(executionId, nodeId, result);
  }

  /**
   * Nodes inside a UTIL_LOOP body (as `executeLoopBlock` runs them), for the
   * given loops or every loop in the graph.
   */
  private collectLoopBodyNodes(
    graph: WorkflowGraph,
    loopIds?: string[]
  ): Set<string> {
    const ids =
      loopIds ??
      graph.topologicalOrder.filter(
        id => graph.nodes.get(id)?.type === 'UTIL_LOOP'
      );
    const body = new Set<string>();
    for (const loopId of ids) {
      for (const bodyId of this.graphTraverser.getLoopBody(graph, loopId)) {
        body.add(bodyId);
      }
    }
    return body;
  }

  /**
   * Read a node result cache entry. Returns null on a miss, on a read error,
   * or when an asset the entry points at no longer exists for the run user
   * (that entry is deleted so the node runs and writes a fresh one).
   */
  private async readCachedResult(
    executionId: string,
    workflowId: string,
    userId: string,
    nodeId: string,
    cacheKey: string
  ): Promise<NodeCacheEntry | null> {
    let entry: NodeCacheEntry | null;
    try {
      entry = await this.store.getCachedResult(workflowId, cacheKey);
    } catch (error) {
      await this.createLog(executionId, {
        nodeId,
        level: 'WARN',
        eventType: 'NODE_CACHE_READ_FAILED',
        message: `Node cache read failed: ${(error as Error)?.message ?? 'unknown error'}`,
      });
      return null;
    }
    if (!entry) return null;

    const assets = Array.isArray(entry.assets) ? entry.assets : [];
    for (const asset of assets) {
      const assetId =
        asset && typeof asset === 'object'
          ? (asset as { id?: unknown }).id
          : undefined;
      if (typeof assetId !== 'string' || !isValidAssetId(assetId)) continue;

      let exists: boolean;
      try {
        exists =
          (await resolveRunAsset(this.nodeHost.assets, assetId, userId)) !==
          null;
      } catch {
        // Could not verify (transient host error): treat as a miss, keep the
        // entry.
        return null;
      }
      if (!exists) {
        try {
          await this.store.deleteCachedResult(workflowId, cacheKey);
        } catch {
          // Best-effort: the next write upserts over it anyway.
        }
        await this.createLog(executionId, {
          nodeId,
          eventType: 'NODE_CACHE_STALE',
          message: `Node cache entry dropped (asset no longer exists): ${nodeId}`,
        });
        return null;
      }
    }

    return entry;
  }

  /**
   * Execute a loop's body N times. Per-iteration results are pushed into the
   * shared accumulator; persistence is handled by the caller.
   */
  private async executeLoopBlock(
    loopGraphNode: GraphNode,
    graph: WorkflowGraph,
    state: ExecutionState,
    workflow: NonNullable<Awaited<ReturnType<typeof this.loadWorkflow>>>,
    executionId: string,
    accumulator: Map<string, NodeResult[]>
  ): Promise<NodeResult> {
    const startTime = Date.now();

    const loopNodeData = workflow.nodes.find(
      n => n.nodeId === loopGraphNode.id
    );
    const loopInputs = this.gatherInputs(loopGraphNode, state, loopNodeData);
    const rawItems = loopInputs.items;
    const items: unknown[] = Array.isArray(rawItems)
      ? rawItems
      : rawItems == null
        ? []
        : [rawItems];

    const loopConfig = (loopNodeData?.config ?? {}) as Record<string, unknown>;
    const loopSettings = (loopConfig.settings ?? {}) as Record<string, unknown>;
    const maxIterRaw = loopSettings.maxIterations ?? loopConfig.maxIterations;
    const maxIterations =
      Number(maxIterRaw ?? MAX_LOOP_ITERATIONS_TOTAL) ||
      MAX_LOOP_ITERATIONS_TOTAL;
    const N = Math.max(
      0,
      Math.min(items.length, maxIterations, MAX_LOOP_ITERATIONS_TOTAL)
    );

    const body = this.graphTraverser.getLoopBody(graph, loopGraphNode.id);

    // Pre-create node-result rows for the loop and its body nodes so polling
    // sees them as RUNNING and can pick up incremental progress per iteration.
    // The store owns the nodeId → row id mapping, so the engine addresses rows
    // purely by nodeId.
    if (loopNodeData) {
      await this.store.ensureNodeResult(executionId, loopGraphNode.id);
    }
    for (const bodyId of body) {
      const bodyNodeData = workflow.nodes.find(n => n.nodeId === bodyId);
      if (!bodyNodeData) continue;
      await this.store.ensureNodeResult(executionId, bodyId);
    }

    for (let i = 0; i < N; i++) {
      // Expose this iteration's value via the loop's nodeResult & variables.
      const iterLoopResult: NodeResult = {
        nodeId: loopGraphNode.id,
        status: 'completed',
        outputs: { item: items[i], index: i, items, iterationCount: N },
        assets: [],
        duration: 0,
      };
      state.nodeResults.set(loopGraphNode.id, iterLoopResult);
      state.variables.set(`${loopGraphNode.id}.item`, items[i]);
      state.variables.set(`${loopGraphNode.id}.index`, i);

      const localCompleted = new Set<string>();

      for (const bodyId of body) {
        if (localCompleted.has(bodyId)) continue;

        const bodyGraphNode = graph.nodes.get(bodyId);
        const bodyNodeData = workflow.nodes.find(n => n.nodeId === bodyId);
        if (!bodyGraphNode || !bodyNodeData) continue;

        // Recurse into nested loops
        if (bodyGraphNode.type === 'UTIL_LOOP') {
          const nestedResult = await this.executeLoopBlock(
            bodyGraphNode,
            graph,
            state,
            workflow,
            executionId,
            accumulator
          );
          const acc = accumulator.get(bodyId) ?? [];
          acc.push(nestedResult);
          accumulator.set(bodyId, acc);

          const nestedBody = this.graphTraverser.getLoopBody(graph, bodyId);
          for (const id of nestedBody) localCompleted.add(id);
          localCompleted.add(bodyId);
          continue;
        }

        const bodyInputs = this.gatherInputs(
          bodyGraphNode,
          state,
          bodyNodeData
        );
        const iterStart = Date.now();

        let bodyResult: NodeResult;
        try {
          const execResult = await this.nodeExecutor.execute({
            node: {
              type: bodyNodeData.type,
              nodeId: bodyNodeData.nodeId,
              label: bodyNodeData.label,
              config: bodyNodeData.config as Record<string, unknown>,
              inputPorts: bodyNodeData.inputPorts as any,
              outputPorts: bodyNodeData.outputPorts as any,
              providerId: bodyNodeData.providerId ?? undefined,
            },
            inputs: bodyInputs,
            variables: Object.fromEntries(state.variables),
            context: {
              executionId,
              workflowId: state.workflowId,
              userId: workflow.userId,
            },
          });
          execResult.duration = Date.now() - iterStart;
          bodyResult = execResult;
        } catch (error) {
          bodyResult = {
            nodeId: bodyId,
            status: 'failed',
            outputs: {},
            assets: [],
            duration: Date.now() - iterStart,
            error: {
              message: (error as Error).message,
              code: 'EXECUTION_ERROR',
            },
          };
        }

        // Make this iteration's output visible to subsequent body nodes
        state.nodeResults.set(bodyId, bodyResult);
        if (bodyResult.outputs) {
          for (const [k, v] of Object.entries(bodyResult.outputs)) {
            state.variables.set(`${bodyId}.${k}`, v);
          }
        }

        // Collect assets per iteration
        if (bodyResult.assets?.length) {
          state.assets.push(...bodyResult.assets);
          for (const asset of bodyResult.assets) {
            await this.saveAssetToLibrary(
              asset,
              workflow.userId,
              state.workflowId,
              executionId,
              bodyId
            );
          }
        }

        if (bodyResult.usage) {
          state.totalTokens += bodyResult.usage.totalTokens ?? 0;
          state.totalCost += bodyResult.usage.estimatedCost;
        }

        const acc = accumulator.get(bodyId) ?? [];
        acc.push(bodyResult);
        accumulator.set(bodyId, acc);
      }

      // Persist incremental progress so polling clients can see iterations
      // advancing. Loop node stays RUNNING until the very last iteration.
      const isLastIteration = i === N - 1;
      if (loopNodeData) {
        await this.store.updateNodeProgress(executionId, loopGraphNode.id, {
          status: isLastIteration ? 'completed' : 'running',
          outputData: {
            item: items[i],
            index: i,
            items,
            iterationCount: N,
            currentIteration: i + 1,
          },
        });
      }
      for (const bodyId of body) {
        const iters = accumulator.get(bodyId);
        if (!iters || iters.length === 0) continue;
        const partial = this.aggregateIterationResults(bodyId, iters);
        await this.store.updateNodeProgress(executionId, bodyId, {
          status: isLastIteration
            ? partial.status === 'failed'
              ? 'failed'
              : 'completed'
            : 'running',
          outputData: partial.outputs,
          assets: partial.assets,
          duration: partial.duration,
          errorMessage: partial.error?.message,
        });
      }

      this.emit('node:progress', {
        executionId,
        nodeId: loopGraphNode.id,
        percent: N > 0 ? Math.round(((i + 1) / N) * 100) : 100,
        message: `Iteration ${i + 1}/${N}`,
      });

      if (i < N - 1) {
        await new Promise(r => setTimeout(r, LOOP_ITERATION_MIN_DELAY_MS));
      }
    }

    return {
      nodeId: loopGraphNode.id,
      status: 'completed',
      outputs: {
        item: N > 0 ? items[N - 1] : null,
        index: N > 0 ? N - 1 : null,
        items,
        iterationCount: N,
        done: true,
      },
      assets: [],
      duration: Date.now() - startTime,
    };
  }

  /**
   * Walk forward from `nodeId` looking for a UTIL_TRY_CATCH node. Returns
   * true if one exists anywhere downstream — that's the signal to convert
   * the upstream failure into a routable error envelope instead of killing
   * the workflow.
   */
  private hasDownstreamTryCatch(nodeId: string, graph: WorkflowGraph): boolean {
    const visited = new Set<string>();
    const stack = [nodeId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const node = graph.nodes.get(cur);
      if (!node) continue;
      for (const [, outs] of node.outputs) {
        for (const out of outs) {
          const next = graph.nodes.get(out.nodeId);
          if (!next) continue;
          if (next.type === 'UTIL_TRY_CATCH') return true;
          if (!visited.has(out.nodeId)) stack.push(out.nodeId);
        }
      }
    }
    return false;
  }

  /**
   * Execute a UTIL_SUB_WORKFLOW node by invoking another workflow as a
   * subroutine. Enforces:
   *  - **Recursion / cycle guard**: the parent workflow's call stack
   *    (carried as `trigger.data.__subWorkflowStack`) must not contain
   *    the target workflowId.
   *  - **Depth cap**: hard ceiling of 5 nested calls so a misbehaving
   *    workflow can't grind through quotas indefinitely.
   *
   * `wait: true` (default) blocks until the sub-execution finalizes, then
   * exposes its assets via `outputs.output`. `wait: false` fires-and-
   * forgets, returning the `executionId` only.
   */
  private async executeSubWorkflow(
    graphNode: GraphNode,
    parentWorkflow: NonNullable<Awaited<ReturnType<typeof this.loadWorkflow>>>,
    state: ExecutionState,
    parentOptions: ExecutionOptions
  ): Promise<NodeResult> {
    const startTime = Date.now();
    const config = graphNode.config ?? {};
    const settings = (config.settings ?? {}) as Record<string, unknown>;

    const targetWorkflowId =
      ((settings.workflowId ?? config.workflowId) as string | undefined) ?? '';
    const wait = (settings.wait ?? config.wait) === false ? false : true;

    // Pull the caller's sub-workflow stack from trigger.data. New top-level
    // executions start with an empty stack — anything beyond depth 5 or
    // visiting an already-on-stack workflowId is refused.
    const parentTrigger = (parentOptions.trigger?.data ?? {}) as Record<
      string,
      unknown
    >;
    const stack = Array.isArray(parentTrigger.__subWorkflowStack)
      ? [...(parentTrigger.__subWorkflowStack as string[])]
      : [];

    const MAX_SUB_DEPTH = 5;
    if (!targetWorkflowId) {
      return {
        nodeId: graphNode.id,
        status: 'failed',
        outputs: {},
        assets: [],
        duration: Date.now() - startTime,
        error: {
          message: 'UTIL_SUB_WORKFLOW: workflowId is required',
          code: 'INVALID_CONFIG',
        },
      };
    }
    if (stack.includes(targetWorkflowId)) {
      return {
        nodeId: graphNode.id,
        status: 'failed',
        outputs: {},
        assets: [],
        duration: Date.now() - startTime,
        error: {
          message: `UTIL_SUB_WORKFLOW: recursion detected — ${targetWorkflowId} is already on the call stack [${stack.join(' → ')}]`,
          code: 'RECURSION_DETECTED',
        },
      };
    }
    if (stack.length >= MAX_SUB_DEPTH) {
      return {
        nodeId: graphNode.id,
        status: 'failed',
        outputs: {},
        assets: [],
        duration: Date.now() - startTime,
        error: {
          message: `UTIL_SUB_WORKFLOW: max nesting depth ${MAX_SUB_DEPTH} exceeded`,
          code: 'MAX_DEPTH_EXCEEDED',
        },
      };
    }

    // Resolve inputMapping JSON. Empty = pass `inputs.input` straight through
    // under the conventional `prompt`/`text` keys.
    const inputMappingRaw = (settings.inputMapping ?? config.inputMapping) as
      | string
      | object
      | undefined;
    let inputMapping: Record<string, unknown> = {};
    if (typeof inputMappingRaw === 'string' && inputMappingRaw.trim()) {
      try {
        inputMapping = JSON.parse(inputMappingRaw);
      } catch {
        // Bad JSON — surface the error rather than silently passing through.
        return {
          nodeId: graphNode.id,
          status: 'failed',
          outputs: {},
          assets: [],
          duration: Date.now() - startTime,
          error: {
            message: 'UTIL_SUB_WORKFLOW: inputMapping is not valid JSON',
            code: 'INVALID_INPUT_MAPPING',
          },
        };
      }
    } else if (inputMappingRaw && typeof inputMappingRaw === 'object') {
      inputMapping = inputMappingRaw as Record<string, unknown>;
    }

    // Gather the input value for this node (the workflow engine has already
    // gathered them into state via gatherInputs in executeNode, but for
    // SUB_WORKFLOW we're intercepting before executeNode — re-fetch).
    const inputs = this.gatherInputs(
      graphNode,
      state,
      parentWorkflow.nodes.find(n => n.nodeId === graphNode.id)
    );
    const passThroughInput = inputs.input;
    const subInputs =
      Object.keys(inputMapping).length > 0
        ? inputMapping
        : { input: passThroughInput };

    try {
      const subExecution = await this.execute(
        targetWorkflowId,
        parentWorkflow.userId,
        {
          inputs: subInputs,
          trigger: {
            type: 'manual',
            data: {
              ...parentTrigger,
              __subWorkflowStack: [...stack, parentWorkflow.id],
              __invokedFromNode: graphNode.id,
            },
          },
          // The inner workflow uses its own cache; forceNodeIds / endNodeId
          // address the parent graph and are not forwarded.
          useCache: parentOptions.useCache,
        }
      );

      if (!wait) {
        return {
          nodeId: graphNode.id,
          status: 'completed',
          outputs: {
            output: null,
            executionId: subExecution.id,
          },
          assets: [],
          duration: Date.now() - startTime,
        };
      }

      // wait=true: poll until terminal status (the sub-execution runs in the
      // background per execute()'s contract). Cap at 30 minutes so a
      // sub-workflow we lose visibility into doesn't pin the parent.
      const SUB_POLL_INTERVAL_MS = 500;
      const SUB_POLL_MAX_MS = 30 * 60 * 1000;
      const deadline = Date.now() + SUB_POLL_MAX_MS;
      let finalResult: EngineExecutionResult = {
        status: subExecution.status,
        outputAssets: null,
        errorMessage: null,
      };
      // eslint-disable-next-line no-constant-condition
      while (true) {
        // The parent was cancelled: cancel the child too.
        if (state.abortController?.signal.aborted) {
          await this.cancel(subExecution.id);
          return {
            nodeId: graphNode.id,
            status: 'failed',
            outputs: { executionId: subExecution.id },
            assets: [],
            duration: Date.now() - startTime,
            error: { message: 'Cancelled', code: 'CANCELLED' },
          };
        }
        if (Date.now() > deadline) {
          return {
            nodeId: graphNode.id,
            status: 'failed',
            outputs: { executionId: subExecution.id },
            assets: [],
            duration: Date.now() - startTime,
            error: {
              message: `UTIL_SUB_WORKFLOW: sub-workflow ${targetWorkflowId} did not complete within ${SUB_POLL_MAX_MS}ms`,
              code: 'SUB_WORKFLOW_TIMEOUT',
            },
          };
        }
        const refreshed = await this.store.getExecutionResult(subExecution.id);
        if (!refreshed) break;
        finalResult = refreshed;
        if (
          ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMEOUT'].includes(
            refreshed.status
          )
        ) {
          break;
        }
        try {
          await abortableSleep(
            SUB_POLL_INTERVAL_MS,
            state.abortController?.signal
          );
        } catch {
          // cancelled: handled at the top of the loop
        }
      }

      const succeeded = finalResult.status === 'COMPLETED';
      return {
        nodeId: graphNode.id,
        status: succeeded ? 'completed' : 'failed',
        outputs: {
          output: succeeded ? finalResult.outputAssets : null,
          executionId: subExecution.id,
        },
        assets: [],
        duration: Date.now() - startTime,
        error: succeeded
          ? undefined
          : {
              message:
                finalResult.errorMessage ??
                `Sub-workflow ${targetWorkflowId} ended with status ${finalResult.status}`,
              code: 'SUB_WORKFLOW_FAILED',
            },
      };
    } catch (err) {
      return {
        nodeId: graphNode.id,
        status: 'failed',
        outputs: {},
        assets: [],
        duration: Date.now() - startTime,
        error: {
          message: (err as Error).message,
          code: 'SUB_WORKFLOW_INVOKE_ERROR',
        },
      };
    }
  }

  /**
   * Build a per-node aggregated NodeResult wrapping per-iteration outputs.
   *
   * Special-cases `UTIL_AGGREGATE`: it accumulates internally across
   * iterations (see node-executor), and downstream consumers expect a
   * single `collected` value (not a per-iteration array). The LAST
   * iteration's `collected` IS the final aggregation.
   */
  private aggregateIterationResults(
    nodeId: string,
    iterations: NodeResult[],
    nodeType?: string
  ): NodeResult {
    const iterationOutputs = iterations.map(it => it.outputs ?? {});
    const anyFailed = iterations.some(it => it.status === 'failed');
    const totalDuration = iterations.reduce(
      (sum, it) => sum + (it.duration ?? 0),
      0
    );
    const firstError = iterations.find(it => it.error)?.error;

    if (nodeType === 'UTIL_AGGREGATE') {
      const last = iterations[iterations.length - 1];
      return {
        nodeId,
        status: anyFailed ? 'failed' : 'completed',
        outputs: {
          collected: last?.outputs?.collected ?? null,
          iterationCount: iterationOutputs.length,
          __iterations: iterationOutputs,
        },
        assets: iterations.flatMap(it => it.assets ?? []),
        duration: totalDuration,
        error: firstError,
      };
    }

    return {
      nodeId,
      status: anyFailed ? 'failed' : 'completed',
      outputs: {
        __iterations: iterationOutputs,
        iterationCount: iterationOutputs.length,
      },
      assets: iterations.flatMap(it => it.assets ?? []),
      duration: totalDuration,
      error: firstError,
    };
  }

  /**
   * Ensure a node-result row exists and persist the aggregated result.
   */
  private async persistAggregatedResult(
    executionId: string,
    workflow: NonNullable<Awaited<ReturnType<typeof this.loadWorkflow>>>,
    nodeId: string,
    result: NodeResult
  ): Promise<void> {
    const node = workflow.nodes.find(n => n.nodeId === nodeId);
    if (!node) return;
    await this.store.ensureNodeResult(executionId, nodeId);
    await this.saveNodeResult(executionId, nodeId, result);
  }

  private async finalizeExecution(
    executionId: string,
    state: ExecutionState
  ): Promise<void> {
    const status: IrisExecutionStatus =
      state.status === 'completed'
        ? 'COMPLETED'
        : state.status === 'failed'
          ? 'FAILED'
          : state.status === 'cancelled'
            ? 'CANCELLED'
            : 'FAILED';
    await this.store.finalizeExecution(executionId, {
      status,
      outputAssets: state.assets,
      totalTokensUsed: state.totalTokens,
      estimatedCost: state.totalCost,
      errorMessage: state.error?.message,
      errorNodeId: state.error?.nodeId,
    });

    // Update workflow stats
    const outcome: WorkflowRunOutcome =
      state.status === 'completed'
        ? 'completed'
        : state.status === 'failed'
          ? 'failed'
          : 'other';
    await this.store.incrementWorkflowStats(state.workflowId, outcome);
  }

  private async saveOutputAssets(
    executionId: string,
    _state: ExecutionState,
    workflow: NonNullable<Awaited<ReturnType<typeof this.loadWorkflow>>>
  ): Promise<void> {
    if (!workflow.outputBucket) return;

    // TODO: Copy assets to resolved output path
    // Will use: this.pathResolver.resolvePath(workflow.outputPath, { date, workflowName, workflowId, executionId, userId })
    // This depends on your storage implementation
    void workflow.outputPath;
    void executionId;
  }

  /**
   * Save generated assets to the host's asset library so workflow-generated
   * images/videos/audio appear under the user's assets. Routed through the
   * host `media.storeOutput` seam (which persists + records the asset); a host
   * without storage returns `success:false` and we log + continue. Best-effort:
   * never throws — library save is non-critical to the run.
   */
  private async saveAssetToLibrary(
    asset: AssetReference,
    userId: string,
    workflowId: string,
    executionId: string,
    nodeId?: string
  ): Promise<void> {
    try {
      // Only save IMAGE, VIDEO, and AUDIO types
      if (
        asset.type !== 'IMAGE' &&
        asset.type !== 'VIDEO' &&
        asset.type !== 'AUDIO'
      ) {
        return;
      }

      // Need either URL or base64 data
      if (!asset.url && !asset.base64) {
        return;
      }

      const storagePath = asset.storagePath ?? asset.path ?? '/iris/workflow';
      const metadata = asset.metadata;
      const mimeType = metadata?.mimeType as string | undefined;
      const defaultMimeType =
        asset.type === 'VIDEO'
          ? 'video/mp4'
          : asset.type === 'AUDIO'
            ? 'audio/mpeg'
            : 'image/png';

      const result = await this.nodeHost.media.storeOutput({
        output: {
          type: asset.type.toLowerCase() as 'image' | 'video' | 'audio',
          url: asset.url,
          base64: asset.base64,
          metadata: { ...(metadata ?? {}), mimeType: mimeType || defaultMimeType },
        },
        userId,
        storagePath,
        workflowId,
        executionId,
        nodeId,
        baseName: `Workflow ${asset.type.toLowerCase()}`,
      });

      if (!result.success) {
        console.error(
          `[WorkflowEngine] Failed to save asset to library: ${result.error}`
        );
        // Don't use a legacy fallback — it creates broken assets with truncated
        // base64. Just log the error and continue.
      }
    } catch (error) {
      console.error(`[WorkflowEngine] Failed to save asset to library:`, error);
      // Don't throw - asset library save is non-critical
    }
  }

  /**
   * Pause workflow due to insufficient tokens during automated execution
   */
  private async pauseWorkflowDueToInsufficientTokens(
    workflowId: string,
    _requiredTokens?: number,
    _remainingTokens?: number
  ): Promise<void> {
    try {
      await this.store.setWorkflowStatus(workflowId, 'PAUSED');
    } catch (error) {
      console.error(
        `[WorkflowEngine] Failed to pause workflow ${workflowId}:`,
        error
      );
    }
  }

  private handleExecutionError(executionId: string, error: Error): void {
    console.error(`Execution ${executionId} failed:`, error);

    const state = this.activeExecutions.get(executionId);
    if (state) {
      state.status = 'failed';
      state.error = {
        nodeId: state.currentNodeId ?? 'unknown',
        message: error.message,
        code: 'EXECUTION_ERROR',
      };
      state.endTime = Date.now();
    }

    this.updateExecutionStatus(executionId, 'FAILED').catch(console.error);
    this.activeExecutions.delete(executionId);

    this.emit('execution:error', { executionId, error: error.message });
    // Unexpected-crash path: still surface the failure to error-handler
    // dispatchers when the state is known. `triggerData` is unavailable here,
    // so dispatchers cannot rely on it alone for recursion guarding — the
    // server-side dispatcher also checks the execution row when needed.
    // `failedEmitted` prevents a duplicate event when the failed branch of
    // runExecution already fired and a later step (finalize) threw.
    if (state && !state.failedEmitted) {
      state.failedEmitted = true;
      this.emit('execution:failed', {
        executionId,
        workflowId: state.workflowId,
        userId: state.userId ?? '',
        error: state.error ?? {
          nodeId: 'unknown',
          message: error.message,
          code: 'EXECUTION_ERROR',
        },
        triggerData: {},
      });
    }

    // Log the error
    this.createLog(executionId, {
      level: 'ERROR',
      eventType: 'EXECUTION_ERROR',
      message: `Execution failed: ${error.message}`,
      data: { stack: error.stack },
    }).catch(console.error);
  }

  /**
   * Create an execution log entry
   */
  private async createLog(
    executionId: string,
    logData: {
      nodeId?: string;
      level?: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';
      eventType: string;
      message: string;
      data?: Record<string, unknown>;
      duration?: number;
    }
  ) {
    // The store swallows persistence errors (execution logging is best-effort).
    await this.store.appendLog(executionId, logData);
  }
}
