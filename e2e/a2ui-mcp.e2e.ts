import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { ProtocolError, Server, createMcpHandler } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { bundleModule, launch } from './harness.js';
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_RESERVED_TOOLS,
  a2uiBasicCatalog,
  a2uiMessageFromToolCall,
  a2uiToolResult,
  mcpRendererCapabilities,
  projectA2uiToolResult,
} from '../libs/sdui/src/a2ui.js';

/**
 * A2UI over MCP, end to end: `<a2ui-surface>` in Chromium, the official MCP SDK client in the page,
 * and an official SDK server whose tools answer with A2UI built by `@braidlabs/sdui/a2ui`. Both
 * protocol eras: 2026-07-28 (stateless, capabilities in every request's `_meta`) and 2025-11-25.
 *
 * What only this shows: that the shapes the pure functions write survive the real SDKs both ways
 * — `_meta` merged with the client's own, tool results through its validation — and that a click
 * in a real page reaches the server as `a2ui_action` and comes back as a change on screen.
 */

let browser: Browser;
let http: HttpServer;
let origin = '';
let runtime = '';
const posted: string[] = [];

/** What the server was sent: each reserved-tool call as decoded, or the error it answered. */
const received: { name: string; decoded: ReturnType<typeof a2uiMessageFromToolCall>; protocolVersion: unknown }[] = [];
/** The host's own show_trip calls: the client capabilities the SDK sent, and what the server resolved. */
const hostCalls: { clientCapabilities: unknown; resolved: ReturnType<typeof mcpRendererCapabilities> }[] = [];

const TRIP = [
  {
    version: '1.0',
    createSurface: {
      surfaceId: 'trip',
      catalogId: A2UI_BASIC_CATALOG_ID,
      sendDataModel: true,
      dataModel: { status: 'Open', seat: '4A' },
    },
  },
  {
    version: '1.0',
    updateComponents: {
      surfaceId: 'trip',
      components: [
        { id: 'root', component: 'Column', children: ['status', 'book', 'quote'] },
        { id: 'status', component: 'Text', text: { '@path': '/status' } },
        {
          id: 'book',
          component: 'Button',
          child: 'book-label',
          action: { event: { name: 'book', context: { seat: { '@path': '/seat' } } } },
        },
        { id: 'book-label', component: 'Text', text: 'Book' },
        {
          id: 'quote',
          component: 'Button',
          child: 'quote-label',
          // a function the renderer does not have: the agent runs it
          action: { functionCall: { '@call': 'quoteSeat', args: { seat: { '@path': '/seat' } } } },
        },
        { id: 'quote-label', component: 'Text', text: 'Quote' },
      ],
    },
  },
];

const status = (value: string) => ({
  version: '1.0',
  updateDataModel: { surfaceId: 'trip', path: '/status', value },
});

function mcpServer(): Server {
  const server = new Server({ name: 'a2ui-trips', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [
      { name: 'show_trip', description: 'Shows the trip', inputSchema: { type: 'object' } },
      ...A2UI_RESERVED_TOOLS.map((tool) => structuredClone(tool) as never),
    ],
  }));
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const params = request.params;
    // the SDK moves the reserved io.modelcontextprotocol/* keys out of params._meta
    const context = { envelope: ctx.mcpReq.envelope };
    if (params.name === 'show_trip') {
      hostCalls.push({
        clientCapabilities: (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.['io.modelcontextprotocol/clientCapabilities'],
        resolved: mcpRendererCapabilities(params, context),
      });
      return projectA2uiToolResult({
        params,
        request: context,
        catalog: a2uiBasicCatalog,
        manifests: [],
        messages: TRIP,
        text: 'Your trip: seat 4A, open.',
        // quoteSeat is this server's to run, through a2ui_call_function
        projection: { agentFunctions: ['quoteSeat'] },
      }).result as never;
    }
    const decoded = a2uiMessageFromToolCall(params, context);
    received.push({
      name: params.name,
      decoded,
      protocolVersion: ctx.http?.req?.headers.get('mcp-protocol-version'),
    });
    if (decoded === null) throw new ProtocolError(-32602, `no tool "${params.name}"`);
    if (!decoded.ok) throw new ProtocolError(decoded.error.code, decoded.error.message, decoded.error.data);
    const message = decoded.message;
    if ('action' in message) {
      const seat = String(message.action.context['seat']);
      return a2uiToolResult({ text: `Booked ${seat}.`, messages: [status(`Booked ${seat}`)] }) as never;
    }
    if ('callAgentFunction' in message) {
      const { functionCallId, callFunction } = message.callAgentFunction;
      return a2uiToolResult({
        text: 'Quoted.',
        carry: 'meta',
        messages: [
          { version: '1.0', agentFunctionResponse: { functionCallId, value: 99 } },
          status(`Quoted ${String(callFunction.args?.['seat'])}: 99`),
        ],
      }) as never;
    }
    return a2uiToolResult({ text: 'noted' }) as never;
  });
  return server;
}

beforeAll(async () => {
  browser = await launch();
  runtime = await bundleModule('e2e/a2ui-mcp.runtime.ts');
  // one handler for both eras: 2026-07-28 statelessly, and 2025-11-25 requests answered statelessly too
  const handler = createMcpHandler(() => mcpServer(), { legacy: 'stateless' });
  http = createServer((req, res) => void handle(req, res));
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end(
      `<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">${runtime.replaceAll('</script', '<\\/script')}</script></body></html>`,
    );
    if (req.url !== '/mcp') {
      posted.push(`${req.method} ${req.url}`);
      return void res.writeHead(404).end();
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
    const hasBody = req.method === 'POST';
    const response = await handler.fetch(
      new Request(`${origin}/mcp`, {
        method: req.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: 'half' } : {}),
      } as RequestInit),
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  }
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => http?.close(resolve));
});

async function open(era: 'modern' | 'legacy'): Promise<{ page: Page; text: string; modern: boolean }> {
  received.length = 0;
  hostCalls.length = 0;
  posted.length = 0;
  const page = await browser.newPage();
  await page.goto(origin);
  await page.waitForFunction(() => 'a2uiMcp' in window);
  const { text, modern } = await page.evaluate((e) => window.a2uiMcp.start(e), era);
  return { page, text, modern };
}

const statusText = (page: Page) => page.locator('[data-a2ui-id="status"]').textContent();

describe.each(['modern', 'legacy'] as const)('A2UI over MCP (%s)', (era) => {
  it('draws a tool result, and a click comes back from a2ui_action as a change on screen', async () => {
    const { page, text, modern } = await open(era);
    expect(modern).toBe(era === 'modern');
    expect(text).toBe('Your trip: seat 4A, open.');
    expect(await statusText(page)).toBe('Open');
    const capabilities = { '1.0': { supportedCatalogIds: [A2UI_BASIC_CATALOG_ID] } };
    expect(hostCalls[0]?.resolved).toEqual({ rendererCapabilities: capabilities, optedIn: true });
    if (era === 'modern')
      // sent by the SDK itself, in every request: the A2UI extension beside the client's own
      expect(hostCalls[0]?.clientCapabilities).toMatchObject({
        elicitation: {},
        extensions: { 'org.a2ui/ui': { rendererCapabilities: capabilities } },
      });

    await page.locator('[data-a2ui-id="book"] button, button[data-a2ui-id="book"]').click();
    await expect.poll(() => statusText(page)).toBe('Booked 4A');

    expect(await page.evaluate(() => window.a2uiMcp.calls)).toEqual(['a2ui_action']);
    const [call] = received;
    expect(call).toMatchObject({
      name: 'a2ui_action',
      decoded: {
        ok: true,
        message: { action: { name: 'book', surfaceId: 'trip', sourceComponentId: 'book', context: { seat: '4A' } } },
        // sendDataModel: the surface's data travels with the call
        dataModels: { trip: { status: 'Open', seat: '4A' } },
      },
    });
    if (call?.decoded?.ok)
      expect(call.decoded.capabilities.rendererCapabilities).toEqual({
        '1.0': { supportedCatalogIds: [A2UI_BASIC_CATALOG_ID] },
      });
    expect(call?.protocolVersion).toBe(era === 'modern' ? '2026-07-28' : '2025-11-25');
    expect(posted).toEqual([]);
    await page.close();
  });

  it('a function the renderer lacks is run by the agent, through a2ui_call_function', async () => {
    const { page } = await open(era);
    await page.locator('[data-a2ui-id="quote"] button, button[data-a2ui-id="quote"]').click();
    await expect.poll(() => statusText(page)).toBe('Quoted 4A: 99');
    // answered with its agentFunctionResponse: no error follows
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => window.a2uiMcp.calls)).toEqual(['a2ui_call_function']);
    expect(received[0]?.decoded).toMatchObject({
      ok: true,
      message: { callAgentFunction: { surfaceId: 'trip', callFunction: { '@call': 'quoteSeat', args: { seat: '4A' } } } },
    });
    await page.close();
  });
});

describe('the server side of the reserved tools', () => {
  it('a 2026-07-28 call to a2ui_action without A2UI capabilities is refused with -32021', async () => {
    received.length = 0;
    const response = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'a2ui_action',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'a2ui_action',
          arguments: { name: 'book', surfaceId: 'trip', sourceComponentId: 'book', timestamp: '2026-12-07T00:00:00Z', context: {} },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'model-driven', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const text = await response.text();
    const body = JSON.parse(text.includes('data:') ? text.split('data:').at(-1)!.trim() : text) as {
      error?: { code: number; data?: unknown };
    };
    expect(body.error?.code).toBe(-32021);
    expect(body.error?.data).toEqual({ requiredCapabilities: { extensions: { 'org.a2ui/ui': {} } } });
    expect(received[0]?.decoded).toMatchObject({ ok: false });
  });
});
