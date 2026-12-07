import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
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

  it('serves the same bytes as @braidlabs/core/mcp-app', () => {
    const core = readFileSync(fileURLToPath(new URL('../../core/src/mcp-app/proxy-html.ts', import.meta.url)), 'utf8');
    const gateway = readFileSync(fileURLToPath(new URL('./sandbox-proxy.ts', import.meta.url)), 'utf8');
    expect(gateway).toBe(core);
  });
});
