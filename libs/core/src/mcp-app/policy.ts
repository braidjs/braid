import { BraidError } from '../errors.js';

/** `_meta.ui.csp` on an MCP App resource (MCP Apps 2026-01-26). */
export interface McpAppResourceCsp {
  /** `connect-src`: fetch, XHR, WebSocket. */
  connectDomains?: readonly string[];
  /** `script-src`, `style-src`, `img-src`, `font-src`, `media-src`. */
  resourceDomains?: readonly string[];
  /** `frame-src`. */
  frameDomains?: readonly string[];
  /** `base-uri`. */
  baseUriDomains?: readonly string[];
}

/** `_meta.ui.permissions` on an MCP App resource. Each key present is a request. */
export interface McpAppResourcePermissions {
  camera?: object;
  microphone?: object;
  geolocation?: object;
  clipboardWrite?: object;
}

const FEATURES: Record<keyof McpAppResourcePermissions, string> = {
  camera: 'camera',
  microphone: 'microphone',
  geolocation: 'geolocation',
  clipboardWrite: 'clipboard-write',
};

/**
 * An origin as a CSP source expression, as the gateway reads one: a scheme, a host (optionally
 * `*.`-prefixed), an optional port, and nothing else. A path changes what matches in ways nobody
 * reviewing a resource expects, and a quote, `;` or `,` would inject a directive.
 */
const ORIGIN_SOURCE = /^(https?|wss?):\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:(\d{1,5}|\*))?$/i;

function sources(list: readonly string[] | undefined, field: string, resource: string): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) {
    throw new BraidError(`the MCP App resource "${resource}" declares csp.${field} that is not a list`, {
      fragmentId: resource,
      stage: 'slot-config',
      fixHint: 'csp domains are a list of origins, e.g. ["https://api.example.com"]',
    });
  }
  for (const entry of list) {
    if (typeof entry !== 'string' || !ORIGIN_SOURCE.test(entry)) {
      throw new BraidError(`the MCP App resource "${resource}" declares csp.${field} entry ${JSON.stringify(entry)}`, {
        fragmentId: resource,
        stage: 'slot-config',
        fixHint: 'each entry is an origin and nothing more — a scheme, a host and an optional port, e.g. "https://*.example.com"',
      });
    }
  }
  return [...new Set(list)];
}

/**
 * The Content-Security-Policy an MCP App runs under, built from its resource's `_meta.ui.csp`.
 *
 * The spec's reference policy, with the secure defaults its text gives: no network connections, no
 * nested frames and no remote resources unless declared. `'self'` matches nothing useful in an
 * opaque origin; it is kept because the reference policy has it, so a resource written against
 * another host's sandbox behaves the same here. Inline script and style are allowed because an MCP
 * App is, by the spec's design, a single HTML document.
 */
export function mcpAppPolicy(csp: McpAppResourceCsp | undefined, resource = 'ui://'): string {
  const connect = sources(csp?.connectDomains, 'connectDomains', resource);
  const remote = sources(csp?.resourceDomains, 'resourceDomains', resource);
  const frames = sources(csp?.frameDomains, 'frameDomains', resource);
  const bases = sources(csp?.baseUriDomains, 'baseUriDomains', resource);
  const join = (...parts: string[]) => parts.join(' ');
  return [
    "default-src 'none'",
    join("script-src 'self' 'unsafe-inline'", ...remote),
    join("style-src 'self' 'unsafe-inline'", ...remote),
    connect.length ? join('connect-src', ...connect) : "connect-src 'none'",
    join("img-src 'self' data:", ...remote),
    join("font-src 'self'", ...remote),
    join("media-src 'self' data:", ...remote),
    frames.length ? join('frame-src', ...frames) : "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    bases.length ? join('base-uri', ...bases) : "base-uri 'self'",
  ].join('; ');
}

/**
 * The Permissions-Policy features to delegate: what the resource requests, narrowed to what the
 * host grants. A feature the host did not grant is not delegated, whatever the resource asks.
 */
export function mcpAppFeatures(
  requested: McpAppResourcePermissions | undefined,
  granted: readonly (keyof McpAppResourcePermissions)[],
): string[] {
  if (requested === null || typeof requested !== 'object') return [];
  return granted.filter((key) => Object.hasOwn(FEATURES, key) && Object.hasOwn(requested, key)).map((key) => FEATURES[key]);
}
