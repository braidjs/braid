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

/** A `Host` value as `hostname` and the port as written (`''` for none), or null when it is not one. */
function parseHost(value: string): { hostname: string; port: string } | null {
  try {
    const url = new URL(`http://${value}`);
    // a host and an optional port, nothing more
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    const port = /:(\d+)$/.exec(value)?.[1];
    return { hostname: url.hostname.replace(/\.$/, ''), port: port === undefined ? '' : String(Number(port)) };
  } catch {
    return null;
  }
}

export function createSandbox(options: SandboxOptions | undefined, basePath: string, trustForwardedHeaders: boolean) {
  const path = `${basePath}${BRAID_SANDBOX_PATH}`;
  const origin = options === undefined ? null : assertOrigin(options.origin, 'sandbox.origin');
  /**
   * What is matched: the hostname, and the port only when the origin names one. Not the scheme, and
   * not a default port: behind a proxy that ends TLS the gateway sees `http:`, and a forwarded host
   * may carry `:443`. Every request to the sandbox's hostname is the sandbox's — on doubt, it gets
   * the proxy page or a 404, never the host's content.
   */
  const sandbox = origin === null ? null : new URL(origin);
  const isSandboxHost = (host: { hostname: string; port: string } | null) =>
    sandbox !== null && host !== null && host.hostname === sandbox.hostname && (sandbox.port === '' || host.port === sandbox.port);
  let headers: Record<string, string> | null = null;

  if (options !== undefined) {
    if (!Array.isArray(options.hosts) || options.hosts.length === 0) {
      throw new Error('braid-gateway: sandbox.hosts lists the host origins that may frame the sandbox, and is empty');
    }
    const hosts = options.hosts.map((host) => assertOrigin(host, 'sandbox.hosts entry'));
    for (const host of hosts) {
      const { hostname, port } = new URL(host);
      if (isSandboxHost({ hostname, port })) {
        throw new Error(
          `braid-gateway: sandbox.origin "${origin}" is also a host ("${host}") — a sandbox on the host's own origin is not ` +
            `one. Give the sandbox a hostname of its own${sandbox!.port === '' ? '' : ', or a port no host uses'}.`,
        );
      }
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

  /**
   * The host the user reached this gateway on: the `Host` header, not the request's URL — a request
   * target of `//elsewhere/…` or an absolute URL makes the URL name another host while the
   * connection was made to this one. The forwarded host when trusted, its first entry when listed.
   */
  function reachedHost(request: Request, requestUrl: URL) {
    const forwarded = trustForwardedHeaders ? request.headers.get('x-forwarded-host') : null;
    const value = (forwarded ?? request.headers.get('host') ?? requestUrl.host).split(',')[0]!.trim();
    return parseHost(value);
  }

  const notFound = () =>
    new Response('Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });

  function serves(request: Request, requestUrl: URL): boolean {
    return isSandboxHost(reachedHost(request, requestUrl));
  }

  return {
    /** Whether the request reached the gateway on its sandbox origin. */
    serves,
    /** A response for the sandbox path, or for anything on the sandbox origin; null otherwise. */
    handle(request: Request, requestUrl: URL): Response | null {
      const onSandbox = serves(request, requestUrl);
      if (requestUrl.pathname !== path) return onSandbox ? notFound() : null;
      if (!onSandbox) return notFound();
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
      }
      return new Response(request.method === 'HEAD' ? null : MCP_APP_PROXY_HTML, { status: 200, headers: headers! });
    },
  };
}
