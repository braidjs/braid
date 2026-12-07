import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { toNodeMiddleware, toNodeUpgradeHandler } from './node.js';
import { fileURLToPath } from 'node:url';
import { createGateway } from './gateway.js';
import { MCP_APP_PROXY_HTML } from './sandbox-proxy.js';

const SANDBOX = 'https://sandbox.example.com';
const HOST = 'https://app.example.com';

function gatewayWith(options: Partial<Parameters<typeof createGateway>[0]> = {}) {
  const endpoint = vi.fn(async () => new Response('fragment')) as unknown as typeof fetch;
  const gateway = createGateway({
    registry: [{ id: 'billing', endpoint }],
    sandbox: { origin: SANDBOX, hosts: [HOST, 'http://localhost:4200'] },
    ...options,
  });
  return { gateway, endpoint };
}

describe('the sandbox origin', () => {
  it('serves the proxy page there, framable only by the hosts, with no cookie', async () => {
    const { gateway } = gatewayWith();
    const response = await gateway.handle(new Request(`${SANDBOX}/__braid/sandbox`));

    expect(response!.status).toBe(200);
    expect(await response!.text()).toBe(MCP_APP_PROXY_HTML);
    expect(response!.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response!.headers.get('content-security-policy')).toBe(`frame-ancestors ${HOST} http://localhost:4200`);
    expect(response!.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response!.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response!.headers.get('set-cookie')).toBeNull();
  });

  it('answers HEAD without a body and refuses other methods', async () => {
    const { gateway } = gatewayWith();
    const head = await gateway.handle(new Request(`${SANDBOX}/__braid/sandbox`, { method: 'HEAD' }));
    expect(head!.status).toBe(200);
    expect(await head!.text()).toBe('');
    const post = await gateway.handle(new Request(`${SANDBOX}/__braid/sandbox`, { method: 'POST', body: 'x' }));
    expect(post!.status).toBe(405);
  });

  it('is a 404 on the host origin, and never reaches the app', async () => {
    const { gateway } = gatewayWith();
    const next = vi.fn(async () => new Response('app'));
    const response = await gateway.handle(new Request(`${HOST}/__braid/sandbox`), next);
    expect(response!.status).toBe(404);
    expect(next).not.toHaveBeenCalled();
  });

  it('is a 404 when no sandbox is configured', async () => {
    const gateway = createGateway({ registry: [] });
    const next = vi.fn(async () => new Response('app'));
    const response = await gateway.handle(new Request(`${HOST}/__braid/sandbox`), next);
    expect(response!.status).toBe(404);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['/', '/billing/invoices', '/__braid/frag/billing/app.js', '/__braid/realm/billing', '/__braid/doc/billing'])(
    'serves nothing else on the sandbox origin: %s',
    async (path) => {
      const { gateway, endpoint } = gatewayWith();
      const next = vi.fn(async () => new Response('app'));
      const response = await gateway.handle(new Request(`${SANDBOX}${path}`), next);
      expect(response!.status).toBe(404);
      expect(next).not.toHaveBeenCalled();
      expect(endpoint).not.toHaveBeenCalled();
    },
  );

  it('opens no socket on the sandbox origin', async () => {
    // a URL endpoint: only those carry sockets
    const gateway = createGateway({
      registry: [{ id: 'billing', endpoint: 'https://billing.internal/' }],
      sandbox: { origin: SANDBOX, hosts: [HOST] },
    });
    expect(await gateway.resolveUpgrade(new Request(`${SANDBOX}/__braid/frag/billing/socket`))).toBeNull();
    expect(await gateway.resolveUpgrade(new Request(`${HOST}/__braid/frag/billing/socket`))).not.toBeNull();
  });

  it('leaves the host origin as it was', async () => {
    const { gateway, endpoint } = gatewayWith();
    const response = await gateway.handle(new Request(`${HOST}/__braid/frag/billing/app.js`));
    expect(await response!.text()).toBe('fragment');
    expect(endpoint).toHaveBeenCalledTimes(1);
  });

  it('reads the forwarded host only when told to trust it', async () => {
    const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'sandbox.example.com' };
    const trusting = gatewayWith({ trustForwardedHeaders: true }).gateway;
    const inside = await trusting.handle(new Request('http://10.0.0.5/__braid/sandbox', { headers: forwarded }));
    expect(inside!.status).toBe(200);

    const { gateway } = gatewayWith();
    const spoofed = await gateway.handle(new Request(`${HOST}/__braid/sandbox`, { headers: forwarded }));
    expect(spoofed!.status).toBe(404);
  });

  it('moves under basePath', async () => {
    const { gateway } = gatewayWith({ basePath: '/manage' });
    expect((await gateway.handle(new Request(`${SANDBOX}/manage/__braid/sandbox`)))!.status).toBe(200);
    expect((await gateway.handle(new Request(`${SANDBOX}/__braid/sandbox`)))!.status).toBe(404);
  });

  it.each([
    [{ origin: 'https://sandbox.example.com/path', hosts: [HOST] }, /not an origin/],
    [{ origin: 'http://sandbox.example.com', hosts: [HOST] }, /not an origin/],
    [{ origin: SANDBOX, hosts: [] }, /empty/],
    [{ origin: SANDBOX, hosts: ['app.example.com'] }, /not an origin/],
    [{ origin: SANDBOX, hosts: [SANDBOX] }, /also a host/],
  ])('refuses a sandbox configured as %j', (sandbox, message) => {
    expect(() => createGateway({ registry: [], sandbox })).toThrow(message);
  });

  it.each([
    ['TLS ended at a proxy, so the gateway sees http:', 'http://sandbox.example.com/', {}],
    ['a forwarded host with its default port', 'http://10.0.0.5/', { 'x-forwarded-host': 'sandbox.example.com:443' }],
    ['a forwarded host list', 'http://10.0.0.5/', { 'x-forwarded-host': 'sandbox.example.com, edge.internal' }],
    ['a request target naming another host', 'http://elsewhere.example/billing', { host: 'sandbox.example.com' }],
    ['a hostname written with a trailing dot', 'https://sandbox.example.com./', {}],
  ])('treats %s as the sandbox: nothing but its page', async (_label, url, headers) => {
    const { gateway, endpoint } = gatewayWith({ trustForwardedHeaders: true });
    const next = vi.fn(async () => new Response('app'));
    const response = await gateway.handle(new Request(url, { headers }), next);
    expect(response!.status).toBe(404);
    expect(next).not.toHaveBeenCalled();
    expect(endpoint).not.toHaveBeenCalled();
  });

  it('matches the port too when the sandbox origin names one, so a host on another port is a host', async () => {
    const gateway = createGateway({
      registry: [],
      sandbox: { origin: 'http://localhost:4300', hosts: ['http://localhost:4200'] },
    });
    const next = vi.fn(async () => new Response('app'));
    expect(await (await gateway.handle(new Request('http://localhost:4200/'), next))?.text() ?? 'passed').toBe('passed');
    expect((await gateway.handle(new Request('http://localhost:4300/__braid/sandbox')))!.status).toBe(200);
    expect((await gateway.handle(new Request('http://localhost:4300/'), next))!.status).toBe(404);
    expect(() =>
      createGateway({ registry: [], sandbox: { origin: SANDBOX, hosts: ['https://sandbox.example.com:8443'] } }),
    ).toThrow(/also a host/);
  });

  describe('through the Node binding', () => {
    const servers: Server[] = [];
    afterEach(async () => {
      const open = servers.splice(0);
      open.forEach((server) => server.closeAllConnections());
      await Promise.all(open.map((server) => new Promise((resolve) => server.close(resolve))));
    });

    async function sandboxServer() {
      const appHits: string[] = [];
      const server = createServer();
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const gateway = createGateway({
        registry: [{ id: 'billing', endpoint: 'http://127.0.0.1:9/' }],
        sandbox: { origin: `http://localhost:${port}`, hosts: [`http://127.0.0.1:${port}`] },
      });
      const middleware = toNodeMiddleware(gateway);
      server.on('request', (req, res) =>
        middleware(req, res, () => {
          appHits.push(req.url ?? '');
          res.writeHead(200).end('app');
        }),
      );
      const appUpgrades: string[] = [];
      server.on('upgrade', toNodeUpgradeHandler(gateway, (req, socket) => {
        appUpgrades.push(req.url ?? '');
        socket.destroy();
      }));
      const raw = (lines: string[]) =>
        new Promise<string>((resolve) => {
          const socket = connect(port, '127.0.0.1');
          let answer = '';
          socket.on('data', (chunk) => (answer += chunk));
          socket.on('close', () => resolve(answer));
          socket.write(lines.join('\r\n') + '\r\n\r\n');
        });
      return { port, appHits, appUpgrades, raw };
    }

    it('serves nothing else for a request target of //elsewhere or an absolute URL', async () => {
      const { port, appHits, raw } = await sandboxServer();
      for (const target of ['//elsewhere/anything', 'http://127.0.0.1/whatever']) {
        const answer = await raw([`GET ${target} HTTP/1.1`, `Host: localhost:${port}`, 'Connection: close']);
        expect(answer).toMatch(/^HTTP\/1\.1 404/);
      }
      expect(appHits).toEqual([]);
    });

    it('refuses a socket on the sandbox origin, without handing it to the app', async () => {
      const { port, appUpgrades, raw } = await sandboxServer();
      const upgrade = (host: string) =>
        raw([
          'GET /__braid/frag/billing/socket HTTP/1.1',
          `Host: ${host}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        ]);
      expect(await upgrade(`localhost:${port}`)).toBe('');
      expect(appUpgrades).toEqual([]);
      // on the host, the same path is the gateway's own: no app handler involved either
      await upgrade(`127.0.0.1:${port}`);
      expect(appUpgrades).toEqual([]);
      // and a socket the gateway does not own still reaches the app on the host origin
      await raw(['GET /app-socket HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket']);
      expect(appUpgrades).toEqual(['/app-socket']);
    });
  });

  it('serves the same bytes as @braidlabs/core/mcp-app', () => {
    const core = readFileSync(fileURLToPath(new URL('../../core/src/mcp-app/proxy-html.ts', import.meta.url)), 'utf8');
    const gateway = readFileSync(fileURLToPath(new URL('./sandbox-proxy.ts', import.meta.url)), 'utf8');
    expect(gateway).toBe(core);
  });
});
