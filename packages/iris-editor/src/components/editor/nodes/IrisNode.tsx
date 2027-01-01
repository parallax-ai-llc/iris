'use client';

import { memo, useState } from 'react';
import { Handle, Position, type NodeProps, type Node } from '@xyflow/react';
import { cn } from '@editor/lib/convert/string';
import { useI18n } from '@editor/hooks/usei18n';
import { IrisNodeData, useIrisEditorStore, NodeStatus } from '@editor/store/iris-editor';
import {
  getNodeDefinition,
  NodeCategory,
} from '../../../constants/node-definitions';
import { getDynamicOutputPorts, visibleInputPorts } from 'iris-nodes';
import {
  Trash as Trash2,
  Copy,
  LoaderCircle as Loader2,
  CircleCheck as CheckCircle2,
  Clock,
  TriangleAlert as AlertTriangle,
  X,
  Eye,
  CircleSlash,
  SkipForward,
  RotateCw,
} from '@parallax-ai/icons/react';
import { categoryColorClasses, categoryPalette, portTypeColors } from './nodeColors';
import { OutputPreviewTooltip, ErrorPreviewTooltip } from './NodeOutputPreview';

// Status icon component
function StatusIcon({ status }: { status: NodeStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 size={14} className="animate-spin text-iris-tint-300" />;
    case 'success':
      return <CheckCircle2 size={14} className="text-green-400 fill-green-400/20" />;
    case 'error':
      return <AlertTriangle size={14} className="text-red-400" />;
    case 'waiting':
      return <Clock size={14} className="text-yellow-400" />;
    case 'skipped':
      return <CircleSlash size={14} className="text-iris-tint-500" />;
    default:
      return null;
  }
}

const MONO = 'var(--font-mono, ui-monospace, monospace)';

/** URL of an image/video port value (string, { url } or { image }; loop runs show the last pass). */
function mediaUrlFromOutput(output: unknown, portName: string): string | null {
  let full = output;
  if (full && typeof full === 'object' && Array.isArray((full as { __iterations?: unknown[] }).__iterations)) {
    const runs = (full as { __iterations: unknown[] }).__iterations;
    full = runs[runs.length - 1];
  }
  const value =
    full && typeof full === 'object' && !Array.isArray(full)
      ? (full as Record<string, unknown>)[portName] ?? full
      : full;
  const raw =
    typeof value === 'string'
      ? value
      : value && typeof value === 'object'
      ? ((value as Record<string, unknown>).url as string) || ((value as Record<string, unknown>).image as string)
      : null;
  if (!raw || typeof raw !== 'string') return null;
  if (raw.startsWith('http') || raw.startsWith('data:') || raw.startsWith('/') || raw.startsWith('blob:')) return raw;
  return `data:image/png;base64,${raw}`;
}

/**
 * While a connection is being dragged, a handle also takes drops on its label:
 * an invisible copy of the label text (`data-hit`) belongs to the handle element.
 * The canvas sets `data-connecting`; otherwise labels still select and drag the node.
 */
const LABEL_DROP_AREA =
  "before:hidden group-data-connecting/canvas:before:block before:absolute before:top-1/2 before:-translate-y-1/2 before:content-[attr(data-hit)] before:whitespace-nowrap before:text-[11px] before:leading-6 before:text-transparent";

// Main IrisNode component
export type IrisFlowNode = Node<IrisNodeData, 'irisNode'>;
export const IrisNode = memo(function IrisNode({ id, data, selected }: NodeProps<IrisFlowNode>) {
  const { duplicateNode, selectNode, executionProgress, validationErrors, clearNodeValidationError, edges, nodes, nodeConfigs } = useIrisEditorStore();
  const nodeIndex = nodes.findIndex((n) => n.id === id);
  const { t } = useI18n();
  const runToHereLabel = t('iris.editor.runToHere') || 'Run to here';
  const runFromHereLabel = t('iris.editor.runFromHere') || 'Re-run from here';

  // State for output preview tooltip
  const [activeOutputPreview, setActiveOutputPreview] = useState<string | null>(null);

  // Get node config from store (for settings that user changes via panel)
  const storeConfig = nodeConfigs[id];

  // Check if a specific input is connected via edge
  const isInputConnected = (inputName: string) => {
    return edges.some(
      (edge) => edge.target === id && edge.targetHandle === inputName
    );
  };

  // Check if a specific input is configured (has value via user input, node reference, or storage)
  const isInputConfigured = (inputName: string) => {
    const inputConfig = storeConfig?.inputs?.[inputName];
    if (!inputConfig) return false;

    // Check for node reference
    if (inputConfig.nodeId && inputConfig.outputName) return true;
    // Check for storage asset
    if (inputConfig.storageAssetId) return true;
    // Check for direct value (regardless of source setting)
    if (inputConfig.value && inputConfig.value.trim()) return true;
    
    return false;
  };
  const nodeDef = getNodeDefinition(data.type);
  // Nodes whose ports grow from their settings (UTIL_ROUTER routes,
  // AI_DECISION choice labels) get their handles from the same helper the
  // engine uses to emit them, so the two never disagree.
  const outputPorts = nodeDef
    ? getDynamicOutputPorts(
        data.type,
        nodeDef.outputs,
        (storeConfig?.settings ??
          (data.config as unknown as { settings?: Record<string, unknown> } | undefined)?.settings) as
          | Record<string, unknown>
          | undefined,
      )
    : [];

  const colors = categoryColorClasses[data.category as NodeCategory] || categoryColorClasses.UTILITY;
  const palette = categoryPalette[data.category as NodeCategory] || categoryPalette.UTILITY;
  const nodeProgress = executionProgress[id];
  const currentStatus = nodeProgress?.status || data.status || 'idle';
  const isCachedResult = currentStatus === 'success' && nodeProgress?.cached === true;
  const validationError = validationErrors[id];

  // Get the icon component
  const Icon = nodeDef?.icon;

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation();
    // Select the node and let WorkflowCanvas handle the delete confirmation
    selectNode(id);
    // Dispatch a custom event to trigger delete confirmation modal
    window.dispatchEvent(new CustomEvent('iris-node-delete-request', { detail: { nodeId: id, nodeName: data.label } }));
  };

  const handleDuplicate = (e: React.MouseEvent) => {
    e.stopPropagation();
    duplicateNode(id);
  };

  // Partial runs: useWorkflowEditor listens for this event (node result cache spec 4.6).
  const requestRun = (e: React.MouseEvent, mode: 'from' | 'to') => {
    e.stopPropagation();
    window.dispatchEvent(new CustomEvent('iris-node-run-request', { detail: { nodeId: id, mode } }));
  };

  const handleCloseValidationError = (e: React.MouseEvent) => {
    e.stopPropagation();
    clearNodeValidationError(id);
  };

  return (
    <div className="relative">
      {/* Validation Error Tooltip */}
      {validationError && (
        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 z-50 w-max max-w-[250px]">
          <div className="bg-amber-500 text-white text-xs rounded-lg px-3 py-2 shadow-lg flex items-start gap-2">
            <AlertTriangle size={14} className="flex-shrink-0 mt-0.5" />
            <span className="flex-1">{validationError}</span>
            <button
              onClick={handleCloseValidationError}
              className="flex-shrink-0 hover:bg-amber-600 rounded p-0.5 transition-colors"
            >
              <X size={12} />
            </button>
          </div>
          {/* Arrow */}
          <div className="absolute left-1/2 -translate-x-1/2 -bottom-1">
            <div className="w-2 h-2 bg-amber-500 rotate-45" />
          </div>
        </div>
      )}

      <div
        className="relative transition-all duration-200"
        style={{
          minWidth: 240,
          maxWidth: 290,
          background:
            'linear-gradient(180deg, var(--color-iris-node-top, rgba(22,22,28,0.92)), var(--color-iris-node-bottom, rgba(14,14,20,0.96)))',
          backdropFilter: 'blur(14px) saturate(140%)',
          WebkitBackdropFilter: 'blur(14px) saturate(140%)',
          border:
            '1px solid ' +
            (validationError
              ? 'var(--color-iris-warn, #fbbf24)'
              : currentStatus === 'error'
              ? 'var(--color-iris-err, #f87171)'
              : selected
              ? `var(--we-node-border-selected, ${palette.stroke})`
              : 'var(--we-node-border, color-mix(in srgb, var(--color-iris-fg, #fff) 10%, transparent))'),
          borderRadius: 14,
          boxShadow:
            validationError
              ? '0 0 0 4px rgba(251,191,36,0.18), 0 24px 60px -20px rgba(251,191,36,0.45)'
              : currentStatus === 'error'
              ? '0 0 0 4px rgba(248,113,113,0.18), 0 24px 60px -20px rgba(248,113,113,0.45)'
              : selected
              ? `var(--we-node-highlight, 0 0 0 0 transparent), 0 0 0 4px var(--we-node-ring, ${palette.soft}), 0 24px 60px -24px var(--color-iris-node-shadow, ${palette.glow})`
              : 'var(--we-node-highlight, 0 0 0 0 transparent), 0 16px 36px -18px var(--color-iris-node-shadow, rgba(0,0,0,0.7))',
          overflow: 'visible',
        }}
      >
        {/* Header: icon tile · title · index */}
        <div
          className="flex items-center"
          style={{
            padding: '11px 12px 8px',
            gap: 9,
          }}
        >
          <span
            className="inline-flex items-center justify-center flex-shrink-0"
            style={{
              width: 20,
              height: 20,
              borderRadius: 6,
              background: `var(--we-icon-bg, ${palette.soft})`,
              color: `var(--we-icon-fg, ${palette.text})`,
              boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.35), 0 1px 2px rgba(0,0,0,0.25)',
            }}
          >
            {Icon && <Icon size={12} strokeWidth={2.2} />}
          </span>
          <div className="min-w-0 flex-1">
            <div
              className="flex items-center"
              style={{
                fontSize: 12.5,
                fontWeight: 500,
                letterSpacing: '-0.01em',
                gap: 5,
                color: 'var(--color-iris-text-1)',
              }}
            >
              <span
                className="truncate"
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {data.label}
              </span>
            </div>
            {nodeDef?.label && nodeDef.label !== data.label && (
              <div
                style={{
                  fontSize: 10,
                  color: 'var(--color-iris-text-4)',
                  marginTop: 1,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {nodeDef.label}
              </div>
            )}
          </div>
          {validationError ? (
            <AlertTriangle size={14} style={{ color: 'var(--color-iris-warn, #fbbf24)' }} />
          ) : (
            <StatusIcon status={currentStatus} />
          )}
          <span
            className="inline-flex items-center flex-shrink-0"
            style={{ gap: 5, fontFamily: MONO, fontSize: 9.5, color: 'var(--color-iris-text-5, var(--color-iris-text-4))' }}
            title={nodeDef?.category}
          >
            <span style={{ width: 5, height: 5, borderRadius: 999, background: palette.stroke, opacity: 0.85 }} />
            {String(nodeIndex + 1).padStart(2, '0')}
          </span>
        </div>

        {/* Trigger Info Display (left side, no handle) */}
        {data.type.startsWith('TRIGGER_') && (() => {
          const config = data.config as unknown as Record<string, unknown> | undefined;
          const settings = storeConfig?.settings ?? (config?.settings as Record<string, unknown> | undefined) ?? {};

          // TRIGGER_MANUAL: Show user input type and label
          if (data.type === 'TRIGGER_MANUAL') {
            const inputType = (settings.inputType as string) ??
              (config?.inputs as Record<string, unknown> | undefined)?.inputType ?? 'text';
            const inputLabel = (settings.inputLabel as string) ??
              (config?.inputs as Record<string, unknown> | undefined)?.inputLabel ??
              (
                inputType === 'text'
                  ? 'Text Input'
                  : inputType === 'image'
                    ? 'Image Upload'
                    : inputType === 'file'
                      ? 'File Upload'
                      : 'Signal Only'
              );
            const inputTypeLabel =
              inputType === 'none' ? 'Signal' : inputType === 'text' ? 'Text' : inputType === 'image' ? 'Image' : 'File';

            return (
              <TriggerKv
                k={inputType === 'none' ? 'Signal' : `User ${inputTypeLabel}`}
                v={inputLabel}
                accent={palette}
              />
            );
          }

          // TRIGGER_SCHEDULE: Show input type and value preview
          if (data.type === 'TRIGGER_SCHEDULE') {
            const inputType = (settings.inputType as string) || 'text';
            const inputValue = (settings.inputValue as string) || '';
            const inputTypeLabel = inputType === 'none' ? 'None' : inputType === 'text' ? 'Text' : 'Image';
            const previewValue = inputValue.length > 30 ? inputValue.substring(0, 30) + '...' : inputValue;

            return (
              <div
                style={{
                  margin: '2px 10px 6px',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--we-inset-bg, transparent)',
                  border: '1px solid var(--we-inset-border, transparent)',
                }}
              >
                <TriggerKv k="Input" v={inputTypeLabel} accent={palette} inline />
                {inputType !== 'none' && inputValue && (
                  <div
                    title={inputValue}
                    style={{
                      fontSize: 10,
                      color: 'var(--color-iris-text-3)',
                      paddingLeft: 16,
                      marginTop: 2,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {previewValue}
                  </div>
                )}
              </div>
            );
          }

          // TRIGGER_WEBHOOK: Show POST method
          if (data.type === 'TRIGGER_WEBHOOK') {
            return <TriggerKv k="Method" v="POST" mono accent={palette} />;
          }

          // TRIGGER_EVENT: Show event type
          if (data.type === 'TRIGGER_EVENT') {
            const eventType = (settings.eventType as string) || 'custom';
            const eventName = (settings.eventName as string) || '';
            const eventLabel = eventType === 'file_uploaded' ? 'File Uploaded' :
              eventType === 'workflow_completed' ? 'Workflow Completed' :
                eventName || 'Custom Event';

            return <TriggerKv k="Event" v={eventLabel} accent={palette} />;
          }

          return null;
        })()}

        {/* Input Handles */}
        {nodeDef?.inputs && nodeDef.inputs.length > 0 && (
          <div
            className="flex flex-col"
            style={{ padding: '4px 12px 6px', gap: 2 }}
          >
            {/* Numbered reference ports: the next one appears once the previous is used. */}
            {visibleInputPorts(
              nodeDef.inputs,
              (name) => isInputConnected(name) || isInputConfigured(name),
            ).map((input) => (
              <div
                key={input.name}
                className="flex items-center"
                style={{
                  gap: 8,
                  padding: '3px 0',
                  fontSize: 11,
                  color: 'var(--color-iris-text-3)',
                  position: 'relative',
                }}
              >
                <Handle
                  type="target"
                  position={Position.Left}
                  id={input.name}
                  data-hit={input.required ? `${input.label} *` : input.label}
                  className={cn('!border-2', LABEL_DROP_AREA, 'before:left-0 before:pl-[15px] before:pr-2.5')}
                  style={{
                    width: 10,
                    height: 10,
                    left: -17,
                    background: 'var(--we-handle, var(--color-iris-canvas))',
                    borderColor: `var(--we-handle-ring, ${palette.stroke})`,
                    boxShadow: 'none',
                    transition: 'box-shadow 0.18s',
                  }}
                />
                <span className="group-data-connecting/canvas:pointer-events-none" style={{ position: 'relative', top: 4 }}>
                  {input.label}
                  {input.required && (
                    <span
                      style={{
                        marginLeft: 2,
                        color:
                          isInputConnected(input.name) || isInputConfigured(input.name)
                            ? 'var(--color-iris-ok)'
                            : 'var(--color-iris-err)',
                      }}
                    >
                      *
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Execution Progress */}
        {nodeProgress && currentStatus === 'running' && typeof nodeProgress.progress === 'number' && (
          <div style={{ padding: '4px 12px 6px' }}>
            <div
              style={{
                height: 4,
                background: 'var(--color-iris-surf-3)',
                borderRadius: 999,
                overflow: 'hidden',
              }}
            >
              <div
                className="transition-all duration-300"
                style={{
                  height: '100%',
                  width: `${nodeProgress.progress}%`,
                  background: 'var(--color-iris-text-1)',
                }}
              />
            </div>
            <span
              style={{
                fontSize: 10,
                color: 'var(--color-iris-text-4)',
                fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                marginTop: 4,
                display: 'inline-block',
              }}
            >
              {nodeProgress.progress}%
            </span>
          </div>
        )}

        {/* Result preview (image / video outputs), like a preview card */}
        {currentStatus === 'success' &&
          nodeProgress?.output != null &&
          (() => {
            const port = outputPorts.find((o) => o.type === 'image' || o.type === 'video');
            const url = port ? mediaUrlFromOutput(nodeProgress.output, port.name) : null;
            if (!port || !url) return null;
            return (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setActiveOutputPreview(activeOutputPreview === port.name ? null : port.name);
                }}
                className="nodrag block"
                style={{
                  margin: '2px 10px 6px',
                  width: 'calc(100% - 20px)',
                  borderRadius: 9,
                  overflow: 'hidden',
                  background: 'var(--we-inset-bg, var(--color-iris-canvas-2))',
                  border: '1px solid var(--we-inset-border, var(--color-iris-line-1))',
                  padding: 0,
                }}
                title={port.label}
              >
                {port.type === 'video' ? (
                  <video
                    src={url}
                    muted
                    loop
                    autoPlay
                    playsInline
                    style={{ display: 'block', width: '100%', maxHeight: 200, objectFit: 'cover' }}
                  />
                ) : (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={url}
                    alt={port.label}
                    draggable={false}
                    style={{ display: 'block', width: '100%', maxHeight: 200, objectFit: 'cover' }}
                  />
                )}
              </button>
            );
          })()}

        {/* Output Handles */}
        {outputPorts.length > 0 && (
          <div
            className="flex flex-col"
            style={{ padding: '4px 12px 8px', gap: 2 }}
          >
            {outputPorts
              // Filter outputs for trigger nodes
              .filter((output) => {
                // hideHandle ports render in the footer as a debug eye icon, not in the ports list
                if (output.hideHandle) return false;
                // TRIGGER_MANUAL: Hide 'trigger', show only the matching inputType output
                if (data.type === 'TRIGGER_MANUAL') {
                  if (output.name === 'trigger') return false;
                  const config = data.config as unknown as Record<string, unknown> | undefined;
                  const inputType =
                    storeConfig?.settings?.inputType ??
                    (config?.settings as Record<string, unknown> | undefined)?.inputType ??
                    (config?.inputs as Record<string, unknown> | undefined)?.inputType ??
                    'text';
                  const effectiveOutputName = inputType === 'none' ? 'text' : inputType;
                  return output.name === effectiveOutputName;
                }
                // TRIGGER_SCHEDULE: Show output based on inputType (like TRIGGER_MANUAL)
                if (data.type === 'TRIGGER_SCHEDULE') {
                  if (output.name === 'trigger') return false;
                  const config = data.config as unknown as Record<string, unknown> | undefined;
                  const inputType =
                    storeConfig?.settings?.inputType ??
                    (config?.settings as Record<string, unknown> | undefined)?.inputType ??
                    'text';
                  if (inputType === 'none') return false;
                  return output.name === inputType;
                }
                // TRIGGER_WEBHOOK: Hide 'trigger', show payload and headers
                if (data.type === 'TRIGGER_WEBHOOK') {
                  return output.name !== 'trigger';
                }
                // TRIGGER_EVENT: Hide 'trigger', show event data
                if (data.type === 'TRIGGER_EVENT') {
                  return output.name !== 'trigger';
                }
                return true;
              })
              .map((output, index) => {
                // Simplified labels for trigger outputs
                let outputLabel = output.label;
                if (data.type === 'TRIGGER_MANUAL') {
                  const config = data.config as unknown as Record<string, unknown> | undefined;
                  const inputType =
                    storeConfig?.settings?.inputType ??
                    (config?.settings as Record<string, unknown> | undefined)?.inputType ??
                    (config?.inputs as Record<string, unknown> | undefined)?.inputType ??
                    'text';
                  outputLabel = inputType === 'none' ? 'Signal' : 'Output';
                } else if (data.type === 'TRIGGER_SCHEDULE') {
                  outputLabel = 'Output';
                } else if (data.type === 'TRIGGER_WEBHOOK') {
                  outputLabel = output.name === 'payload' ? 'Payload' : output.name === 'headers' ? 'Headers' : output.label;
                } else if (data.type === 'TRIGGER_EVENT') {
                  outputLabel = output.name === 'event' ? 'Event Data' : output.label;
                }

                // Check if this output has data (node completed successfully)
                const hasOutput = currentStatus === 'success' && nodeProgress?.output !== undefined && nodeProgress?.output !== null;
                const hasError = currentStatus === 'error' && nodeProgress?.error;
                const isPreviewOpen = activeOutputPreview === output.name;

                return (
                  <div
                    key={output.name}
                    className="flex items-center justify-end relative"
                    style={{
                      gap: 8,
                      padding: '3px 0',
                      fontSize: 11,
                      color: 'var(--color-iris-text-3)',
                    }}
                  >
                    {/* Output Preview Tooltip */}
                    {isPreviewOpen && hasOutput && (
                      <OutputPreviewTooltip
                        output={nodeProgress!.output}
                        outputType={output.type}
                        portName={output.name}
                        prompt={storeConfig?.settings?.prompt as string || (data.config as unknown as Record<string, unknown>)?.prompt as string}
                        cached={nodeProgress?.cached}
                        onClose={() => setActiveOutputPreview(null)}
                      />
                    )}

                    {/* Error Preview Tooltip */}
                    {isPreviewOpen && hasError && (
                      <ErrorPreviewTooltip
                        error={nodeProgress!.error!}
                        onClose={() => setActiveOutputPreview(null)}
                      />
                    )}

                    {/* Clickable output label when has output or error */}
                    {hasOutput ? (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveOutputPreview(isPreviewOpen ? null : output.name);
                        }}
                        className={cn(
                          'flex items-center gap-1 text-xs px-1.5 py-0.5 rounded transition-all',
                          isPreviewOpen
                            ? 'bg-green-500/30 text-green-300'
                            : 'bg-green-500/20 text-green-400 hover:bg-green-500/30 hover:text-green-300'
                        )}
                        title="Click to preview output"
                      >
                        <Eye size={10} />
                        <span>{outputLabel}</span>
                      </button>
                    ) : hasError ? (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveOutputPreview(isPreviewOpen ? null : output.name);
                        }}
                        className={cn(
                          'flex items-center gap-1 text-xs px-1.5 py-0.5 rounded transition-all',
                          isPreviewOpen
                            ? 'bg-red-500/30 text-red-300'
                            : 'bg-red-500/20 text-red-400 hover:bg-red-500/30 hover:text-red-300'
                        )}
                        title="Click to view error"
                      >
                        <AlertTriangle size={10} />
                        <span>{outputLabel}</span>
                      </button>
                    ) : (
                      <span style={{ position: 'relative', top: 4 }}>{outputLabel}</span>
                    )}
                    {!output.hideHandle && (
                      <Handle
                        type="source"
                        position={Position.Right}
                        id={output.name}
                        data-hit={outputLabel}
                        className={cn('!border-2', LABEL_DROP_AREA, 'before:right-0 before:pr-4 before:pl-2.5')}
                        style={{
                          width: 10,
                          height: 10,
                          right: -18,
                          background: 'var(--we-handle, var(--color-iris-canvas))',
                          borderColor: `var(--we-handle-ring, ${palette.stroke})`,
                          boxShadow:
                            hasOutput || currentStatus === 'running'
                              ? `0 0 0 4px var(--color-iris-surf-hover, ${palette.soft})`
                              : 'none',
                          transition: 'box-shadow 0.18s',
                        }}
                      />
                    )}
                  </div>
                );
              })}
          </div>
        )}

        {/* Footer: status + duration */}
        <div
          className="flex items-center"
          style={{
            margin: '0 10px 10px',
            padding: '5px 8px',
            borderRadius: 8,
            background: 'var(--we-inset-bg, transparent)',
            border: '1px solid var(--we-inset-border, var(--color-iris-line-1))',
            gap: 6,
            fontSize: 10,
            fontFamily: MONO,
            color: 'var(--color-iris-text-4)',
          }}
        >
          {currentStatus === 'running' ? (
            <>
              <Loader2 size={10} className="animate-spin" style={{ color: palette.stroke }} />
              <span>Running…</span>
            </>
          ) : isCachedResult ? (
            <>
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 999,
                  background: 'var(--color-iris-text-3)',
                }}
              />
              <span style={{ color: 'var(--color-iris-text-3)' }}>
                {t('iris.editor.nodeStatusCached') || 'Cached'}
              </span>
            </>
          ) : currentStatus === 'success' ? (
            <>
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 999,
                  background: 'var(--color-iris-ok)',
                }}
              />
              <span style={{ color: 'var(--color-iris-text-3)' }}>OK</span>
            </>
          ) : currentStatus === 'error' ? (
            <>
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 999,
                  background: 'var(--color-iris-err)',
                }}
              />
              <span style={{ color: 'var(--color-iris-err)' }}>Error</span>
            </>
          ) : currentStatus === 'skipped' ? (
            <>
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 999,
                  background: 'var(--color-iris-text-4)',
                }}
              />
              <span>Skipped</span>
            </>
          ) : (
            <>
              <span
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: 999,
                  background: 'color-mix(in srgb, var(--color-iris-fg, #fff) 20%, transparent)',
                }}
              />
              <span>Idle</span>
            </>
          )}
          {/* Debug eye icons for hideHandle outputs (e.g. HTTP Request's `request`) */}
          {(currentStatus === 'success' || currentStatus === 'error') &&
            nodeDef?.outputs
              ?.filter((o) => o.hideHandle)
              .map((output) => {
                const isOpen = activeOutputPreview === output.name;
                const hasOutput =
                  currentStatus === 'success' &&
                  nodeProgress?.output !== undefined &&
                  nodeProgress?.output !== null;
                if (!hasOutput) return null;
                return (
                  <div key={output.name} className="relative">
                    {isOpen && (
                      <OutputPreviewTooltip
                        output={nodeProgress!.output}
                        outputType={output.type}
                        portName={output.name}
                        prompt={undefined}
                        cached={nodeProgress?.cached}
                        onClose={() => setActiveOutputPreview(null)}
                      />
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setActiveOutputPreview(isOpen ? null : output.name);
                      }}
                      className={cn(
                        'inline-flex items-center justify-center rounded transition-colors',
                        isOpen
                          ? 'bg-iris-fg/20 text-iris-fg/90'
                          : 'text-iris-text-4 hover:text-iris-fg/80 hover:bg-iris-fg/10',
                      )}
                      style={{ width: 16, height: 16 }}
                      title={output.label}
                    >
                      <Eye size={10} />
                    </button>
                  </div>
                );
              })}
          <span style={{ flex: 1 }} />
          {nodeProgress?.startedAt && nodeProgress?.completedAt && (
            <span
              style={{
                fontFamily: 'var(--font-mono, ui-monospace, monospace)',
              }}
            >
              {((nodeProgress.completedAt - nodeProgress.startedAt) / 1000).toFixed(2)}s
            </span>
          )}
        </div>

        {/* Actions (visible on hover/select) */}
        {selected && (
          <div
            className="absolute flex we-float we-pop nodrag"
            style={{ top: -42, right: 0, gap: 2, padding: 3, borderRadius: 10 }}
          >
            <button
              type="button"
              onClick={(e) => requestRun(e, 'to')}
              className="we-tool"
              title={runToHereLabel}
              aria-label={runToHereLabel}
            >
              <SkipForward size={14} />
            </button>
            <button
              type="button"
              onClick={(e) => requestRun(e, 'from')}
              className="we-tool"
              title={runFromHereLabel}
              aria-label={runFromHereLabel}
            >
              <RotateCw size={14} />
            </button>
            <button
              type="button"
              onClick={handleDuplicate}
              className="we-tool"
              title={t('iris.actions.duplicate') || 'Duplicate'}
              aria-label={t('iris.actions.duplicate') || 'Duplicate'}
            >
              <Copy size={14} />
            </button>
            <button
              type="button"
              onClick={handleDelete}
              className="we-tool"
              style={{ color: 'var(--color-iris-err)' }}
              title={t('iris.actions.delete') || 'Delete'}
              aria-label={t('iris.actions.delete') || 'Delete'}
            >
              <Trash2 size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

interface TriggerKvProps {
  k: string;
  v: string;
  mono?: boolean;
  inline?: boolean;
  accent: { stroke: string; soft: string; text: string };
}

function TriggerKv({ k, v, mono, inline, accent }: TriggerKvProps) {
  return (
    <div
      className="flex items-center"
      style={
        inline
          ? undefined
          : {
              margin: '2px 10px 6px',
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--we-inset-bg, transparent)',
              border: '1px solid var(--we-inset-border, transparent)',
            }
      }
    >
      <div
        className="flex items-center"
        style={{ gap: 8, fontSize: 11, width: '100%' }}
      >
        <span
          style={{
            fontFamily: 'var(--font-mono, ui-monospace, monospace)',
            fontSize: 10,
            padding: '1px 6px',
            borderRadius: 4,
            color: accent.text,
            background: accent.soft,
            border: `1px solid color-mix(in srgb, ${accent.stroke} 13%, transparent)`,
            flexShrink: 0,
          }}
        >
          {k}
        </span>
        <span
          className="truncate"
          style={{
            color: 'var(--color-iris-text-2)',
            fontFamily: mono ? 'var(--font-mono, ui-monospace, monospace)' : undefined,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={v}
        >
          {v}
        </span>
      </div>
    </div>
  );
}
