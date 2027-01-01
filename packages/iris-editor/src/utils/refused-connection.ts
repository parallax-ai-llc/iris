import type { Connection } from '@xyflow/react';
import type { ConnectResult } from 'iris-nodes';

export interface ConnectEnd {
  nodeId: string;
  id?: string | null;
  type: 'source' | 'target';
}

type Check = (connection: Connection) => ConnectResult;

/**
 * Did the user try a connection between two handles that the rules refuse?
 * Letting go on the handle the drag started from is a cancel, not an attempt.
 */
export function isRefusedConnection(from: ConnectEnd, to: ConnectEnd, check: Check): boolean {
  if (from.nodeId === to.nodeId && from.type === to.type && (from.id ?? null) === (to.id ?? null)) return false;
  // Output to output, or input to input.
  if (from.type === to.type) return true;
  const [source, target] = from.type === 'source' ? [from, to] : [to, from];
  return !check({
    source: source.nodeId,
    sourceHandle: source.id ?? null,
    target: target.nodeId,
    targetHandle: target.id ?? null,
  }).ok;
}

/**
 * Dropped on a node's body instead of a handle: refused when none of the
 * node's handles could take the connection (a trigger has no inputs at all).
 */
export function isRefusedNode(
  from: ConnectEnd,
  nodeId: string,
  ports: { inputs: readonly { name: string }[]; outputs: readonly { name: string }[] },
  check: Check,
): boolean {
  if (from.nodeId === nodeId) return false;
  const type = from.type === 'source' ? 'target' : 'source';
  const candidates = type === 'target' ? ports.inputs : ports.outputs;
  return candidates.every((p) => isRefusedConnection(from, { nodeId, id: p.name, type }, check));
}
