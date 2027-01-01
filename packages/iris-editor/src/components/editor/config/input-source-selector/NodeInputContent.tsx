'use client';

import { cn } from '@editor/lib/convert/string';
import { Workflow } from '@parallax-ai/icons/react';
import { AvailableOutput } from './types';
import Select from '@editor/components/common/select/Select';

interface NodeInputContentProps {
  availableOutputs: AvailableOutput[];
  currentNodeRef: string | undefined;
  currentOutputRef: string | undefined;
  onNodeRefChange: (nodeId: string, outputName: string) => void;
}

export function NodeInputContent({
  availableOutputs,
  currentNodeRef,
  currentOutputRef,
  onNodeRefChange,
}: NodeInputContentProps) {
  if (availableOutputs.length === 0) {
    return (
      <p className="text-xs text-iris-text-4 text-center py-2">
        No compatible upstream nodes
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <div className="relative">
        <Workflow
          size={14}
          aria-hidden="true"
          className="absolute left-3 top-1/2 -translate-y-1/2 text-iris-text-3 pointer-events-none"
        />
        <Select
          value={currentNodeRef && currentOutputRef ? `${currentNodeRef}:${currentOutputRef}` : ''}
          onChange={(e) => {
            const [selectedNodeId, outputName] = e.target.value.split(':');
            onNodeRefChange(selectedNodeId, outputName);
          }}
          className={cn(
            'w-full px-3 py-2 text-sm rounded-md cursor-pointer',
            'bg-iris-fg/5 border border-iris-fg/10',
            'text-iris-fg',
            'focus:outline-none focus:border-iris-tint-400/50',
            'pl-9'
          )}
        >
          <option value="">Select output...</option>
          {availableOutputs.map((output) => (
            <option
              key={`${output.nodeId}:${output.outputName}`}
              value={`${output.nodeId}:${output.outputName}`}
            >
              {output.nodeName} / {output.outputLabel}
            </option>
          ))}
        </Select>
      </div>

      {/* Variable reference preview */}
      {currentNodeRef && currentOutputRef && (
        <div className="p-2 rounded-md bg-iris-tint-400/10 border border-iris-tint-400/30">
          <code className="text-xs text-iris-tint-200">
            {`{{${currentNodeRef}.${currentOutputRef}}}`}
          </code>
        </div>
      )}
    </div>
  );
}
