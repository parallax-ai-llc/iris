/**
 * safe-http — guarded fetch for the UTIL_HTTP_REQUEST / OUTPUT_WEBHOOK nodes,
 * the web scraper, and media downloads (`fetchMediaAsBuffer` in
 * media-source.ts).
 *
 * The nodes let workflow authors call arbitrary URLs, so a raw `fetch` is a
 * textbook SSRF vector on a cloud host: `http://169.254.169.254` reaches the
 * GCP/AWS metadata service (service-account token theft), and `localhost` /
 * RFC-1918 addresses reach internal services.
 *
 * This module provides `safeHttpFetch` / `safeHttpFetchBuffer`, which:
 *   - only allow http:/https: URLs;
 *   - check the address the socket ACTUALLY connects to, inside the socket's
 *     own `lookup` (IP pinning). The address that was validated is the address
 *     that is used, so a rebinding DNS server (TTL 0, public answer first,
 *     169.254.169.254 second) cannot slip past the check. IP-literal hosts skip
 *     `lookup`, so they are checked at URL-parse time;
 *   - unless the host opts out via `allowPrivateNetwork`, refuse private /
 *     loopback / link-local / reserved addresses (every A/AAAA record must be
 *     public), and drop cloud-metadata request headers (`Metadata-Flavor`, ...);
 *   - let a host refuse specific destinations even when private addresses are
 *     allowed (`isDeniedDestination`, e.g. the desktop engine's own API port);
 *   - follow redirects manually (default max 5) and re-validate every hop,
 *     stripping auth-bearing headers on cross-origin hops;
 *   - enforce one overall deadline (default 30s) shared across all hops and
 *     the body read;
 *   - cap the buffered (decompressed) response body (default 10MB).
 *
 * The policy comes from the host seam (`NodeExecutorHost.http`): the cloud
 * uses the strict defaults; a self-hosted local host (iris-host-local /
 * iris desktop) runs on the user's own machine where calling localhost is
 * legitimate, so it sets `allowPrivateNetwork: true` and denies only its own
 * engine API. Timeout and size caps apply on every host.
 */

import { currentAbortSignal, RunAbortedError } from './abort-scope.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net, { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';

/** Where a request is about to connect (one per hop / connection). */
export interface HttpDestination {
  /** The hop's URL (path included, so a host can allow some paths only). */
  url: URL;
  /** HTTP method of the hop (upper case). */
  method: string;
  /** IP address the socket will connect to. */
  address: string;
  /** TCP port the socket will connect to. */
  port: number;
}

/** Per-host policy for the UTIL_HTTP_REQUEST node's outbound fetch. */
export interface HttpRequestPolicy {
  /** Allow requests that resolve to private / loopback / link-local /
   *  reserved addresses. Default `false` (SSRF guard ON). Only a self-hosted
   *  host running on the user's own machine should enable this. */
  allowPrivateNetwork?: boolean;
  /** Return a reason string to refuse a destination (checked for every hop
   *  against the address the socket really connects to), or null to allow.
   *  Applies in both modes — the desktop host uses it to keep workflows away
   *  from its own engine API. */
  isDeniedDestination?: (destination: HttpDestination) => string | null;
  /** Overall deadline for the whole request (all redirect hops + body read),
   *  in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Maximum buffered response body size in bytes. Default 10 MiB. */
  maxResponseBytes?: number;
  /** Maximum number of redirects followed. Default 5. */
  maxRedirects?: number;
}

const policyScope = new AsyncLocalStorage<HttpRequestPolicy | undefined>();

/** Run `fn` with `policy` as the ambient outbound-fetch policy. `NodeExecutor`
 *  installs the host's policy for every node, so code without host access
 *  (provider adapters) can still apply it via `currentHttpPolicy()`. */
export function runWithHttpPolicy<T>(
  policy: HttpRequestPolicy | undefined,
  fn: () => T
): T {
  return policyScope.run(policy, fn);
}

/** The ambient outbound-fetch policy, or undefined (= strict cloud posture)
 *  outside a node run. */
export function currentHttpPolicy(): HttpRequestPolicy | undefined {
  return policyScope.getStore();
}

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const DEFAULT_HTTP_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_HTTP_MAX_REDIRECTS = 5;

/** What the node needs back: status + buffered body (already size-capped). */
export interface SafeHttpResult {
  status: number;
  bodyText: string;
  /** URL of the final (non-redirect) response, after following redirects. */
  finalUrl: string;
}

/** Binary variant of `SafeHttpResult` — used for media downloads
 *  (`fetchMediaAsBuffer`), where the body must stay a raw Buffer and the
 *  Content-Type header matters. */
export interface SafeHttpBufferResult {
  status: number;
  body: Buffer;
  /** Raw Content-Type header of the final response, or null when absent. */
  contentType: string | null;
  /** URL of the final (non-redirect) response, after following redirects. */
  finalUrl: string;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    n = n * 256 + value;
  }
  // Coerce to unsigned so 224.0.0.0/4 and above compare correctly.
  return n >>> 0;
}

/** Blocked IPv4 ranges as [network, prefixLength]. Everything here is
 *  non-routable or infrastructure-internal: private (RFC 1918), loopback,
 *  link-local (cloud metadata lives at 169.254.169.254), CGNAT, benchmarking,
 *  multicast, and reserved space. */
const BLOCKED_IPV4_RANGES: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT (some clouds expose metadata here too)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local — GCP/AWS metadata service
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

const BLOCKED_IPV4 = BLOCKED_IPV4_RANGES.map(([network, prefix]) => {
  const base = ipv4ToInt(network) as number;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { base: (base & mask) >>> 0, mask };
});

function isForbiddenIPv4Int(n: number): boolean {
  return BLOCKED_IPV4.some(({ base, mask }) => ((n & mask) >>> 0) === base);
}

/** Expand an IPv6 literal (as validated by `net.isIP`) into 8 hextets, or
 *  null if it can't be parsed. Handles `::` compression, zone ids, and an
 *  embedded IPv4 tail (`::ffff:1.2.3.4`). */
function expandIPv6(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Rewrite an embedded IPv4 tail as two hex groups so one code path below
  // handles both forms.
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    const v4 = ipv4ToInt(ip.slice(lastColon + 1));
    if (v4 === null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;

  const hextets = groups.map(g => parseInt(g, 16));
  if (hextets.some(h => Number.isNaN(h) || h < 0 || h > 0xffff)) return null;
  return hextets;
}

function isForbiddenIPv6(hextets: number[]): boolean {
  const allZeroThrough = (end: number) =>
    hextets.slice(0, end).every(h => h === 0);

  // ::(unspecified) and ::1 (loopback)
  if (allZeroThrough(7) && (hextets[7] === 0 || hextets[7] === 1)) return true;
  // fc00::/7 — unique local addresses
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 — link-local
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 — deprecated site-local
  if ((hextets[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 — multicast
  if ((hextets[0] & 0xff00) === 0xff00) return true;
  // 2001::/32 — Teredo (tunnels to an arbitrary IPv4)
  if (hextets[0] === 0x2001 && hextets[1] === 0) return true;
  // 2002::/16 — 6to4, embeds an IPv4 address in hextets 1-2.
  if (hextets[0] === 0x2002) {
    return isForbiddenIPv4Int(((hextets[1] << 16) | hextets[2]) >>> 0);
  }

  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): defer to
  // the embedded IPv4 verdict so e.g. ::ffff:169.254.169.254 stays blocked.
  if (allZeroThrough(5) && (hextets[5] === 0xffff || hextets[5] === 0)) {
    return isForbiddenIPv4Int(((hextets[6] << 16) | hextets[7]) >>> 0);
  }
  // 64:ff9b::/96 — NAT64, also embeds an IPv4 address.
  if (
    hextets[0] === 0x64 &&
    hextets[1] === 0xff9b &&
    hextets.slice(2, 6).every(h => h === 0)
  ) {
    return isForbiddenIPv4Int(((hextets[6] << 16) | hextets[7]) >>> 0);
  }
  return false;
}

/** True when the address is private / loopback / link-local / reserved — i.e.
 *  a request there from a cloud host would be an SSRF. Unparseable input is
 *  treated as forbidden. */
export function isForbiddenIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    return n === null ? true : isForbiddenIPv4Int(n);
  }
  if (kind === 6) {
    const hextets = expandIPv6(ip);
    return hextets === null ? true : isForbiddenIPv6(hextets);
  }
  return true;
}

/** Error raised when a destination is refused by policy. The message always
 *  contains "was blocked" (hosts match on it to tell policy refusals apart
 *  from transient network failures). */
export class HttpRequestBlockedError extends Error {
  readonly code = 'HTTP_REQUEST_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'HttpRequestBlockedError';
  }
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function defaultPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

/** Parse + validate a URL for outbound fetch: http/https only, and (unless
 *  `allowPrivateNetwork`) an IP-literal host must be public. Host NAMES are
 *  not resolved here — the address is checked when the socket connects (see
 *  `guardedLookup`), which is the only check DNS rebinding cannot dodge.
 *  Throws a user-facing Error when the URL is not allowed. */
export async function assertHttpUrlAllowed(
  rawUrl: string,
  allowPrivateNetwork: boolean
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported protocol "${parsed.protocol.replace(/:$/, '')}" — only http and https are allowed.`
    );
  }
  if (allowPrivateNetwork) return parsed;

  const bare = stripBrackets(parsed.hostname);
  if (isIP(bare) && isForbiddenIp(bare)) {
    throw new HttpRequestBlockedError(
      `Request to "${parsed.hostname}" was blocked: private, loopback, and reserved addresses are not allowed on this host.`
    );
  }
  return parsed;
}

/**
 * The socket's own `lookup`: resolves the host, refuses the connection when
 * any answer is not allowed, and hands the socket exactly the addresses that
 * were checked. Because the check and the connect use the same answer, a
 * rebinding DNS server gets no second chance.
 */
function guardedLookup(
  check: (address: string) => string | null
): net.LookupFunction {
  return ((
    hostname: string,
    options: dns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ): void => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      const list = addresses as dns.LookupAddress[];
      if (list.length === 0) {
        callback(
          Object.assign(new Error(`Could not resolve host "${hostname}".`), {
            code: 'ENOTFOUND',
          }),
          '',
          0
        );
        return;
      }
      for (const { address } of list) {
        const reason = check(address);
        if (reason) {
          callback(new HttpRequestBlockedError(reason), '', 0);
          return;
        }
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  }) as unknown as net.LookupFunction;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  const cause = (error as { cause?: unknown }).cause;
  return (
    cause instanceof Error &&
    (cause.name === 'TimeoutError' || cause.name === 'AbortError')
  );
}

/** Headers never forwarded across a cross-origin redirect. */
const AUTH_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

/** Headers the cloud metadata services require. A workflow on a cloud host
 *  never has a reason to send them, so they are dropped there (defence in
 *  depth behind the address check). */
const METADATA_HEADERS = [
  'metadata-flavor', // GCP
  'x-google-metadata-request', // GCP (legacy)
  'x-aws-ec2-metadata-token', // AWS IMDSv2
  'x-aws-ec2-metadata-token-ttl-seconds',
  'metadata', // Azure IMDS
];

/** Connection-level headers the transport sets itself (fetch refuses them
 *  too). A user-supplied `Host` would also let a request pose as another
 *  virtual host on the checked address. */
const TRANSPORT_HEADERS = [
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'expect',
  'te',
  'trailer',
];

/** Drop transport headers always and cloud-metadata headers unless private
 *  network access is allowed. Exported for tests. */
export function sanitizeOutboundHeaders(
  headers: Record<string, string>,
  allowPrivateNetwork: boolean
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (TRANSPORT_HEADERS.includes(lower)) continue;
    if (!allowPrivateNetwork && METADATA_HEADERS.includes(lower)) continue;
    out[key] = value;
  }
  return out;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some(k => k.toLowerCase() === name);
}

interface HopRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  allowPrivateNetwork: boolean;
  isDeniedDestination?: (destination: HttpDestination) => string | null;
}

/** One HTTP exchange over a fresh, address-checked socket (no keep-alive pool:
 *  every connection runs the lookup check). Resolves with the response head;
 *  the caller reads or discards the body. */
function requestOnce(hop: HopRequest): Promise<IncomingMessage> {
  const { url, method, allowPrivateNetwork, isDeniedDestination } = hop;
  const port = defaultPort(url);
  const check = (address: string): string | null => {
    if (!allowPrivateNetwork && isForbiddenIp(address)) {
      return `Request to "${url.hostname}" was blocked: it resolves to a private or reserved address (${address}), which is not allowed on this host.`;
    }
    const denied = isDeniedDestination?.({ url, method, address, port });
    return denied
      ? `Request to "${url.hostname}" was blocked: ${denied}`
      : null;
  };

  // IP-literal hosts never reach `lookup`; check them here.
  const literal = stripBrackets(url.hostname);
  if (isIP(literal)) {
    const reason = check(literal);
    if (reason) return Promise.reject(new HttpRequestBlockedError(reason));
  }

  const headers: Record<string, string> = { ...hop.headers };
  if (!hasHeader(headers, 'accept')) headers['Accept'] = '*/*';
  if (!hasHeader(headers, 'user-agent')) headers['User-Agent'] = 'node';
  if (!hasHeader(headers, 'accept-encoding')) {
    headers['Accept-Encoding'] = 'gzip, deflate, br';
  }
  let payload: Buffer | undefined;
  if (hop.body !== undefined) {
    payload = Buffer.from(hop.body, 'utf-8');
    if (!hasHeader(headers, 'content-type')) {
      headers['Content-Type'] = 'text/plain;charset=UTF-8';
    }
    headers['Content-Length'] = String(payload.length);
  }

  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<IncomingMessage>((resolve, reject) => {
    let req: http.ClientRequest;
    try {
      req = transport.request(url, {
        method,
        headers,
        agent: false,
        lookup: guardedLookup(check),
        signal: hop.signal,
      });
    } catch (error) {
      // Invalid header names/values and the like.
      reject(error);
      return;
    }
    req.once('response', resolve);
    req.once('error', reject);
    req.end(payload);
  });
}

/** Decode a body by its Content-Encoding the way fetch does. Unknown
 *  encodings pass through untouched. */
function decodedBody(response: IncomingMessage): Readable {
  const encoding = String(response.headers['content-encoding'] ?? '')
    .trim()
    .toLowerCase();
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return response.pipe(zlib.createGunzip());
  }
  if (encoding === 'deflate') return response.pipe(zlib.createInflate());
  if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
  return response;
}

async function readBodyCapped(
  response: IncomingMessage,
  maxBytes: number
): Promise<Buffer> {
  const mb = maxBytes / (1024 * 1024);
  const capLabel =
    mb >= 1 ? `${Math.round(mb)}MB` : `${Math.round(maxBytes / 1024)}KB`;
  const sizeError = () =>
    new Error(`Response exceeded the ${capLabel} size limit and was discarded.`);

  const encoded = response.headers['content-encoding'];
  const contentLength = Number(response.headers['content-length']);
  if (!encoded && Number.isFinite(contentLength) && contentLength > maxBytes) {
    response.destroy();
    throw sizeError();
  }

  const stream = decodedBody(response);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > maxBytes) throw sizeError();
      chunks.push(buf);
    }
  } finally {
    if (total > maxBytes || !response.complete) {
      response.destroy();
      if (stream !== response) (stream as Readable).destroy();
    }
  }
  return Buffer.concat(chunks);
}

function headerString(
  value: string | string[] | undefined
): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? value.join(', ') : value;
}

/**
 * SSRF-guarded, deadline-bounded, size-capped fetch returning the raw body
 * bytes. Follows redirects manually so every hop is re-validated against the
 * policy. Throws an Error with a user-facing message on any policy violation,
 * timeout, or network failure.
 *
 * This is the shared core: `safeHttpFetch` (UTIL_HTTP_REQUEST, text bodies)
 * and `fetchMediaAsBuffer` (media downloads, binary bodies with larger caps)
 * both run through it.
 */
export async function safeHttpFetchBuffer(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
  },
  policy?: HttpRequestPolicy
): Promise<SafeHttpBufferResult> {
  const allowPrivateNetwork = policy?.allowPrivateNetwork ?? false;
  const timeoutMs = policy?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const maxResponseBytes =
    policy?.maxResponseBytes ?? DEFAULT_HTTP_MAX_RESPONSE_BYTES;
  const maxRedirects = policy?.maxRedirects ?? DEFAULT_HTTP_MAX_REDIRECTS;

  // One deadline for the whole exchange: every hop and the body read share it.
  // A cancelled run aborts it too.
  const deadline = AbortSignal.timeout(timeoutMs);
  const runSignal = currentAbortSignal();
  const signal = runSignal ? AbortSignal.any([deadline, runSignal]) : deadline;

  let currentUrl = url;
  let method = init.method.toUpperCase();
  let body = init.body;
  let headers = sanitizeOutboundHeaders(init.headers, allowPrivateNetwork);

  const fail = (error: unknown, phase: string): never => {
    if (runSignal?.aborted) throw new RunAbortedError(runSignal.reason);
    if (error instanceof HttpRequestBlockedError) throw error;
    if (deadline.aborted || isTimeoutError(error)) {
      throw new Error(
        `Request timed out after ${Math.round(timeoutMs / 1000)}s${phase}.`
      );
    }
    throw error;
  };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = await assertHttpUrlAllowed(currentUrl, allowPrivateNetwork);

    let response: IncomingMessage;
    try {
      response = await requestOnce({
        url: parsed,
        method,
        headers,
        body,
        signal,
        allowPrivateNetwork,
        isDeniedDestination: policy?.isDeniedDestination,
      });
    } catch (error) {
      return fail(error, '');
    }

    const status = response.statusCode ?? 0;
    const location = headerString(response.headers.location);
    if (status >= 300 && status < 400 && location) {
      response.destroy();
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        throw new Error(`Redirect target is not a valid URL: ${location}`);
      }
      // Match fetch's redirect semantics: 303 always becomes GET; 301/302
      // demote body-carrying methods to GET.
      if (
        status === 303 ||
        ((status === 301 || status === 302) &&
          method !== 'GET' &&
          method !== 'HEAD')
      ) {
        method = method === 'HEAD' ? 'HEAD' : 'GET';
        body = undefined;
        headers = Object.fromEntries(
          Object.entries(headers).filter(
            ([key]) => key.toLowerCase() !== 'content-type'
          )
        );
      }
      // Never leak credentials to a different origin.
      if (next.origin !== parsed.origin) {
        headers = Object.fromEntries(
          Object.entries(headers).filter(
            ([key]) => !AUTH_HEADERS.includes(key.toLowerCase())
          )
        );
      }
      currentUrl = next.toString();
      continue;
    }

    let bodyBuffer: Buffer;
    try {
      if (method === 'HEAD') {
        response.resume();
        bodyBuffer = Buffer.alloc(0);
      } else {
        bodyBuffer = await readBodyCapped(response, maxResponseBytes);
      }
    } catch (error) {
      return fail(error, ' while reading the response');
    }
    return {
      status,
      body: bodyBuffer,
      contentType: headerString(response.headers['content-type']),
      finalUrl: currentUrl,
    };
  }
  throw new Error(`Too many redirects (limit: ${maxRedirects}).`);
}

/**
 * SSRF-guarded, deadline-bounded, size-capped fetch. Follows redirects
 * manually so every hop is re-validated against the policy. Throws an Error
 * with a user-facing message on any policy violation, timeout, or network
 * failure — the caller surfaces `error.message` as the node's response.
 */
export async function safeHttpFetch(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
  },
  policy?: HttpRequestPolicy
): Promise<SafeHttpResult> {
  const result = await safeHttpFetchBuffer(url, init, policy);
  return {
    status: result.status,
    bodyText: result.body.toString('utf-8'),
    finalUrl: result.finalUrl,
  };
}
