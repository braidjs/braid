import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpAppFeatures, mcpAppPolicy } from './policy.js';
import {
  MCP_APP_MAX_IN_FLIGHT,
  MCP_APP_MAX_QUEUED,
  McpAppSession,
  type McpAppHandler,
  type McpAppSessionInit,
} from './session.js';

describe('mcpAppPolicy()', () => {
  it('is the reference policy with the secure defaults when nothing is declared', () => {
    expect(mcpAppPolicy(undefined)).toBe(
      "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; " +
        "img-src 'self' data:; font-src 'self'; media-src 'self' data:; frame-src 'none'; object-src 'none'; " +
        "form-action 'none'; base-uri 'self'",
    );
  });

  it('places each declared domain list in its directives', () => {
    const policy = mcpAppPolicy({
      connectDomains: ['https://api.example.com', 'wss://live.example.com'],
      resourceDomains: ['https://*.cdn.example'],
      frameDomains: ['https://player.example'],
      baseUriDomains: ['https://base.example'],
    });
    expect(policy).toContain('connect-src https://api.example.com wss://live.example.com;');
    expect(policy).toContain("script-src 'self' 'unsafe-inline' https://*.cdn.example;");
    expect(policy).toContain("img-src 'self' data: https://*.cdn.example;");
    expect(policy).toContain('frame-src https://player.example;');
    expect(policy).toContain('base-uri https://base.example');
  });

  it.each([
    'https://api.example.com/path',
    "https://a.example 'unsafe-eval'",
    'https://a.example; script-src *',
    '*',
    'javascript:alert(1)',
    'data:',
  ])('refuses %j, which is not an origin', (entry) => {
    expect(() => mcpAppPolicy({ connectDomains: [entry] }, 'ui://x')).toThrow(/csp.connectDomains/);
  });

  it('delegates only the features the resource asks for and the host grants', () => {
    expect(mcpAppFeatures({ camera: {}, clipboardWrite: {} }, ['clipboardWrite', 'geolocation'])).toEqual(['clipboard-write']);
    expect(mcpAppFeatures({ camera: {} }, [])).toEqual([]);
    expect(mcpAppFeatures(undefined, ['camera'])).toEqual([]);
  });
});

/** A view on the far end of the port: sends requests, records what reaches it. */
function harness(overrides: Partial<McpAppSessionInit> = {}, handler: Partial<McpAppHandler> = {}) {
  const channel = new MessageChannel();
  const received: Array<Record<string, unknown>> = [];
  const waiting = new Map<unknown, (message: Record<string, unknown>) => void>();
  channel.port2.onmessage = (event) => {
    const message = event.data as Record<string, unknown>;
    if ('id' in message && !('method' in message) && waiting.has(message['id'])) {
      waiting.get(message['id'])!(message);
      return;
    }
    received.push(message);
  };
  const callTool = vi.fn(async (params: { name: string }) => ({ content: [{ type: 'text', text: `ran ${params.name}` }] }));
  const session = new McpAppSession({
    port: channel.port1,
    handler: { callTool, ...handler },
    resource: { html: '<p>app</p>', policy: "default-src 'none'", allow: '' },
    tools: [
      { name: 'both' },
      { name: 'app-only', _meta: { ui: { visibility: ['app'] } } },
      { name: 'model-only', _meta: { ui: { visibility: ['model'] } } },
    ],
    hostContext: () => ({ theme: 'dark', locale: 'fr-CA', timeZone: 'America/Toronto', containerDimensions: { width: 400 } }),
    ...overrides,
  });
  let next = 1;
  const request = (method: string, params: unknown = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      channel.port2.postMessage({ jsonrpc: '2.0', id, method, params });
    });
  const notify = (method: string, params: unknown = {}) => channel.port2.postMessage({ jsonrpc: '2.0', method, params });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  const initialize = async () => {
    const answer = await request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 't', version: '1' }, appCapabilities: {} });
    notify('ui/notifications/initialized');
    await settle();
    return answer;
  };
  return { session, received, request, notify, settle, initialize, callTool, close: () => channel.port2.close() };
}

describe('McpAppSession', () => {
  const open: Array<{ close(): void }> = [];
  afterEach(() => open.splice(0).forEach((item) => item.close()));
  const make = (...args: Parameters<typeof harness>) => {
    const made = harness(...args);
    open.push(made, made.session);
    return made;
  };

  it('sends the resource once the proxy is ready', async () => {
    const { notify, received, settle } = make();
    notify('ui/notifications/sandbox-proxy-ready');
    await settle();
    expect(received).toEqual([
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/sandbox-resource-ready',
        params: { html: '<p>app</p>', policy: "default-src 'none'", allow: '' },
      },
    ]);
  });

  it('answers ui/initialize with the host context and nothing that identifies the user', async () => {
    const { request } = make();
    const answer = await request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 't', version: '1' }, appCapabilities: {} });
    const result = answer['result'] as Record<string, unknown>;
    expect(result['protocolVersion']).toBe('2026-01-26');
    expect(result['hostContext']).toEqual({
      theme: 'dark',
      locale: 'fr-CA',
      timeZone: 'America/Toronto',
      containerDimensions: { width: 400 },
    });
    expect(result['hostCapabilities']).toEqual({ openLinks: {}, serverTools: {} });
  });

  it('sends nothing to the view before it is initialized, then input before result', async () => {
    const { session, received, request, notify, settle } = make();
    session.toolResult({ content: [] });
    session.toolInput({ city: 'Lyon' });
    await request('ui/initialize', { protocolVersion: '2026-01-26' });
    await settle();
    expect(received).toEqual([]);

    notify('ui/notifications/initialized');
    await settle();
    expect(received.map((message) => message['method'])).toEqual([
      'ui/notifications/tool-input',
      'ui/notifications/tool-result',
    ]);
    expect(received[0]!['params']).toEqual({ arguments: { city: 'Lyon' } });

    // arguments that change go again, after what went before
    session.toolInput({ city: 'Paris' });
    await settle();
    expect(received.map((message) => message['method'])).toEqual([
      'ui/notifications/tool-input',
      'ui/notifications/tool-result',
      'ui/notifications/tool-input',
    ]);
    expect(received[2]!['params']).toEqual({ arguments: { city: 'Paris' } });
  });

  it('ignores initialized from a view that never asked to initialize', async () => {
    const { session, received, notify, settle } = make();
    session.toolInput({});
    notify('ui/notifications/initialized');
    await settle();
    expect(received).toEqual([]);
    expect(session.initialized).toBe(false);
  });

  it('refuses requests before ui/initialize', async () => {
    const { request, callTool } = make();
    const answer = await request('tools/call', { name: 'both' });
    expect((answer['error'] as { code: number }).code).toBe(-32600);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('calls a tool visible to apps through the handler and returns its result', async () => {
    const { initialize, request, callTool } = make();
    await initialize();
    const answer = await request('tools/call', { name: 'app-only', arguments: { a: 1 } });
    expect(answer['result']).toEqual({ content: [{ type: 'text', text: 'ran app-only' }] });
    expect(callTool).toHaveBeenCalledWith({ name: 'app-only', arguments: { a: 1 } });
  });

  it.each([
    ['a tool the server did not list', 'nope', undefined],
    ['a tool visible only to the model', 'model-only', undefined],
    ['a tool outside allowedTools', 'both', ['app-only']],
  ])('refuses %s without reaching the handler', async (_label, name, allowedTools) => {
    const { initialize, request, callTool } = make(allowedTools ? { allowedTools } : {});
    await initialize();
    const answer = await request('tools/call', { name });
    expect((answer['error'] as { code: number }).code).toBe(-32602);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('reads only the resources the host allowed', async () => {
    const readResource = vi.fn(async ({ uri }: { uri: string }) => ({ contents: [{ uri, text: 'x' }] }));
    const { initialize, request } = make({ allowedResources: ['ui://ok'] }, { readResource });
    const init = await initialize();
    expect((init['result'] as { hostCapabilities: object }).hostCapabilities).toHaveProperty('serverResources');

    expect((await request('resources/read', { uri: 'ui://ok' }))['result']).toEqual({ contents: [{ uri: 'ui://ok', text: 'x' }] });
    expect((await request('resources/read', { uri: 'ui://other' }))['error']).toMatchObject({ code: -32602 });
    expect(readResource).toHaveBeenCalledTimes(1);
  });

  it('opens http(s) links through the handler and refuses every other scheme', async () => {
    const openLink = vi.fn();
    const { initialize, request } = make({}, { openLink });
    await initialize();
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'not a url', 42]) {
      expect((await request('ui/open-link', { url }))['result']).toEqual({ isError: true });
    }
    expect((await request('ui/open-link', { url: 'https://example.com/a' }))['result']).toEqual({});
    expect(openLink).toHaveBeenCalledExactlyOnceWith('https://example.com/a');
  });

  it('without a link handler, opens the link in a new tab that cannot reach this page', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { initialize, request } = make();
    await initialize();
    expect((await request('ui/open-link', { url: 'https://example.com/b' }))['result']).toEqual({});
    expect((await request('ui/open-link', { url: 'javascript:alert(1)' }))['result']).toEqual({ isError: true });
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/b', '_blank', 'noopener,noreferrer');
    open.mockRestore();
  });

  it('passes ui/message to the handler, and refuses it without one', async () => {
    const message = vi.fn();
    const withHandler = make({}, { message });
    await withHandler.initialize();
    const content = [{ type: 'text', text: 'hi' }];
    expect((await withHandler.request('ui/message', { role: 'user', content }))['result']).toEqual({});
    expect(message).toHaveBeenCalledWith({ role: 'user', content });

    const without = make();
    await without.initialize();
    expect((await without.request('ui/message', { role: 'user', content }))['result']).toEqual({ isError: true });
  });

  it('reports sizes and ignores values that are not sizes', async () => {
    const onSize = vi.fn();
    const { initialize, notify, settle } = make({ onSize });
    await initialize();
    notify('ui/notifications/size-changed', { width: 300, height: 240 });
    notify('ui/notifications/size-changed', { height: -1, width: 'wide' });
    await settle();
    expect(onSize.mock.calls).toEqual([[{ width: 300, height: 240 }], [{}]]);
  });

  it('takes model context through the handler, declares it, and refuses it without one', async () => {
    const updateModelContext = vi.fn();
    const withHandler = make({}, { updateModelContext });
    const answer = await withHandler.initialize();
    expect((answer['result'] as Record<string, unknown>)['hostCapabilities']).toMatchObject({ updateModelContext: { text: {} } });
    const ok = await withHandler.request('ui/update-model-context', { structuredContent: { score: 3 }, content: [{ type: 'text', text: 'hi' }] });
    expect(ok['result']).toEqual({});
    expect(updateModelContext).toHaveBeenCalledWith({ structuredContent: { score: 3 }, content: [{ type: 'text', text: 'hi' }] });
    const bad = await withHandler.request('ui/update-model-context', { structuredContent: [1] });
    expect((bad['error'] as { code: number }).code).toBe(-32602);

    const without = make();
    await without.initialize();
    const refused = await without.request('ui/update-model-context', { content: [] });
    expect((refused['error'] as { code: number }).code).toBe(-32601);
  });

  it('hands an extension’s notifications to the handler, and refuses requests it does not implement', async () => {
    const notification = vi.fn();
    const view = make({}, { extension: { notification } });
    await view.initialize();
    view.notify('ui/notifications/data-model-change', { key: 'score', value: 4 });
    // a protocol notification the session reads itself is never an extension’s
    view.notify('ui/notifications/size-changed', { height: 10 });
    await view.settle();
    expect(notification.mock.calls).toEqual([['ui/notifications/data-model-change', { key: 'score', value: 4 }]]);
    expect(((await view.request('ui/requests/function-call', { call: 'x' }))['error'] as { code: number }).code).toBe(-32601);
  });

  it('sends an extension’s notifications in order once the view is initialized, and refuses the protocol’s own', async () => {
    const view = make();
    view.session.notify('ui/notifications/data-model-update', { key: 'a', value: 1 });
    expect(() => view.session.notify('ui/notifications/tool-result', {})).toThrow(/not an extension notification/);
    expect(() => view.session.notify('notifications/message', {})).toThrow(/not an extension notification/);
    // the view’s own notifications are not the host’s to send
    expect(() => view.session.notify('ui/notifications/size-changed', {})).toThrow(/not an extension notification/);
    expect(() => view.session.notify('ui/notifications/initialized', {})).toThrow(/not an extension notification/);
    await view.settle();
    expect(view.received).toEqual([]);
    await view.initialize();
    view.session.notify('ui/notifications/data-model-update', { key: 'a', value: 2 });
    await view.settle();
    expect(view.received.map((m) => m['params'])).toEqual([
      { key: 'a', value: 1 },
      { key: 'a', value: 2 },
    ]);
  });

  it('holds a bounded number of extension notifications for a view that never initializes', () => {
    const view = make();
    for (let i = 0; i < MCP_APP_MAX_QUEUED; i++) view.session.notify('ui/notifications/data-model-update', { i });
    expect(() => view.session.notify('ui/notifications/data-model-update', {})).toThrow(/waiting for the view/);
  });

  it('answers methods it does not support with method-not-found', async () => {
    const { initialize, request } = make();
    await initialize();
    expect((await request('ui/update-model-context', {}))['error']).toMatchObject({ code: -32601 });
  });

  it('waits for the teardown answer, but no longer than the bound', async () => {
    const { session, initialize, received, settle } = make();
    await initialize();
    const started = performance.now();
    await session.teardown(50);
    expect(performance.now() - started).toBeGreaterThanOrEqual(45);
    await settle();
    expect(received.at(-1)).toMatchObject({ method: 'ui/resource-teardown' });
  });

  it('tells the view only that the host failed, not why', async () => {
    const { initialize, request } = make({}, {
      callTool: async () => {
        throw new Error('connect ECONNREFUSED http://billing.internal:8443/mcp');
      },
    });
    await initialize();
    const answer = await request('tools/call', { name: 'both' });
    expect(answer['error']).toEqual({ code: -32603, message: 'the host could not complete "tools/call"' });
  });

  it('refuses requests past the in-flight limit instead of holding them', async () => {
    const release: Array<() => void> = [];
    const { initialize, request } = make({}, {
      callTool: () => new Promise((resolve) => release.push(() => resolve({ content: [] }))),
    });
    await initialize();
    const answers = Array.from({ length: MCP_APP_MAX_IN_FLIGHT + 2 }, () => request('tools/call', { name: 'both' }));
    const refused = await Promise.race([Promise.all(answers.slice(MCP_APP_MAX_IN_FLIGHT)), new Promise((r) => setTimeout(r, 200))]);
    expect(refused).toEqual([
      expect.objectContaining({ error: { code: -32000, message: 'too many requests in flight' } }),
      expect.objectContaining({ error: { code: -32000, message: 'too many requests in flight' } }),
    ]);
    release.forEach((done) => done());
    expect((await answers[0])['result']).toEqual({ content: [] });
    // and room again once they finish
    const after = request('tools/call', { name: 'both' });
    await new Promise((r) => setTimeout(r, 10));
    release.at(-1)!();
    release.splice(0).forEach((done) => done());
    expect(await after).toHaveProperty('result');
  });

  it('stops talking once closed', async () => {
    const { session, initialize, received, settle } = make();
    await initialize();
    session.close();
    session.toolInput({});
    await settle();
    expect(received).toEqual([]);
  });
});
