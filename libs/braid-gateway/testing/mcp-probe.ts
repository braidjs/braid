import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { McpServer, WebStandardStreamableHTTPServerTransport, createMcpHandler } from '@modelcontextprotocol/server';

/**
 * A real MCP server over HTTP, built with the official SDK, that records what reaches it — for
 * proving MCP traffic through the gateway end to end (`src/mcp.spec.ts`, `e2e/mcp-server.e2e.ts`).
 *
 * - `sessioned`: the 2025-11-25 era, one `WebStandardStreamableHTTPServerTransport` per session —
 *   session ids, the standalone GET stream, DELETE. It refuses the 2026-07-28 era, as a server
 *   written before it would.
 * - `modern`: `createMcpHandler` with `legacy: 'reject'` — the 2026-07-28 era only, POST only,
 *   stateless.
 *
 * Tools: `echo` answers at once; `slow` reports progress, waits `slowMs`, then answers.
 */
export interface McpProbe {
  /** `http://127.0.0.1:port` — the server's MCP endpoint is `/mcp` on it. */
  url: string;
  /** Every request that reached the server, in order. */
  requests: { method: string; path: string; headers: Record<string, string> }[];
  /** Sessions the server has closed (sessioned only). */
  closedSessions: string[];
  /** Standalone GET streams currently open (sessioned only). */
  openStreams(): number;
  /** Sends a logging message to every live session, on its standalone GET stream (sessioned only). */
  notify(text: string): Promise<void>;
  close(): Promise<void>;
}

export interface McpProbeOptions {
  era: 'sessioned' | 'modern';
  /** How the modern handler answers a call. Defaults to the SDK's `'auto'`. */
  responseMode?: 'auto' | 'json' | 'sse';
  /** How long `slow` takes. Defaults to 300 ms. */
  slowMs?: number;
}

/**
 * How the sessioned probe refuses a request with no session that is not an initialize — a
 * 2026-07-28 request among them: a JSON-RPC error as the SDK's own legacy transport words it, with
 * no code the 2026-07-28 era defines, so a client falls back to `initialize`.
 */
export const LEGACY_REFUSAL = JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Server not initialized' }, id: null });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mcpServer(slowMs: number): McpServer {
  const server = new McpServer({ name: 'probe', version: '1.0.0' }, { capabilities: { logging: {} } });
  server.registerTool('echo', { description: 'Answers at once' }, async () => ({
    content: [{ type: 'text', text: 'echo' }],
  }));
  server.registerTool('slow', { description: 'Reports progress, then answers' }, async (ctx) => {
    const token = (ctx.mcpReq as unknown as { _meta?: { progressToken?: string | number } })._meta?.progressToken;
    if (token !== undefined) {
      await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 2 } });
    }
    await wait(slowMs);
    return { content: [{ type: 'text', text: 'slow' }] };
  });
  return server;
}

export async function startMcpProbe(options: McpProbeOptions): Promise<McpProbe> {
  const slowMs = options.slowMs ?? 300;
  const requests: McpProbe['requests'] = [];
  const closedSessions: string[] = [];
  const sessions = new Map<string, { server: McpServer; transport: WebStandardStreamableHTTPServerTransport }>();
  let streams = 0;

  const modern =
    options.era === 'modern'
      ? createMcpHandler(() => mcpServer(slowMs), {
          legacy: 'reject',
          ...(options.responseMode ? { responseMode: options.responseMode } : {}),
        })
      : null;

  async function sessioned(request: Request): Promise<Response> {
    const id = request.headers.get('mcp-session-id');
    if (id) {
      const session = sessions.get(id);
      if (!session) return Response.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }, { status: 404 });
      return session.transport.handleRequest(request);
    }
    // a request with no session must be an initialize; anything else is refused (see LEGACY_REFUSAL).
    // This probe stands in for a 2025-era server: the tests prove the gateway passes the refusal
    // through as sent, not how every older server words it
    const refuse = () => new Response(LEGACY_REFUSAL, { status: 400, headers: { 'content-type': 'application/json' } });
    if (request.method !== 'POST') return refuse();
    const body = await request.clone().json().catch(() => null);
    if (!body || body.method !== 'initialize') return refuse();

    const server = mcpServer(slowMs);
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sessionId) => void sessions.set(sessionId, { server, transport }),
      onsessionclosed: (sessionId) => {
        sessions.delete(sessionId);
        closedSessions.push(sessionId);
      },
    });
    await server.connect(transport);
    return transport.handleRequest(request, { parsedBody: body });
  }

  /** Counts a standalone GET stream for as long as its body is open. */
  function counted(response: Response): Response {
    if (!response.body) return response;
    streams += 1;
    let done = false;
    const end = () => {
      if (!done) streams -= 1;
      done = true;
    };
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done: finished } = await reader.read();
          if (finished) {
            end();
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          end();
          controller.error(error);
        }
      },
      cancel(reason) {
        end();
        return reader.cancel(reason);
      },
    });
    return new Response(body, response);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[name] = value;
    requests.push({ method: req.method ?? 'GET', path: req.url ?? '/', headers });

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE';
    const request = new Request(new URL(req.url ?? '/', `http://${req.headers.host}`), {
      method: req.method,
      headers: headers,
      body: hasBody ? (Readable.toWeb(req) as unknown as BodyInit) : undefined,
      signal: abort.signal,
      ...(hasBody ? { duplex: 'half' } : {}),
    } as RequestInit);

    let response = modern ? await modern.fetch(request) : await sessioned(request);
    if (req.method === 'GET' && response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
      response = counted(response);
    }

    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.flushHeaders();
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    res.on('close', () => void reader.cancel().catch(() => undefined));
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } catch {
      // the client went away
    }
    res.end();
  }

  const http = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    requests,
    closedSessions,
    openStreams: () => streams,
    async notify(text) {
      await Promise.all([...sessions.values()].map(({ server }) => server.sendLoggingMessage({ level: 'info', data: text })));
    },
    async close() {
      await modern?.close();
      for (const { transport } of sessions.values()) await transport.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
