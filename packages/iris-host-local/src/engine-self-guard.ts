/**
 * Keep workflows away from the local engine's own API.
 *
 * On this host the HTTP-calling nodes (UTIL_HTTP_REQUEST, OUTPUT_WEBHOOK, the
 * web scraper, media downloads) may reach private addresses, because calling
 * localhost services on your own machine is legitimate. But the engine API is
 * on localhost too, and a request from the engine's own Node `fetch` carries
 * no `Origin` / `Sec-Fetch-Site`, so the access guard treats it as a trusted
 * local client. A shared `.irisflow` could then read every other workflow
 * (API keys pasted into HTTP headers included) and send it anywhere.
 *
 * The engine's safe fetch calls `isDeniedDestination` with the address the
 * socket really connects to (after DNS, every redirect hop), so neither a
 * hostname that resolves to 127.0.0.1 nor a redirect gets around it. Only
 * the media routes stay reachable — workflows read their own stored outputs
 * through them (`/public/*`, `/api/iris/assets/:id/download`).
 */
import os from 'node:os';
import { isIP } from 'node:net';
import type { HttpDestination, HttpRequestPolicy } from 'iris-engine';

const ASSET_DOWNLOAD_PATH = /^\/api\/iris\/assets\/[^/]+\/download$/;

/** Paths of the engine a workflow may still fetch (GET/HEAD only). */
export function isEngineMediaPath(pathname: string): boolean {
  return pathname.startsWith('/public/') || ASSET_DOWNLOAD_PATH.test(pathname);
}

function normalizeAddress(address: string): string {
  let a = address.toLowerCase();
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone);
  // IPv4-mapped IPv6 (::ffff:127.0.0.1) → the IPv4 address.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1];
  // The URL parser prints the same address in hex: [::ffff:7f00:1].
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return a;
}

/** True when a connection to `address` lands on this machine. */
export function isOwnMachineAddress(address: string): boolean {
  const a = normalizeAddress(address);
  if (isIP(a) === 4) {
    if (a.startsWith('127.') || a === '0.0.0.0') return true;
  } else if (a === '::1' || a === '::' || /^(0+:){7}0*1?$/.test(a)) {
    return true;
  }
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (normalizeAddress(addr.address) === a) return true;
    }
  }
  return false;
}

/**
 * `isDeniedDestination` for this host: refuse anything on this machine at
 * one of the engine's ports, except GET/HEAD of the media routes.
 */
export function engineSelfDenial(
  getEnginePorts: () => readonly number[],
): (destination: HttpDestination) => string | null {
  return ({ url, method, address, port }) => {
    if (!getEnginePorts().includes(port)) return null;
    if (!isOwnMachineAddress(address)) return null;
    if ((method === 'GET' || method === 'HEAD') && isEngineMediaPath(url.pathname)) {
      return null;
    }
    return 'workflows cannot call the local Iris engine API.';
  };
}

/** Port of a base URL such as `http://localhost:4747`. */
export function portOfBaseUrl(baseUrl: string): number | null {
  try {
    const url = new URL(baseUrl);
    if (url.port) return Number(url.port);
    return url.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

/** The outbound-fetch policy of the local host. */
export function localHttpPolicy(opts: {
  allowPrivateNetworkHttp?: boolean;
  getEnginePorts: () => readonly number[];
}): HttpRequestPolicy {
  return {
    allowPrivateNetwork: opts.allowPrivateNetworkHttp ?? true,
    isDeniedDestination: engineSelfDenial(opts.getEnginePorts),
  };
}
