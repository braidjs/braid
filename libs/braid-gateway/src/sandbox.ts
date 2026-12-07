import { BRAID_SANDBOX_PATH } from './protocol.js';
import { MCP_APP_PROXY_HTML } from './sandbox-proxy.js';

/**
 * The origin MCP App views are sandboxed on (`@braidlabs/core/mcp-app`).
 *
 * The spec puts a view's sandbox proxy on an origin other than the host's, and core's untrusted tier
 * refuses a same-origin frame, so a host needs a second origin. One gateway can be both: point a
 * second hostname (`sandbox.example.com`) at it and name it here. On that origin the gateway serves
 * the proxy page at `/__braid/sandbox` and nothing else — no page, no fragment, no namespace — so the
 * sandbox origin never holds anything worth reaching. On every other origin the path is a 404.
 *
 * The page is static: the app's HTML reaches it by message, never by URL, and the gateway stores
 * nothing.
 */
export interface SandboxOptions {
  /** The sandbox origin, e.g. `https://sandbox.example.com`. Must differ from every host origin. */
  origin: string;
  /** The host origins allowed to frame the proxy (`frame-ancestors`). */
  hosts: readonly string[];
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function assertOrigin(value: unknown, what: string): string {
  let url: URL | undefined;
  try {
    url = new URL(String(value));
  } catch {
    url = undefined;
  }
  const secure = url?.protocol === 'https:' || (url?.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (typeof value !== 'string' || !url || url.origin !== value || !secure) {
    throw new Error(
      `braid-gateway: ${what} ${JSON.stringify(value)} is not an origin — use a scheme and host only, ` +
        `e.g. "https://sandbox.example.com" (plain http only on localhost)`,
    );
  }
  return value;
}

export function createSandbox(options: SandboxOptions | undefined, basePath: string, trustForwardedHeaders: boolean) {
  const path = `${basePath}${BRAID_SANDBOX_PATH}`;
  const origin = options === undefined ? null : assertOrigin(options.origin, 'sandbox.origin');
  let headers: Record<string, string> | null = null;

  if (options !== undefined) {
    if (!Array.isArray(options.hosts) || options.hosts.length === 0) {
      throw new Error('braid-gateway: sandbox.hosts lists the host origins that may frame the sandbox, and is empty');
    }
    const hosts = options.hosts.map((host) => assertOrigin(host, 'sandbox.hosts entry'));
    if (hosts.includes(origin!)) {
      throw new Error(
        `braid-gateway: sandbox.origin "${origin}" is also a host — a sandbox on the host's own origin is not one`,
      );
    }
    headers = {
      'content-type': 'text/html; charset=utf-8',
      /**
       * Only `frame-ancestors`. A document framed as `srcdoc` inherits its parent's policy, so
       * anything stricter here would also bind every app the proxy frames, whatever its own resource
       * declares. The app's policy travels with its HTML instead.
       */
      'content-security-policy': `frame-ancestors ${hosts.join(' ')}`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      // The page changes only when the gateway does; the hosts allowed to frame it change with config.
      'cache-control': 'public, max-age=300',
    };
  }

  /** The origin the user reached this gateway on, as the gateway reads it elsewhere. */
  function publicOrigin(request: Request, requestUrl: URL): string {
    if (!trustForwardedHeaders) return requestUrl.origin;
    const proto = request.headers.get('x-forwarded-proto') ?? requestUrl.protocol.slice(0, -1);
    const host = request.headers.get('x-forwarded-host') ?? requestUrl.host;
    return `${proto}://${host}`;
  }

  const notFound = () =>
    new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });

  return {
    /** Whether the request reached the gateway on its sandbox origin. */
    serves(request: Request, requestUrl: URL): boolean {
      return origin !== null && publicOrigin(request, requestUrl) === origin;
    },
    /** A response for the sandbox path, or for anything on the sandbox origin; null otherwise. */
    handle(request: Request, requestUrl: URL): Response | null {
      const onSandbox = this.serves(request, requestUrl);
      if (requestUrl.pathname !== path) return onSandbox ? notFound() : null;
      if (!onSandbox) return notFound();
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
      }
      return new Response(request.method === 'HEAD' ? null : MCP_APP_PROXY_HTML, { status: 200, headers: headers! });
    },
  };
}
