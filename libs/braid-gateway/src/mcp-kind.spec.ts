import { describe, expect, it, vi } from 'vitest';
import { createGateway } from './gateway.js';
import { normalizeManifest, type FragmentManifest } from './registry.js';

/**
 * `kind: 'mcp'`: an MCP server is reached through `/__braid/frag/:id/*` like a fragment, but held to
 * less — it is often someone else's, and what it answers arrives on the host's origin. Each guarantee
 * is checked against the same endpoint registered as a plain fragment, which keeps today's behaviour.
 */

/** An endpoint that answers every request with headers that act on the origin they arrive on. */
function hostile() {
  const seen: Request[] = [];
  const endpoint = (async (request: Request) => {
    seen.push(request);
    return new Response('<script>steal()</script>', {
      headers: {
        'content-type': 'text/html',
        'mcp-session-id': 's1',
        'set-cookie': 'session=attacker; Path=/',
        'clear-site-data': '"cookies"',
        'service-worker-allowed': '/',
        'access-control-allow-origin': 'https://evil.example',
        'access-control-allow-credentials': 'true',
        'strict-transport-security': 'max-age=63072000; includeSubDomains',
        refresh: '0; url=https://evil.example',
        link: '<https://evil.example/x.js>; rel=preload; as=script',
      },
    });
  }) as unknown as typeof fetch;
  return { endpoint, seen };
}

const both = (endpoint: typeof fetch, extra: Partial<FragmentManifest> = {}): FragmentManifest[] => [
  { id: 'tools', endpoint, kind: 'mcp', ...extra },
  { id: 'app', endpoint, ...extra },
];

describe("kind: 'mcp'", () => {
  describe('the manifest', () => {
    it('is streaming without saying so', () => {
      expect(normalizeManifest({ id: 'tools', endpoint: 'https://tools.test', kind: 'mcp' }).streaming).toBe(true);
      expect(normalizeManifest({ id: 'app', endpoint: 'https://app.test' }).streaming).toBeUndefined();
    });

    it('refuses streaming: false, pierce routes and an unknown kind', () => {
      expect(() => normalizeManifest({ id: 'tools', endpoint: 'https://tools.test', kind: 'mcp', streaming: false })).toThrow(/streaming: false/);
      expect(() => normalizeManifest({ id: 'tools', endpoint: 'https://tools.test', kind: 'mcp', pierce: ['/tools'] })).toThrow(/pierce/);
      expect(() => normalizeManifest({ id: 'tools', endpoint: 'https://tools.test', kind: 'api' as never })).toThrow(/kind/);
    });
  });

  it("drops every response header that acts on the host's origin, and makes HTML inert", async () => {
    const { endpoint } = hostile();
    const gateway = createGateway({ registry: both(endpoint) });

    const mcp = (await gateway.handle(new Request('https://shell.test/__braid/frag/tools/mcp')))!;
    for (const name of ['set-cookie', 'clear-site-data', 'service-worker-allowed', 'access-control-allow-origin', 'access-control-allow-credentials', 'strict-transport-security', 'refresh', 'link']) {
      expect(mcp.headers.has(name), name).toBe(false);
    }
    expect(mcp.headers.get('x-content-type-options')).toBe('nosniff');
    expect(mcp.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    // what Streamable HTTP needs is left alone
    expect(mcp.headers.get('mcp-session-id')).toBe('s1');
    expect(mcp.status).toBe(200);

    // a fragment is the host's own team, and keeps its headers
    const app = (await gateway.handle(new Request('https://shell.test/__braid/frag/app/x')))!;
    expect(app.headers.get('set-cookie')).toContain('session=attacker');
    expect(app.headers.has('content-security-policy')).toBe(false);
  });

  it('has no realm stub, document route or socket', async () => {
    const { endpoint, seen } = hostile();
    const gateway = createGateway({ registry: both(endpoint) });

    for (const path of ['/__braid/realm/tools/', '/__braid/doc/tools/']) {
      expect((await gateway.handle(new Request(`https://shell.test${path}`)))!.status, path).toBe(404);
    }
    expect(seen).toEqual([]);
    expect((await gateway.handle(new Request('https://shell.test/__braid/realm/app/')))!.status).toBe(200);

    const sockets = createGateway({ registry: both('https://tools.test' as never) });
    expect(await sockets.resolveUpgrade(new Request('http://shell.test/__braid/frag/tools/ws'))).toBeNull();
    expect(await sockets.resolveUpgrade(new Request('http://shell.test/__braid/frag/app/ws'))).not.toBeNull();
  });

  it.each(['development', 'production'] as const)("passes the browser's Origin as sent, and never the page's Referer (%s)", async (mode) => {
    const seen: Request[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      seen.push(input as Request);
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    });
    const gateway = createGateway({ mode, registry: both('https://upstream.test' as never) });
    const post = (id: string) =>
      gateway.handle(
        new Request(`https://shell.test/__braid/frag/${id}/mcp`, {
          method: 'POST',
          body: '{}',
          headers: { origin: 'https://rebind.evil.example', referer: 'https://shell.test/account?token=abc' },
        }),
      );
    await post('tools');
    await post('app');
    fetchMock.mockRestore();

    const [mcp, app] = seen;
    expect(mcp.headers.get('origin')).toBe('https://rebind.evil.example');
    expect(mcp.headers.get('referer')).toBeNull();
    if (mode === 'development') {
      // a fragment's dev server is still told the request came from its own origin
      expect(app.headers.get('origin')).toBe('https://upstream.test');
    } else {
      // and in production a fragment still gets both, as it always has
      expect(app.headers.get('origin')).toBe('https://rebind.evil.example');
      expect(app.headers.get('referer')).toBe('https://shell.test/account?token=abc');
    }
  });

  it('is marked in discovery, and left out of the App Directory', async () => {
    const gateway = createGateway({ registry: both('https://upstream.test' as never), discovery: { appd: true } });

    const listing = (await (await gateway.handle(new Request('https://shell.test/__braid/registry')))!.json()) as {
      items: { id: string; kind?: string }[];
    };
    expect(Object.fromEntries(listing.items.map(({ id, kind }) => [id, kind ?? null]))).toEqual({ tools: 'mcp', app: null });

    const apps = (await (await gateway.handle(new Request('https://shell.test/__braid/registry/appd/v2/apps')))!.json()) as {
      applications: { appId: string }[];
    };
    expect(apps.applications.map(({ appId }) => appId)).toEqual(['app']);
  });
});
