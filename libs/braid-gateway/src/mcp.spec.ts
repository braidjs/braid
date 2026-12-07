import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { LEGACY_REFUSAL, startMcpProbe, type McpProbe, type McpProbeOptions } from '../testing/mcp-probe.js';
import { createGateway, type GatewayOptions } from './gateway.js';
import { toNodeMiddleware } from './node.js';
import type { FragmentManifest } from './registry.js';

/**
 * MCP servers through the gateway, over real HTTP on both sides: the official MCP client talks to a
 * gateway served by the Node binding, which forwards `/__braid/frag/tools/*` to an MCP server built
 * with the official SDK, registered as `kind: 'mcp'`.
 */

// Every request must beat it, initialize and discover included, so it is well above what handling
// one takes on a loaded CI runner; the waits that prove a stream outlives it are multiples of it.
const TIMEOUT_MS = 600;
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const until = async (condition: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

async function setup(
  probeOptions: McpProbeOptions,
  manifest: Partial<FragmentManifest> = {},
  gatewayOptions: Partial<GatewayOptions> = {},
): Promise<{ probe: McpProbe; mcpUrl: URL }> {
  const probe = await startMcpProbe(probeOptions);
  cleanup.push(() => probe.close());
  const gateway = createGateway({
    registry: [{ id: 'tools', endpoint: probe.url, kind: 'mcp', timeoutMs: TIMEOUT_MS, ...manifest }],
    ...gatewayOptions,
  });
  const middleware = toNodeMiddleware(gateway);
  const server: Server = createServer((req, res) => middleware(req, res, (error) => res.writeHead(error ? 500 : 404).end()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { probe, mcpUrl: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/__braid/frag/tools/mcp`) };
}

function connect(
  mcpUrl: URL,
  options: { negotiation?: 'legacy' | 'auto' | { pin: string }; headers?: Record<string, string> } = {},
) {
  const client = new Client(
    { name: 'test', version: '1.0.0' },
    options.negotiation ? ({ versionNegotiation: { mode: options.negotiation } } as never) : undefined,
  );
  // what the gateway answered, as the client saw it: every status, and the body of every refusal
  const statuses: number[] = [];
  const refusals: string[] = [];
  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    ...(options.headers ? { requestInit: { headers: options.headers } } : {}),
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      statuses.push(response.status);
      if (response.status >= 400) refusals.push(await response.clone().text());
      return response;
    },
  });
  cleanup.push(() => client.close().catch(() => undefined));
  return { client, transport, statuses, refusals };
}

const text = (result: unknown) => (result as { content: { text: string }[] }).content[0].text;

describe('MCP through the gateway', () => {
  describe('the sessioned era (2025-11-25)', () => {
    it('carries the session, the standalone stream past timeoutMs, and DELETE', async () => {
      const { probe, mcpUrl } = await setup({ era: 'sessioned' });
      const { client, transport } = connect(mcpUrl);
      const notes: string[] = [];
      client.setNotificationHandler('notifications/message', (note) => void notes.push(String(note.params.data)));

      await client.connect(transport);
      const sessionId = transport.sessionId;
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['echo', 'slow']);
      expect(text(await client.callTool({ name: 'echo', arguments: {} }))).toBe('echo');

      // every request after initialize carries the session the server issued
      const [initialize, ...rest] = probe.requests;
      expect(initialize.headers['mcp-session-id']).toBeUndefined();
      expect(rest.length).toBeGreaterThan(2);
      for (const request of rest) expect(request.headers['mcp-session-id']).toBe(sessionId);

      // the standalone GET stream is open, and still delivers after the manifest's timeout
      await until(() => probe.openStreams() === 1);
      await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MS * 2));
      await probe.notify('late news');
      await until(() => notes.includes('late news'));
      // on the stream it opened, not a reconnect after the gateway cut it
      expect(probe.requests.filter((request) => request.method === 'GET')).toHaveLength(1);

      await transport.terminateSession();
      expect(probe.requests.at(-1)).toMatchObject({ method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
      expect(probe.closedSessions).toEqual([sessionId]);
    });

    it('ends the upstream stream when the client goes away', async () => {
      const { probe, mcpUrl } = await setup({ era: 'sessioned' });
      const { client, transport } = connect(mcpUrl);
      await client.connect(transport);
      await until(() => probe.openStreams() === 1);

      await client.close();
      await until(() => probe.openStreams() === 0);
    });
  });

  describe('the modern era (2026-07-28)', () => {
    it('carries discover, list and call with their headers, and streams a slow call past timeoutMs', async () => {
      const { probe, mcpUrl } = await setup({ era: 'modern', slowMs: TIMEOUT_MS * 2 });
      const { client, transport } = connect(mcpUrl, { negotiation: { pin: '2026-07-28' } });

      await client.connect(transport);
      expect(client.getDiscoverResult()).toBeDefined();
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['echo', 'slow']);

      const progress: number[] = [];
      const result = await client.callTool({ name: 'slow', arguments: {} }, { onprogress: ({ progress: step }) => void progress.push(step) });
      expect(text(result)).toBe('slow');
      expect(progress).toEqual([1]);

      const calls = probe.requests.filter((request) => request.headers['mcp-method'] === 'tools/call');
      expect(calls).toHaveLength(1);
      expect(calls[0].headers).toMatchObject({ 'mcp-name': 'slow', 'mcp-protocol-version': '2026-07-28' });
      expect(probe.requests.map((request) => request.headers['mcp-method'])).toContain('server/discover');
      expect(probe.requests.every((request) => request.method === 'POST' && !request.headers['mcp-session-id'])).toBe(true);
    });

    it('negotiates the right era through the gateway, from the answers it reads', async () => {
      const modern = await setup({ era: 'modern' });
      const toModern = connect(modern.mcpUrl, { negotiation: 'auto' });
      await toModern.client.connect(toModern.transport);
      expect(toModern.client.getDiscoverResult()).toBeDefined();
      expect(text(await toModern.client.callTool({ name: 'echo', arguments: {} }))).toBe('echo');

      const sessioned = await setup({ era: 'sessioned' });
      const toSessioned = connect(sessioned.mcpUrl, { negotiation: 'auto' });
      await toSessioned.client.connect(toSessioned.transport);
      expect(toSessioned.client.getDiscoverResult()).toBeUndefined();
      expect(toSessioned.transport.sessionId).toBeDefined();
      // the refusal the client fell back on reached it exactly as the server sent it
      expect(toSessioned.refusals).toEqual([LEGACY_REFUSAL]);
      expect(text(await toSessioned.client.callTool({ name: 'echo', arguments: {} }))).toBe('echo');
    });
  });

  describe('timeoutMs', () => {
    it('bounds a call answered as plain JSON, whose headers come only with its result', async () => {
      const { mcpUrl } = await setup({ era: 'modern', responseMode: 'json', slowMs: TIMEOUT_MS * 3 });
      const { client, transport, statuses } = connect(mcpUrl, { negotiation: { pin: '2026-07-28' } });
      await client.connect(transport);

      await expect(client.callTool({ name: 'slow', arguments: {} })).rejects.toThrow();
      expect(statuses.at(-1)).toBe(504);
    });

    it('does not bound the same call answered as a stream', async () => {
      const { mcpUrl } = await setup({ era: 'modern', responseMode: 'sse', slowMs: TIMEOUT_MS * 3 });
      const { client, transport } = connect(mcpUrl, { negotiation: { pin: '2026-07-28' } });
      await client.connect(transport);

      expect(text(await client.callTool({ name: 'slow', arguments: {} }))).toBe('slow');
    });
  });

  describe('access and credentials', () => {
    it.each([
      ['may not load it', { fetch: { roles: ['agent-user'] } }, 403],
      ['may not even see it', { list: { roles: ['agent-user'] }, fetch: { roles: ['agent-user'] } }, 404],
    ])('refuses a caller who %s, before anything reaches the server', async (_, access, status) => {
      const { probe, mcpUrl } = await setup({ era: 'sessioned' }, { access }, { principal: () => undefined });
      const { client, transport, statuses } = connect(mcpUrl);

      await expect(client.connect(transport)).rejects.toThrow();
      expect(statuses).toEqual([status]);
      expect(probe.requests).toEqual([]);
    });

    it('lets in a caller the access rule admits', async () => {
      const { probe, mcpUrl } = await setup(
        { era: 'sessioned' },
        { access: { fetch: { roles: ['agent-user'] } } },
        { principal: (request) => (request.headers.get('x-test-user') ? { subject: 'u1', roles: ['agent-user'] } : undefined) },
      );
      const { client, transport } = connect(mcpUrl, { headers: { 'x-test-user': 'u1' } });

      await client.connect(transport);
      expect(text(await client.callTool({ name: 'echo', arguments: {} }))).toBe('echo');
      expect(probe.requests.length).toBeGreaterThan(0);
    });

    it("never forwards the shell's cookies or the browser's authorization; a host-minted bearer reaches every request", async () => {
      const { probe, mcpUrl } = await setup({ era: 'sessioned' }, {}, { additionalHeaders: { 'x-mcp-token': 'host-minted' } });
      const { client, transport } = connect(mcpUrl, { headers: { cookie: 'shell-session=secret', authorization: 'Bearer for-the-shell' } });

      await client.connect(transport);
      await client.callTool({ name: 'echo', arguments: {} });
      await until(() => probe.openStreams() === 1);
      await transport.terminateSession();

      expect(new Set(probe.requests.map((request) => request.method))).toEqual(new Set(['POST', 'GET', 'DELETE']));
      for (const request of probe.requests) {
        expect(request.headers.cookie).toBeUndefined();
        expect(request.headers.authorization).toBeUndefined();
        expect(request.headers['x-mcp-token']).toBe('host-minted');
      }
    });

    it('lets a host supply the authorization the MCP server expects, on every request', async () => {
      const { probe, mcpUrl } = await setup({ era: 'sessioned' }, {}, { additionalHeaders: { authorization: 'Bearer host-minted' } });
      const { client, transport } = connect(mcpUrl, { headers: { authorization: 'Bearer for-the-shell' } });

      await client.connect(transport);
      await client.callTool({ name: 'echo', arguments: {} });
      await until(() => probe.openStreams() === 1);
      await transport.terminateSession();

      expect(new Set(probe.requests.map((request) => request.method))).toEqual(new Set(['POST', 'GET', 'DELETE']));
      for (const request of probe.requests) expect(request.headers.authorization).toBe('Bearer host-minted');
    });
  });
});
