/**
 * Outbound-fetch guard (src/safe-http.ts) and the fetches that now go through
 * it: UTIL_HTTP_REQUEST, the web scraper's readability path, GEN_VIDEO_SUBTITLE
 * and the adapters' `fetchAsBase64`. Also the ReDoS shapes of safe-expression.
 * Local HTTP servers only; nothing leaves the machine.
 * Run with `pnpm --filter iris-engine test`.
 */
import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns';
import zlib from 'node:zlib';
import {
  safeHttpFetch,
  safeHttpFetchBuffer,
  sanitizeOutboundHeaders,
  runWithHttpPolicy,
  fetchAsBase64,
  webScrape,
  validateExpression,
} from '../dist/index.js';
import { NodeExecutor } from '../dist/node-executor.js';

/** A loopback server that records every request it gets. */
async function startServer(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    hits,
    port: server.address().port,
    close: () =>
      new Promise(r => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

const ok = body => (req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(body);
};

/** Make `name` resolve to `address` through dns.lookup (what sockets use). */
function fakeDns(name, address) {
  const real = dns.lookup;
  const calls = [];
  dns.lookup = (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (hostname !== name) return real(hostname, options, callback);
    calls.push(hostname);
    const family = address.includes(':') ? 6 : 4;
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
  return { calls, restore: () => (dns.lookup = real) };
}

describe('safeHttpFetch: the checked address is the connected address', () => {
  let srv;
  before(async () => {
    srv = await startServer(ok('secret'));
  });
  after(() => srv.close());

  test('strict: a hostname that resolves to loopback is refused before connecting', async () => {
    const dnsFake = fakeDns('rebind.test', '127.0.0.1');
    try {
      await assert.rejects(
        safeHttpFetch(`http://rebind.test:${srv.port}/`, { method: 'GET', headers: {} }),
        /was blocked/,
      );
      assert.equal(srv.hits.length, 0, 'no request reached the private address');
    } finally {
      dnsFake.restore();
    }
  });

  test('the socket uses the single answer that was checked (no second resolution)', async () => {
    const dnsFake = fakeDns('rebind.test', '127.0.0.1');
    const seen = [];
    try {
      const res = await safeHttpFetch(
        `http://rebind.test:${srv.port}/x`,
        { method: 'GET', headers: {} },
        {
          allowPrivateNetwork: true,
          isDeniedDestination: d => {
            seen.push(d.address);
            return null;
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(res.bodyText, 'secret');
      assert.equal(dnsFake.calls.length, 1, 'resolved exactly once');
      assert.deepEqual(seen, ['127.0.0.1'], 'the policy saw the connected address');
    } finally {
      dnsFake.restore();
    }
  });

  test('strict: metadata IP literals are refused', async () => {
    await assert.rejects(
      safeHttpFetch('http://169.254.169.254/computeMetadata/v1/', {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
      }),
      /was blocked/,
    );
    await assert.rejects(
      safeHttpFetch('http://[::ffff:169.254.169.254]/', { method: 'GET', headers: {} }),
      /was blocked/,
    );
  });

  test('strict: cloud-metadata and transport headers are dropped', () => {
    const out = sanitizeOutboundHeaders(
      {
        'Metadata-Flavor': 'Google',
        'X-Google-Metadata-Request': 'True',
        'X-aws-ec2-metadata-token': 't',
        Host: 'metadata.google.internal',
        Authorization: 'Bearer user-key',
      },
      false,
    );
    assert.deepEqual(out, { Authorization: 'Bearer user-key' });
    // The desktop host (private network allowed) keeps user headers as is.
    assert.equal(
      sanitizeOutboundHeaders({ 'Metadata-Flavor': 'Google' }, true)['Metadata-Flavor'],
      'Google',
    );
  });

  test('a redirect hop is re-checked against the policy', async () => {
    const target = await startServer(ok('internal'));
    const redirector = await startServer((req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${target.port}/admin` });
      res.end();
    });
    try {
      await assert.rejects(
        safeHttpFetch(
          `http://127.0.0.1:${redirector.port}/`,
          { method: 'GET', headers: {} },
          {
            allowPrivateNetwork: true,
            isDeniedDestination: d => (d.port === target.port ? 'not this one' : null),
          },
        ),
        /was blocked: not this one/,
      );
      assert.equal(target.hits.length, 0);
    } finally {
      await target.close();
      await redirector.close();
    }
  });

  test('gzip bodies are decoded and the cap applies to the decoded size', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 0x61);
    const gz = zlib.gzipSync(big);
    const s = await startServer((req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
      res.end(gz);
    });
    try {
      const policy = { allowPrivateNetwork: true };
      const full = await safeHttpFetchBuffer(`http://127.0.0.1:${s.port}/`, { method: 'GET', headers: {} }, policy);
      assert.equal(full.body.length, big.length);
      await assert.rejects(
        safeHttpFetchBuffer(
          `http://127.0.0.1:${s.port}/`,
          { method: 'GET', headers: {} },
          { ...policy, maxResponseBytes: 1024 * 1024 },
        ),
        /size limit/,
      );
    } finally {
      await s.close();
    }
  });

  test('POST sends the body and follows fetch redirect semantics', async () => {
    const s = await startServer((req, res) => {
      if (req.url === '/form') {
        res.writeHead(303, { location: '/done' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('done');
    });
    try {
      const res = await safeHttpFetch(
        `http://127.0.0.1:${s.port}/form`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' },
        { allowPrivateNetwork: true },
      );
      assert.equal(res.bodyText, 'done');
      assert.equal(s.hits[0].method, 'POST');
      assert.equal(s.hits[0].headers['content-length'], '7');
      assert.equal(s.hits[1].method, 'GET');
    } finally {
      await s.close();
    }
  });
});

describe('fetches that used to bypass the guard', () => {
  let srv;
  before(async () => {
    srv = await startServer(ok('<html><head><title>Internal</title></head><body><p>token</p></body></html>'));
  });
  after(() => srv.close());

  test('WEB_SCRAPER readability refuses private addresses on a strict host', async () => {
    for (const url of [`http://127.0.0.1:${srv.port}/`, `http://localhost:${srv.port}/`]) {
      await assert.rejects(
        webScrape({ url, provider: 'readability', includeRawHtml: true }),
        /was blocked/,
      );
    }
    assert.equal(srv.hits.length, 0);
  });

  test('WEB_SCRAPER readability still works where the host allows private addresses', async () => {
    const out = await webScrape({
      url: `http://127.0.0.1:${srv.port}/`,
      provider: 'readability',
      includeRawHtml: true,
      httpPolicy: { allowPrivateNetwork: true },
    });
    assert.match(out.rawHtml, /token/);
  });

  test('fetchAsBase64 (provider media inputs) follows the ambient host policy', async () => {
    const before = srv.hits.length;
    await assert.rejects(fetchAsBase64(`http://127.0.0.1:${srv.port}/img`), /was blocked/);
    assert.equal(srv.hits.length, before);
    const fetched = await runWithHttpPolicy({ allowPrivateNetwork: true }, () =>
      fetchAsBase64(`http://127.0.0.1:${srv.port}/img`),
    );
    assert.equal(fetched.buffer.toString('utf-8').includes('token'), true);
    const data = await fetchAsBase64('data:text/plain;base64,aGk=');
    assert.equal(data.buffer.toString(), 'hi');
  });

  test('GEN_VIDEO_SUBTITLE does not download from private addresses on a strict host', async () => {
    const host = {
      media: {},
      assets: { async getAssetById() { return null; } },
      workflow: { async listNodes() { return []; } },
      usage: {
        async checkNodeTokens() { return { allowed: true }; },
        async consumeNodeTokens() { return 0; },
      },
      transcription: {
        async transcribe() {
          throw new Error('should not be reached');
        },
      },
      // no `http`: the cloud's strict posture
    };
    const before = srv.hits.length;
    const result = await new NodeExecutor(host).execute({
      node: {
        id: 'n',
        nodeId: 'n',
        type: 'GEN_VIDEO_SUBTITLE',
        label: 'Subtitle',
        config: {},
        inputPorts: [],
        outputPorts: [],
      },
      inputs: { video: `http://127.0.0.1:${srv.port}/v.mp4` },
      variables: {},
      context: { executionId: 'e', workflowId: 'w', userId: 'u' },
    });
    assert.equal(result.status, 'failed');
    assert.match(JSON.stringify(result.error), /was blocked/);
    assert.equal(srv.hits.length, before, 'the private URL was never requested');
  });
});

describe('safe-expression: catastrophic regex shapes', () => {
  test('rejects alternation and nested quantifiers inside repeated groups', () => {
    for (const re of ['/(a|a)+$/', '/((a)+)+$/', '/((a+))+$/', '/(?:a+)+$/', '/(a?){25}a{25}/', '/(\\w|\\d)*x/', '/(a)\\1/', '/(ab|a)+$/', '/(a|ab)*c/', '/(?:\\.|.)+$/', '/(?:x|[x])+$/']) {
      assert.notEqual(validateExpression(`${re}.test(input)`), null, re);
    }
  });

  test('keeps ordinary patterns', () => {
    for (const re of ['/^\\d{3}-\\d{4}$/', '/(foo|bar)/', '/^(\\w+)@(\\w+)\\.com$/', '/[\\w-]+/', '/(ab){2}/', '/\\u{1F600}/u', '/^(?:a|b)+$/', '/(?:-|_|\\.)+/', '/drop|down|lower/i']) {
      assert.equal(validateExpression(`${re}.test(input)`), null, re);
    }
  });
});
