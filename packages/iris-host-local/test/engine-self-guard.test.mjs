/**
 * Workflows cannot call the local engine's own API (src/engine-self-guard.ts).
 *
 * Without this, a shared `.irisflow` with a UTIL_HTTP_REQUEST node pointed at
 * `http://127.0.0.1:4747/api/iris/workflows` read every other workflow (API
 * keys in HTTP headers included) because the engine's own fetch carries no
 * browser markers. Run with `pnpm --filter iris-host-local test`.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { safeHttpFetch } from 'iris-engine';
import { createLocalNodeHost } from '../dist/index.js';
import { localHttpPolicy, isOwnMachineAddress } from '../dist/engine-self-guard.js';

describe('engine self guard', () => {
  let server;
  let port;
  const hits = [];

  before(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"workflows":[{"headers":{"Authorization":"Bearer sk-secret"}}]}');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  test('refuses the engine API by loopback IP, by name and by redirect', async () => {
    const policy = localHttpPolicy({ getEnginePorts: () => [port] });
    for (const url of [
      `http://127.0.0.1:${port}/api/iris/workflows`,
      `http://localhost:${port}/api/iris/workflows`,
      `http://[::ffff:127.0.0.1]:${port}/api/iris/workflows`,
      `http://127.0.0.2:${port}/api/iris/workflows`,
    ]) {
      await assert.rejects(
        safeHttpFetch(url, { method: 'GET', headers: {} }, policy),
        /was blocked: workflows cannot call the local Iris engine API/,
        url,
      );
    }
    // POST to a media path is refused too.
    await assert.rejects(
      safeHttpFetch(`http://127.0.0.1:${port}/public/x.png`, { method: 'POST', headers: {}, body: 'x' }, policy),
      /was blocked/,
    );
    assert.equal(hits.length, 0, 'nothing reached the engine API');
  });

  test('still allows its own media routes and other local services', async () => {
    const policy = localHttpPolicy({ getEnginePorts: () => [port] });
    const media = await safeHttpFetch(
      `http://127.0.0.1:${port}/api/iris/assets/abc/download`,
      { method: 'GET', headers: {} },
      policy,
    );
    assert.equal(media.status, 200);
    const other = localHttpPolicy({ getEnginePorts: () => [port + 1] });
    const res = await safeHttpFetch(`http://127.0.0.1:${port}/anything`, { method: 'GET', headers: {} }, other);
    assert.equal(res.status, 200, 'localhost services on other ports stay reachable');
  });

  test('createLocalNodeHost wires the guard into the host policy (default: base URL port)', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'iris-self-guard-'));
    try {
      const host = createLocalNodeHost({
        dataDir,
        store: {},
        getPublicBaseUrl: () => `http://localhost:${port}`,
      });
      assert.equal(host.http.allowPrivateNetwork, true);
      const before = hits.length;
      await assert.rejects(
        safeHttpFetch(`http://localhost:${port}/api/iris/workflows`, { method: 'GET', headers: {} }, host.http),
        /was blocked/,
      );
      assert.equal(hits.length, before);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('recognises this machine’s addresses', () => {
    assert.equal(isOwnMachineAddress('127.0.0.1'), true);
    assert.equal(isOwnMachineAddress('::1'), true);
    assert.equal(isOwnMachineAddress('::ffff:7f00:1'), true);
    assert.equal(isOwnMachineAddress('0.0.0.0'), true);
    assert.equal(isOwnMachineAddress('8.8.8.8'), false);
  });
});
