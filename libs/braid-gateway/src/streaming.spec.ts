import { afterEach, describe, expect, it } from 'vitest';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { createGateway } from './gateway.js';
import { toNodeMiddleware } from './node.js';
import { normalizeManifest } from './registry.js';

/**
 * An endpoint that answers at once and then writes an event every `everyMs`, `count` times — and
 * that, like the platform fetch, errors its body when the fetch's signal aborts.
 */
function eventSource(options: { everyMs: number; count: number; headersAfterMs?: number }) {
  const seen = { calls: 0, aborted: 0 };
  const endpoint = ((_request: Request, init?: RequestInit) => {
    seen.calls += 1;
    const signal = init?.signal;
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        seen.aborted += 1;
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) return;
        let sent = 0;
        let timer: ReturnType<typeof setInterval>;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener(
              'abort',
              () => {
                seen.aborted += 1;
                clearInterval(timer);
                controller.error(signal.reason);
              },
              { once: true },
            );
            timer = setInterval(() => {
              controller.enqueue(new TextEncoder().encode(`data: ${sent}\n\n`));
              sent += 1;
              if (sent === options.count) {
                clearInterval(timer);
                controller.close();
              }
            }, options.everyMs);
          },
          cancel() {
            clearInterval(timer);
          },
        });
        resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
      }, options.headersAfterMs ?? 0);
    });
  }) as unknown as typeof fetch;
  return { endpoint, seen };
}

describe('streaming fragments', () => {
  it('lets a streaming response flow past timeoutMs', async () => {
    const { endpoint } = eventSource({ everyMs: 15, count: 8 });
    const gateway = createGateway({ registry: [{ id: 'mcp', endpoint, timeoutMs: 40, streaming: true }] });

    const started = performance.now();
    const response = await gateway.handle(new Request('https://example.com/__braid/frag/mcp/events'));
    const text = await response!.text();

    expect(response!.status).toBe(200);
    expect(performance.now() - started).toBeGreaterThan(40);
    expect(text.match(/^data: /gm)).toHaveLength(8);
  });

  it('still bounds the time to response headers', async () => {
    const { endpoint } = eventSource({ everyMs: 5, count: 1, headersAfterMs: 200 });
    const gateway = createGateway({
      registry: [{ id: 'mcp', endpoint, timeoutMs: 30, streaming: true }],
      mode: 'development',
    });

    const response = await gateway.handle(new Request('https://example.com/__braid/frag/mcp/events'));

    expect(response!.status).toBe(504);
    expect(await response!.text()).toContain('timeout budget');
  });

  it('cuts a fragment without the flag off at timeoutMs, as before', async () => {
    const { endpoint, seen } = eventSource({ everyMs: 15, count: 8 });
    const gateway = createGateway({ registry: [{ id: 'mcp', endpoint, timeoutMs: 40 }] });

    const response = await gateway.handle(new Request('https://example.com/__braid/frag/mcp/events'));

    expect(response!.status).toBe(200);
    await expect(response!.text()).rejects.toThrow();
    expect(seen.aborted).toBe(1);
  });

  it('aborts the endpoint fetch when the caller goes away mid-stream', async () => {
    const { endpoint, seen } = eventSource({ everyMs: 10, count: 1000 });
    const gateway = createGateway({ registry: [{ id: 'mcp', endpoint, timeoutMs: 40, streaming: true }] });
    const caller = new AbortController();

    const response = await gateway.handle(
      new Request('https://example.com/__braid/frag/mcp/events', { signal: caller.signal }),
    );
    const reader = response!.body!.getReader();
    await reader.read();
    caller.abort();

    await expect.poll(() => seen.aborted).toBe(1);
  });

  it('never shares one stream between two callers', async () => {
    const { endpoint, seen } = eventSource({ everyMs: 5, count: 2 });
    const gateway = createGateway({ registry: [{ id: 'mcp', endpoint, timeoutMs: 40, streaming: true }] });

    const [a, b] = await Promise.all([
      gateway.handle(new Request('https://example.com/__braid/frag/mcp/events')),
      gateway.handle(new Request('https://example.com/__braid/frag/mcp/events')),
    ]);
    await Promise.all([a!.text(), b!.text()]);

    expect(seen.calls).toBe(2);
  });

  it('refuses a streaming flag that is not a boolean', () => {
    expect(() => normalizeManifest({ id: 'mcp', endpoint: 'https://x.example', streaming: 'yes' as never })).toThrow(
      /streaming: "yes"/,
    );
  });
});

describe('streaming through the Node binding', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    const open = servers.splice(0);
    open.forEach((server) => server.closeAllConnections());
    await Promise.all(open.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function listen(server: Server): Promise<string> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('stops the upstream stream when the browser hangs up', async () => {
    let upstreamClosed = false;
    const upstream = await listen(
      createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const timer = setInterval(() => res.write('data: tick\n\n'), 10);
        res.on('close', () => {
          clearInterval(timer);
          upstreamClosed = true;
        });
      }),
    );
    const middleware = toNodeMiddleware(
      createGateway({ registry: [{ id: 'mcp', endpoint: upstream, timeoutMs: 40, streaming: true }] }),
    );
    const origin = await listen(createServer((req, res) => middleware(req, res, (error) => res.writeHead(error ? 500 : 404).end())));

    const browser = new AbortController();
    const response = await fetch(`${origin}/__braid/frag/mcp/events`, { signal: browser.signal });
    const reader = response.body!.getReader();
    const chunks: string[] = [];
    // past the budget, so this is the stream outliving timeoutMs, not the headers arriving early
    const until = Date.now() + 100;
    while (Date.now() < until) chunks.push(new TextDecoder().decode((await reader.read()).value));
    expect(chunks.join('')).toContain('data: tick');
    browser.abort();

    await expect.poll(() => upstreamClosed, { timeout: 2000 }).toBe(true);
  });
});
