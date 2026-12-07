/**
 * Local batch parity with the cloud batch service: form-trigger workflows get
 * the row values as `inputs.fields`, and the job keeps its description.
 * Run with `pnpm --filter iris-host-local test` (builds first; imports `dist/`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BatchManager } from '../dist/batch.js';

function fakes(nodeType) {
  const calls = [];
  const store = {
    async getWorkflow() {
      return { id: 'wf', nodes: [{ nodeId: 't', type: nodeType }], edges: [] };
    },
    async getExecution(id) {
      return { id, status: 'COMPLETED', outputAssets: [] };
    },
  };
  const engine = {
    async execute(_id, _user, options) {
      calls.push(options);
      return { id: `exec-${calls.length}` };
    },
  };
  return { store, engine, calls };
}

async function runOnce(nodeType) {
  const dir = await mkdtemp(path.join(tmpdir(), 'iris-batch-'));
  try {
    const { store, engine, calls } = fakes(nodeType);
    const batch = new BatchManager(dir, engine, store, 'local');
    const job = await batch.createJob({
      workflowId: 'wf',
      name: 'Job',
      description: 'Rows from a sheet',
      rows: [{ Topic: 'cats' }],
      columnMapping: { Topic: 'topic' },
    });
    assert.equal(job.description, 'Rows from a sheet');
    await batch.start(job.id);
    for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise(r => setTimeout(r, 20));
    for (let i = 0; i < 100; i++) {
      const s = await batch.getJob(job.id);
      if (s.status === 'COMPLETED') break;
      await new Promise(r => setTimeout(r, 20));
    }
    return calls[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('form-trigger workflows receive row values as inputs.fields', async () => {
  const options = await runOnce('TRIGGER_FORM');
  assert.deepEqual(options.inputs, { topic: 'cats', fields: { topic: 'cats' } });
});

test('other workflows receive the row values as they are', async () => {
  const options = await runOnce('TRIGGER_MANUAL');
  assert.deepEqual(options.inputs, { topic: 'cats' });
});
