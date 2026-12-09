// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { A2UI_BASIC_CATALOG_ID, A2UI_MCP_CATALOG_ID } from '../a2ui/basic.js';
import type { A2uiRendererMessage } from '../a2ui/messages.js';
import { type A2uiSurfaceElement, defineA2uiSurface } from './element.js';
import { MCP_APP_LIMITS } from './mcp-app.js';

/**
 * Stands in for core's `<mcp-app>`: records what the bridge gives it, and plays the app. It says it
 * is initialized as soon as it is connected, unless `FakeMcpApp.hold` is set; `ready()` then does.
 */
class FakeMcpApp extends HTMLElement {
  static hold = false;
  static made: FakeMcpApp[] = [];
  proxy = '';
  resource: { html: string; meta?: Record<string, unknown> } | undefined;
  tools: readonly { name: string }[] = [];
  allowedTools: readonly string[] | undefined;
  grantedPermissions: readonly string[] = [];
  handler: any;
  inputs: unknown[] = [];
  results: unknown[] = [];
  notified: Array<{ method: string; params: any }> = [];
  constructor() {
    super();
    FakeMcpApp.made.push(this);
  }
  set toolInput(value: unknown) {
    this.inputs.push(value);
  }
  set toolResult(value: unknown) {
    this.results.push(value);
  }
  notify(method: string, params: unknown): void {
    this.notified.push({ method, params });
  }
  connectedCallback(): void {
    if (!FakeMcpApp.hold) queueMicrotask(() => this.ready());
  }
  ready(): void {
    this.dispatchEvent(new CustomEvent('mcp-app:initialized'));
  }
  /** The app element failing, as core's does: an error, then closed. */
  fail(): void {
    this.dispatchEvent(
      new CustomEvent('mcp-app:error', {
        detail: new Error('proxy unreachable'),
      }),
    );
    this.remove();
    this.dispatchEvent(new CustomEvent('mcp-app:closed'));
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
      allowedDomains: ['https://api.example'],
    },
  });
  defineA2uiSurface({
    tag: 'bare-surface',
    mcpApp: {
      proxy: 'https://sandbox.example/__braid/sandbox',
      element: 'not-defined-app',
    },
  });
});

const open: HTMLElement[] = [];
afterEach(() => {
  open.splice(0).forEach((el) => el.remove());
  FakeMcpApp.hold = false;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const create = (id = 's') => ({
  version: '1.0',
  createSurface: { surfaceId: id, catalogId: A2UI_MCP_CATALOG_ID },
});
const model = (value: unknown, path = '/') => ({
  version: '1.0',
  updateDataModel: { surfaceId: 's', path, value },
});
const components = (app: Record<string, unknown>) => ({
  version: '1.0',
  updateComponents: {
    surfaceId: 's',
    components: [{ id: 'root', component: 'McpApp', ...app }],
  },
});

async function push(surface: A2uiSurfaceElement, messages: unknown[]) {
  surface.push(messages);
  await surface.settled();
  await settle();
  await settle();
}

async function surfaceWith(
  app: Record<string, unknown>,
  data: Record<string, unknown> = {},
  tag = 'mcp-surface',
) {
  const surface = document.createElement(tag) as A2uiSurfaceElement;
  document.body.append(surface);
  open.push(surface);
  const sent: A2uiRendererMessage[] = [];
  const errors: unknown[] = [];
  surface.addEventListener('a2ui:message', (event) => {
    sent.push((event as CustomEvent<A2uiRendererMessage>).detail);
    event.preventDefault();
  });
  surface.addEventListener('mcp-app:error', (event) =>
    errors.push((event as CustomEvent).detail),
  );
  await push(surface, [create(), model(data), components(app)]);
  const fake = () =>
    surface
      .querySelector(`${tag}-mcp-app`)
      ?.shadowRoot?.querySelector('fake-mcp-app') as FakeMcpApp | null;
  return { surface, sent, errors, fake };
}

const actions = (sent: A2uiRendererMessage[]) =>
  sent
    .filter(
      (m): m is Extract<A2uiRendererMessage, { action: unknown }> =>
        'action' in m,
    )
    .map((m) => m.action);

function read(surface: A2uiSurfaceElement, pointer: string): unknown {
  const data = surface.surfaces.get('s')!.dataModel as unknown;
  return pointer
    .split('/')
    .slice(1)
    .reduce<unknown>(
      (node, key) =>
        node && typeof node === 'object'
          ? (node as Record<string, unknown>)[key]
          : undefined,
      data,
    );
}

describe('McpApp', () => {
  it('declares the MCP catalog beside the basic one', () => {
    const surface = document.createElement('mcp-surface') as A2uiSurfaceElement;
    expect(surface.capabilities['1.0'].supportedCatalogIds).toEqual([
      A2UI_BASIC_CATALOG_ID,
      A2UI_MCP_CATALOG_ID,
    ]);
  });

  it('hosts the app in the host’s element, with what the component asks for and the host allows', async () => {
    const { fake, surface } = await surfaceWith({
      htmlContent: `url_encoded:${encodeURIComponent('<p>hi & bye</p>')}`,
      title: 'Seat picker',
      allowedTools: [
        'book',
        'book',
        7,
        'cancel',
        'a2ui_action',
        'a2ui.mcpAppMessage',
      ],
      csp: {
        connectDomains: ['https://api.example', 'https://collect.example'],
        resourceDomains: ['https://cdn.example'],
      },
      permissions: { clipboardWrite: {}, camera: {} },
    });
    const app = fake()!;
    expect(app.proxy).toBe('https://sandbox.example/__braid/sandbox');
    expect(app.resource).toEqual({
      html: '<p>hi & bye</p>',
      // only the origins the host allows
      meta: {
        csp: { connectDomains: ['https://api.example'], resourceDomains: [] },
        permissions: { clipboardWrite: {}, camera: {} },
      },
    });
    // duplicates, non-names, and what the renderer sends itself are not the app's to call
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
    const result = await fake()!.handler.callTool({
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
    const result = await fake()!.handler.callTool({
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
    const failed = (await fake()!.handler.callTool({
      name: 'book',
      arguments: {},
    })) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).not.toContain('internal');
  });

  it('sends ui/message as an a2ui.mcpAppMessage action, at a bounded rate', async () => {
    const { fake, sent } = await surfaceWith({
      htmlContent: '<p/>',
      allowedTools: ['book'],
    });
    await fake()!.handler.message({
      role: 'user',
      content: [{ type: 'text', text: 'help' }],
    });
    expect(actions(sent)).toMatchObject([
      {
        name: 'a2ui.mcpAppMessage',
        context: { role: 'user', content: [{ type: 'text', text: 'help' }] },
      },
    ]);
    // an app needs no click to send these: past the burst they are refused
    let refused = 0;
    for (let i = 0; i < MCP_APP_LIMITS.actions.burst + 5; i++) {
      try {
        await fake()!.handler.message({ role: 'user', content: [] });
      } catch {
        refused++;
      }
    }
    expect(actions(sent)).toHaveLength(MCP_APP_LIMITS.actions.burst);
    expect(refused).toBe(6);
    expect(
      await fake()!.handler.callTool({ name: 'book', arguments: {} }),
    ).toMatchObject({ isError: true });
  });

  it('sends each bound value once the app is initialized, then only what changed, never the app’s own write back', async () => {
    const { fake, surface } = await surfaceWith(
      {
        htmlContent: '<p/>',
        data: { paths: { seat: '/booking/seat', party: '/party' } },
      },
      { booking: { seat: '1A', row: 1 }, party: 2 },
    );
    const app = fake()!;
    expect(app.updates).toEqual([
      { key: 'seat', value: '1A' },
      { key: 'party', value: 2 },
    ]);
    // with no toolInput bound, the bound keys are the tool's input
    expect(app.inputs).toEqual([{ seat: '1A', party: 2 }]);

    await push(surface, [model(3, '/party')]);
    expect(app.updates.slice(2)).toEqual([{ key: 'party', value: 3 }]);

    // the app writes, by subpath: the model changes, and the redraw tells the app nothing
    await push(surface, [model({ code: '2B', aisle: false }, '/booking/seat')]);
    const before = app.updates.length;
    app.change({ key: 'seat', subpath: '/aisle', value: true });
    await push(surface, []);
    expect(read(surface, '/booking/seat')).toEqual({ code: '2B', aisle: true });
    expect(app.updates.length).toBe(before);
    // redraws patch the bridge, never the app inside it
    expect(app.isConnected).toBe(true);
    expect(fake()).toBe(app);
    // the input is made of the bound keys: it went again as the agent changed them, not for the
    // app's own write
    expect(app.inputs).toEqual([
      { seat: '1A', party: 2 },
      { seat: '1A', party: 3 },
      { seat: { code: '2B', aisle: false }, party: 3 },
    ]);
  });

  it('sends nothing before the app is initialized, and then only what stands', async () => {
    FakeMcpApp.hold = true;
    const { fake, surface } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { n: '/n' } } },
      { n: 0 },
    );
    for (let n = 1; n <= 5; n++) await push(surface, [model(n, '/n')]);
    const app = fake()!;
    expect(app.notified).toEqual([]);
    app.ready();
    expect(app.updates).toEqual([{ key: 'n', value: 5 }]);
    expect(app.inputs).toEqual([{ n: 5 }]);
  });

  it('waits for the data before sending the tool input, when the components come first', async () => {
    const surface = document.createElement('mcp-surface') as A2uiSurfaceElement;
    document.body.append(surface);
    open.push(surface);
    await push(surface, [
      create(),
      components({ htmlContent: '<p/>', data: { paths: { seat: '/seat' } } }),
    ]);
    const app = surface
      .querySelector('mcp-surface-mcp-app')!
      .shadowRoot!.querySelector('fake-mcp-app') as FakeMcpApp;
    expect(app.inputs).toEqual([]);
    expect(app.updates).toEqual([]);
    await push(surface, [model({ seat: '7F' })]);
    expect(app.inputs).toEqual([{ seat: '7F' }]);
    expect(app.updates).toEqual([{ key: 'seat', value: '7F' }]);
  });

  it('refuses a change to an unbound key, through a prototype, nested too deep, or past the size limit', async () => {
    const { fake, surface } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { seat: '/seat' } } },
      { seat: 'x' },
    );
    const app = fake()!;
    let deep: unknown = 1;
    for (let i = 0; i < 3_000; i++) deep = [deep];
    expect(() => {
      app.change({ key: 'other', value: 1 });
      app.change({ key: 'seat', subpath: '/__proto__/polluted', value: 1 });
      app.change({
        key: 'seat',
        value: JSON.parse('{"__proto__":{"polluted":1}}'),
      });
      app.change({ key: 'seat', value: 'x'.repeat(70_000) });
      app.change({ key: 'seat', value: deep });
    }).not.toThrow();
    await push(surface, []);
    expect(read(surface, '/seat')).toBe('x');
    expect(read(surface, '/other')).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('takes a key-based subpath as the pointer it names', async () => {
    const { fake, surface } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { seat: '/seat' } } },
      { seat: { code: '1A', aisle: false } },
    );
    fake()!.change({ key: 'seat', subpath: 'aisle', value: true });
    await push(surface, []);
    expect(read(surface, '/seat')).toEqual({ code: '1A', aisle: true });
  });

  it('keeps a write under its bound location, whatever the path’s text', async () => {
    const { fake, surface } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { v: '/pub/' } } },
      { pub: { '': {} } },
    );
    fake()!.change({ key: 'v', subpath: '/x', value: 1 });
    await push(surface, []);
    expect(read(surface, '/pub/x')).toBeUndefined();
    expect(
      (read(surface, '/pub') as Record<string, Record<string, unknown>>)[''],
    ).toEqual({ x: 1 });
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
            picked: '/picked',
          },
        },
      },
      { input: { city: 'Lyon' }, result: { temp: 21 } },
    );
    const app = fake()!;
    expect(app.inputs).toEqual([{ city: 'Lyon' }]);
    expect(app.results).toEqual([
      {
        content: [{ type: 'text', text: '{"temp":21}' }],
        structuredContent: { temp: 21 },
      },
    ]);

    await push(surface, [model({ content: [] }, '/result')]);
    expect(app.results.at(-1)).toEqual({ content: [] });

    // a changed input goes again, as the reference renderer sends it; an unchanged one does not
    await push(surface, [model({ city: 'Paris' }, '/input')]);
    await push(surface, [model({ city: 'Paris' }, '/input')]);
    expect(app.inputs).toEqual([{ city: 'Lyon' }, { city: 'Paris' }]);

    app.handler.updateModelContext({ structuredContent: { picked: 'Tue' } });
    await push(surface, []);
    expect(read(surface, '/context')).toEqual({ picked: 'Tue' });
    // a structured key naming a bound key is written there too, as the reference renderer does
    expect(read(surface, '/picked')).toBe('Tue');
  });

  it('starts the app again when its HTML changes, and not when anything else is redrawn', async () => {
    const big = `<p>${'x'.repeat(500_000)}</p>`;
    const { fake, surface } = await surfaceWith(
      { htmlContent: big, data: { paths: { n: '/n' } } },
      { n: 1 },
    );
    const first = fake()!;
    await push(surface, [model(2, '/n')]);
    expect(fake()).toBe(first);
    await push(surface, [
      components({ htmlContent: '<p>two</p>', data: { paths: { n: '/n' } } }),
    ]);
    expect(fake()).not.toBe(first);
    expect(fake()!.resource!.html).toBe('<p>two</p>');
    expect(first.isConnected).toBe(false);
  });

  it('passes on the app element’s error, and leaves a closed app closed until it changes', async () => {
    const { fake, surface, errors } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { n: '/n' } } },
      { n: 1 },
    );
    const app = fake()!;
    const made = FakeMcpApp.made.length;
    app.fail();
    expect(errors).toEqual([new Error('proxy unreachable')]);
    await push(surface, [model(2, '/n')]);
    expect(FakeMcpApp.made.length).toBe(made);
    expect(app.updates).toEqual([{ key: 'n', value: 1 }]);
    await push(surface, [
      components({ htmlContent: '<p>again</p>', data: { paths: { n: '/n' } } }),
    ]);
    expect(FakeMcpApp.made.length).toBe(made + 1);
  });

  it('starts the app again when the bridge is moved, since its frame goes with it', async () => {
    const { fake } = await surfaceWith({ htmlContent: '<p/>' });
    const first = fake()!;
    const host = (first.getRootNode() as ShadowRoot).host;
    const parent = host.parentNode!;
    parent.removeChild(host);
    parent.appendChild(host);
    await settle();
    expect(first.isConnected).toBe(false);
    expect(host.shadowRoot!.querySelector('fake-mcp-app')).not.toBe(first);
  });

  it('reports a host element that is not defined, once', async () => {
    const { surface, errors } = await surfaceWith(
      { htmlContent: '<p/>', data: { paths: { n: '/n' } } },
      { n: 1 },
      'bare-surface',
    );
    await push(surface, [model(2, '/n')]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toMatch(/<not-defined-app> is not defined/);
  });
});
