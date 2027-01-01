// Which connection attempts the canvas reports as refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getNodeDefinition } from 'iris-nodes';
import { createIrisEditorStore } from '../src/store/iris-editor.ts';
import { isRefusedConnection, isRefusedNode } from '../src/utils/refused-connection.ts';

const store = createIrisEditorStore();
const S = store.getState();
S.initWorkflow('wf', 'Refused');
const add = (type: string) => S.addNode(type, { x: 0, y: 0 }, { type, label: type });
const check = store.getState().checkConnection;
const trigger = add('TRIGGER_MANUAL');
const llm = add('GEN_TEXT_TO_TEXT');
const image = add('GEN_IMAGE_TO_IMAGE');
const imageIn = getNodeDefinition('GEN_IMAGE_TO_IMAGE')!.inputs.find((p) => p.type === 'image')!.name;
const from = { nodeId: trigger, id: 'text', type: 'source' } as const;

test('fitting connections are not refused, from either end and after connecting', () => {
  const to = { nodeId: llm, id: 'prompt', type: 'target' } as const;
  assert.equal(isRefusedConnection(from, to, check), false);
  assert.equal(isRefusedConnection(to, from, check), false);
  S.onConnect({ source: trigger, sourceHandle: 'text', target: llm, targetHandle: 'prompt' });
  assert.equal(isRefusedConnection(from, to, check), false);
});

test('wrong type, same side and same node are refused; letting go in place is not', () => {
  assert.equal(isRefusedConnection(from, { nodeId: image, id: imageIn, type: 'target' }, check), true);
  assert.equal(isRefusedConnection(from, { nodeId: llm, id: 'text', type: 'source' }, check), true);
  assert.equal(isRefusedConnection({ nodeId: llm, id: 'text', type: 'source' }, { nodeId: llm, id: 'prompt', type: 'target' }, check), true);
  assert.equal(isRefusedConnection(from, from, check), false);
});

test('a node body is refused only when none of its handles fit', () => {
  const ports = (type: string) => getNodeDefinition(type)!;
  const llmOut = { nodeId: llm, id: 'text', type: 'source' } as const;
  assert.equal(isRefusedNode(llmOut, trigger, ports('TRIGGER_MANUAL'), check), true);
  assert.equal(isRefusedNode(from, image, ports('GEN_IMAGE_TO_IMAGE'), check), false);
  assert.equal(isRefusedNode(from, trigger, ports('TRIGGER_MANUAL'), check), false);
});
