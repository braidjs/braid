// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { A2UI_BASIC_CATALOG_ID, A2UI_MCP_CATALOG_ID } from '../a2ui/basic.js';
import type { A2uiRendererMessage } from '../a2ui/messages.js';
import { type A2uiSurfaceElement, defineA2uiSurface } from './element.js';

/** Stands in for core's `<mcp-app>`: records what the bridge gives it, and plays the app. */
class FakeMcpApp extends HTMLElement {
  proxy = '';
  resource: { html: string; meta?: Record<string, unknown> } | undefined;
  tools: readonly { name: string }[] = [];
  allowedTools: readonly string[] | undefined;
  grantedPermissions: readonly string[] = [];
  handler: any;
  inputs: unknown[] = [];
  results: unknown[] = [];
  notified: Array<{ method: string; params: any }> = [];
  set toolInput(value: unknown) {
    this.inputs.push(value);
  }
  set toolResult(value: unknown) {
    this.results.push(value);
  }
  notify(method: string, params: unknown): void {
    this.notified.push({ method, params });
  }
  /** The `data-model-update`s the app was sent. */
  get updates() {
    return this.notified
      .filter((n) => n.method === 'ui/notifications/data-model-update')
      .map((n) => n.params);
  }
  change(params: unknown): void {
    this.handler.extension.notification(
      'ui/notifications/data-model-change',
      params,
    );
  }
}

beforeAll(() => {
  customElements.define('fake-mcp-app', FakeMcpApp);
  defineA2uiSurface({
    tag: 'mcp-surface',
    mcpApp: {
      proxy: 'https://sandbox.example/__braid/sandbox',
      element: 'fake-mcp-app',
      grantedPermissions: ['clipboardWrite'],
    },
  });
});

const open: HTMLElement[] = [];
afterEach(() => open.splice(0).forEach((el) => el.remove()));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function surfaceWith(
  app: Record<string, unknown>,
  data: Record<string, unknown> = {},
) {
  const surface = document.createElement('mcp-surface') as A2uiSurfaceElement;
  document.body.append(surface);
  open.push(surface);
  const sent: A2uiRendererMessage[] = [];
  surface.addEventListener('a2ui:message', (event) => {
    sent.push((event as CustomEvent<A2uiRendererMessage>).detail);
    event.preventDefault();
  });
  surface.push([
    {
      version: '1.0',
      createSurface: { surfaceId: 's', catalogId: A2UI_MCP_CATALOG_ID },
    },
    {
      version: '1.0',
      updateDataModel: { surfaceId: 's', path: '/', value: data },
    },
    {
      version: '1.0',
      updateComponents: {
        surfaceId: 's',
        components: [{ id: 'root', component: 'McpApp', ...app }],
      },
    },
  ]);
  await surface.settled();
  await settle();
  const fake = () =>
    surface
      .querySelector('mcp-surface-mcp-app')
      ?.shadowRoot?.querySelector('fake-mcp-app') as FakeMcpApp;
  return { surface, sent, fake };
}

const actions = (sent: A2uiRendererMessage[]) =>
  sent
    .filter(
      (m): m is Extract<A2uiRendererMessage, { action: unknown }> =>
        'action' in m,
    )
    .map((m) => m.action);

describe('McpApp', () => {
  it('declares the MCP catalog beside the basic one', () => {
    const surface = document.createElement('mcp-surface') as A2uiSurfaceElement;
    expect(surface.capabilities['1.0'].supportedCatalogIds).toEqual([
      A2UI_BASIC_CATALOG_ID,
      A2UI_MCP_CATALOG_ID,
    ]);
  });

  it('hosts the app in the host’s element, with what the component and the host allow', async () => {
    const { fake, surface } = await surfaceWith({
      htmlContent: `url_encoded:${encodeURIComponent('<p>hi & bye</p>')}`,
      title: 'Seat picker',
      allowedTools: ['book', 'book', 7, 'cancel'],
      csp: { connectDomains: ['https://api.example'] },
      permissions: { clipboardWrite: {}, camera: {} },
    });
    const app = fake();
    expect(app).toBeTruthy();
    expect(app.proxy).toBe('https://sandbox.example/__braid/sandbox');
    expect(app.resource).toEqual({
      html: '<p>hi & bye</p>',
      meta: {
        csp: { connectDomains: ['https://api.example'] },
        permissions: { clipboardWrite: {}, camera: {} },
      },
    });
    expect(app.allowedTools).toEqual(['book', 'cancel']);
    expect(app.tools).toEqual([{ name: 'book' }, { name: 'cancel' }]);
    // the element intersects what the app asks for with this
    expect(app.grantedPermissions).toEqual(['clipboardWrite']);
    expect(surface.querySelector('[aria-label="Seat picker"]')).toBeTruthy();
  });

  it('sends a listed tool’s call as an action named after it when the surface has no callTool', async () => {
    const { fake, sent } = await surfaceWith({
      htmlContent: '<p/>',
      allowedTools: ['book'],
    });
    const result = await fake().handler.callTool({
      name: 'book',
      arguments: { seat: '4C' },
    });
    expect(result).toEqual({ content: [] });
    expect(actions(sent)).toMatchObject([
      {
        name: 'book',
        surfaceId: 's',
        sourceComponentId: 'root',
        context: { seat: '4C' },
      },
    ]);
  });

  it('calls the tool through the surface’s callTool, returning its result to the app', async () => {
    const { fake, surface, sent } = await surfaceWith({
      htmlContent: '<p/>',
      allowedTools: ['book'],
    });
    const callTool = vi.fn(async () => ({
      content: [{ type: 'text', text: 'booked' }],
    }));
    surface.callTool = callTool;
    const result = await fake().handler.callTool({
      name: 'book',
      arguments: { seat: '4C' },
    });
    expect(result).toEqual({ content: [{ type: 'text', text: 'booked' }] });
    expect(callTool).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'book',
        arguments: { seat: '4C' },
        _meta: expect.any(Object),
      }),
    );
    expect(actions(sent)).toEqual([]);

    callTool.mockRejectedValueOnce(
      new Error('https://internal.example/ refused'),
    );
    const failed = (await fake().handler.callTool({
      name: 'book',
      arguments: {},
    })) as { isError: boolean; content: Array<{ text: string }> };
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).not.toContain('internal');
  });

  it('sends ui/message as an a2ui.mcpAppMessage action', async () => {
    const { fake, sent } = await surfaceWith({ htmlContent: '<p/>' });
    await fake().handler.message({
      role: 'user',
      content: [{ type: 'text', text: 'help' }],
    });
    expect(actions(sent)).toMatchObject([
      {
        name: 'a2ui.mcpAppMessage',
        context: { role: 'user', content: [{ type: 'text', text: 'help' }] },
      },
    ]);
  });

  it('sends each bound value at the start, then only what changed, and never the app’s own write back', async () => {
    const { fake, surface } = await surfaceWith(
      {
        htmlContent: '<p/>',
        data: { paths: { seat: '/booking/seat', party: '/party' } },
      },
      { booking: { seat: '1A', row: 1 }, party: 2 },
    );
    const app = fake();
    expect(app.updates).toEqual([
      { key: 'seat', value: '1A' },
      { key: 'party', value: 2 },
    ]);
    // with no toolInput bound, the bound keys are the tool's input
    expect(app.inputs).toEqual([{ seat: '1A', party: 2 }]);

    surface.push([
      {
        version: '1.0',
        updateDataModel: { surfaceId: 's', path: '/party', value: 3 },
      },
    ]);
    await surface.settled();
    await settle();
    expect(app.updates.slice(2)).toEqual([{ key: 'party', value: 3 }]);

    // the app writes, by subpath: the model changes, and the redraw tells the app nothing
    surface.push([
      {
        version: '1.0',
        updateDataModel: {
          surfaceId: 's',
          path: '/booking/seat',
          value: { code: '2B', aisle: false },
        },
      },
    ]);
    await surface.settled();
    await settle();
    const before = app.updates.length;
    app.change({ key: 'seat', subpath: '/aisle', value: true });
    await surface.settled();
    await settle();
    expect(read(surface, '/booking/seat')).toEqual({ code: '2B', aisle: true });
    expect(app.updates.length).toBe(before);
    // redraws patch the bridge, never the app inside it
    expect(app.isConnected).toBe(true);
    expect(fake()).toBe(app);
    // the tool's input went once
    expect(app.inputs).toHaveLength(1);
  });

  it('refuses a change to an unbound key, through a prototype, or past the size limit', async () => {
    const { fake, surface } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { seat: '/seat' } } },
      { seat: 'x' },
    );
    const app = fake();
    app.change({ key: 'other', value: 1 });
    app.change({ key: 'seat', subpath: '/__proto__/polluted', value: 1 });
    app.change({
      key: 'seat',
      value: JSON.parse('{"__proto__":{"polluted":1}}'),
    });
    app.change({ key: 'seat', value: 'x'.repeat(70_000) });
    await surface.settled();
    await settle();
    expect(read(surface, '/seat')).toBe('x');
    expect(read(surface, '/other')).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('sends the reserved keys as the protocol’s tool input and result, and writes model context', async () => {
    const { fake, surface } = await surfaceWith(
      {
        htmlContent: '<p/>',
        data: {
          paths: {
            toolInput: '/input',
            toolResult: '/result',
            modelContext: '/context',
          },
        },
      },
      { input: { city: 'Lyon' }, result: { temp: 21 } },
    );
    const app = fake();
    expect(app.inputs).toEqual([{ city: 'Lyon' }]);
    expect(app.results).toEqual([
      {
        content: [{ type: 'text', text: '{"temp":21}' }],
        structuredContent: { temp: 21 },
      },
    ]);

    surface.push([
      {
        version: '1.0',
        updateDataModel: {
          surfaceId: 's',
          path: '/result',
          value: { content: [] },
        },
      },
    ]);
    await surface.settled();
    await settle();
    expect(app.results.at(-1)).toEqual({ content: [] });

    app.handler.updateModelContext({ structuredContent: { picked: 'Tue' } });
    await surface.settled();
    expect(read(surface, '/context')).toEqual({ picked: 'Tue' });
  });

  it('starts the app again when its HTML changes', async () => {
    const { fake, surface } = await surfaceWith({ htmlContent: '<p>one</p>' });
    const first = fake();
    surface.push([
      {
        version: '1.0',
        updateComponents: {
          surfaceId: 's',
          components: [
            { id: 'root', component: 'McpApp', htmlContent: '<p>two</p>' },
          ],
        },
      },
    ]);
    await surface.settled();
    await settle();
    expect(fake()).not.toBe(first);
    expect(fake().resource!.html).toBe('<p>two</p>');
    expect(first.isConnected).toBe(false);
  });
});

function read(surface: A2uiSurfaceElement, pointer: string): unknown {
  const model = surface.surfaces.get('s')!.dataModel as unknown;
  return pointer
    .split('/')
    .slice(1)
    .reduce<unknown>(
      (node, key) =>
        node && typeof node === 'object'
          ? (node as Record<string, unknown>)[key]
          : undefined,
      model,
    );
}
