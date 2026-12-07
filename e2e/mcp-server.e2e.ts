import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { createGateway } from '../libs/braid-gateway/src/index.js';
import { toNodeMiddleware } from '../libs/braid-gateway/src/node.js';
import { startMcpProbe, type McpProbe } from '../libs/braid-gateway/testing/mcp-probe.js';
import { bundleModule, launch } from './harness.js';

/**
 * The official MCP client, in Chromium, reaching MCP servers through the gateway that serves the
 * page: `/__braid/frag/tools/mcp` is a server of the 2025-11-25 era (sessions, the standalone GET
 * stream, DELETE), `/__braid/frag/modern/mcp` one of the 2026-07-28 era. Both are registered as
 * `kind: 'mcp'`.
 */

// above what handling any one request takes with Chromium sharing the runner
const TIMEOUT_MS = 600;

let browser: Browser;
let page: Page;
let server: Server;
let sessioned: McpProbe;
let modern: McpProbe;
const cookiesIn: (string | undefined)[] = [];

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>agent</title></head><body>
<script>document.cookie = 'shell-session=secret; path=/';</script>
<script type="module" src="/mcp-client.js"></script></body></html>`;

beforeAll(async () => {
  browser = await launch();
  // `responseMode: 'sse'`, as the gateway docs advise: under the SDK's 'auto' a call that sends no
  // notification is answered as plain JSON, whose headers wait for the result and so for `timeoutMs`
  [sessioned, modern] = await Promise.all([
    startMcpProbe({ era: 'sessioned' }),
    startMcpProbe({ era: 'modern', responseMode: 'sse', slowMs: TIMEOUT_MS * 2 }),
  ]);
  const clientModule = await bundleModule('e2e/mcp-client.runtime.ts');

  const middleware = toNodeMiddleware(
    createGateway({
      mode: 'production',
      registry: [
        { id: 'tools', endpoint: sessioned.url, kind: 'mcp', timeoutMs: TIMEOUT_MS },
        { id: 'modern', endpoint: modern.url, kind: 'mcp', timeoutMs: TIMEOUT_MS },
      ],
    }),
  );
  server = createServer((req, res) => {
    if (req.url?.startsWith('/__braid/frag/')) cookiesIn.push(req.headers.cookie);
    if (req.url === '/mcp-client.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(clientModule);
    middleware(req, res, () => {
      if (req.url === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE);
      else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.waitForFunction(() => 'mcp' in window);
  expect(errors).toEqual([]);
});

afterAll(async () => {
  await browser?.close();
  await sessioned?.close();
  await modern?.close();
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
});

type Mcp = {
  notes: string[];
  connect(path: string, pin?: string): Promise<{ sessionId: string | undefined; modern: boolean }>;
  call(name: string): Promise<string>;
  terminate(): Promise<void>;
};
declare global {
  interface Window {
    mcp: Mcp;
  }
}

describe('MCP servers through the gateway, from the browser', () => {
  it('runs a session: its id on every request, a tool call, the standalone stream past timeoutMs, DELETE', async () => {
    const { sessionId, modern: isModern } = await page.evaluate(() => window.mcp.connect('/__braid/frag/tools/mcp'));
    expect(isModern).toBe(false);
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

    expect(await page.evaluate(() => window.mcp.call('echo'))).toBe('echo');

    await expect.poll(() => sessioned.openStreams()).toBe(1);
    await page.waitForTimeout(TIMEOUT_MS * 2);
    await sessioned.notify('late news');
    await page.waitForFunction(() => window.mcp.notes.includes('late news'));
    expect(sessioned.requests.filter((request) => request.method === 'GET')).toHaveLength(1);

    await page.evaluate(() => window.mcp.terminate());
    expect(sessioned.closedSessions).toEqual([sessionId]);
    expect(sessioned.requests.at(-1)).toMatchObject({ method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
    for (const request of sessioned.requests.slice(1)) expect(request.headers['mcp-session-id']).toBe(sessionId);
    await expect.poll(() => sessioned.openStreams()).toBe(0);
  });

  it('runs a call of the 2026-07-28 era that outlasts timeoutMs', async () => {
    const { sessionId, modern: isModern } = await page.evaluate(() => window.mcp.connect('/__braid/frag/modern/mcp', '2026-07-28'));
    expect(isModern).toBe(true);
    expect(sessionId).toBeUndefined();

    expect(await page.evaluate(() => window.mcp.call('slow'))).toBe('slow');
    expect(modern.requests.find((request) => request.headers['mcp-method'] === 'tools/call')?.headers['mcp-name']).toBe('slow');
  });

  it("keeps the page's cookies from the MCP servers", () => {
    expect(cookiesIn.length).toBeGreaterThan(0);
    for (const cookie of cookiesIn) expect(cookie).toContain('shell-session=secret');
    for (const request of [...sessioned.requests, ...modern.requests]) expect(request.headers.cookie).toBeUndefined();
  });
});
