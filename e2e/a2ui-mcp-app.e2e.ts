import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Frame, Page } from 'playwright';
import { createGateway } from '../libs/braid-gateway/src/index.js';
import { toNodeMiddleware } from '../libs/braid-gateway/src/node.js';
import { bundleModule, launch } from './harness.js';

/**
 * A2UI's `McpApp` in Chromium: an `<a2ui-surface>` draws the component, core's `<mcp-app>` hosts the
 * app through the proxy a real gateway serves on its sandbox origin, and the app is built with the
 * official MCP Apps SDK.
 *
 * One server answers on two origins: the host page on `127.0.0.1`, the sandbox on `localhost`.
 */

let browser: Browser;
let server: Server;
let hostOrigin = '';
let sandboxOrigin = '';
let appHtml = '';

const listen = (target: Server) =>
  new Promise<number>((resolve) =>
    target.listen(0, '::', () =>
      resolve((target.address() as AddressInfo).port),
    ),
  );

const HOST_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>host</title></head><body>
<script type="module" src="/host.js"></script></body></html>`;

beforeAll(async () => {
  browser = await launch();
  const [hostModule, view] = await Promise.all([
    bundleModule('e2e/a2ui-mcp-app-host.runtime.ts'),
    // minified: an MCP App is one document, and this one carries the whole SDK
    bundleModule('e2e/a2ui-mcp-app-view.runtime.ts', { minify: true }),
  ]);
  appHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><p>seat picker</p><script type="module">${view.replaceAll('</script', '<\\/script')}</script></body></html>`;

  let middleware: ReturnType<typeof toNodeMiddleware> | undefined;
  server = createServer((req, res) => {
    const onHost = (req.headers.host ?? '').startsWith('127.0.0.1');
    if (onHost && req.url === '/host.js')
      return void res
        .writeHead(200, { 'content-type': 'text/javascript' })
        .end(hostModule);
    middleware!(req, res, () => {
      if (onHost && req.url === '/')
        res
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(HOST_PAGE);
      else res.writeHead(404).end();
    });
  });
  const port = await listen(server);
  hostOrigin = `http://127.0.0.1:${port}`;
  sandboxOrigin = `http://localhost:${port}`;
  middleware = toNodeMiddleware(
    createGateway({
      mode: 'production',
      registry: [],
      sandbox: { origin: sandboxOrigin, hosts: [hostOrigin] },
    }),
  );
});

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
});

/** The surface, with one `McpApp` bound to a booking, and the app's frame once it is connected. */
async function start(): Promise<{ page: Page; app: Frame }> {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error('[page]', error.message));
  await page.goto(`${hostOrigin}/`);
  await page.waitForFunction(() => 'host' in window);
  await page.evaluate(
    ([proxy, html]) =>
      window.host.start(proxy!, [
        {
          version: '1.0',
          createSurface: {
            surfaceId: 's',
            catalogId:
              'https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json',
          },
        },
        {
          version: '1.0',
          updateDataModel: {
            surfaceId: 's',
            path: '/',
            value: {
              booking: { seat: { code: '1A', aisle: false } },
              party: 2,
            },
          },
        },
        {
          version: '1.0',
          updateComponents: {
            surfaceId: 's',
            components: [
              {
                id: 'root',
                component: 'McpApp',
                title: 'Seat picker',
                htmlContent: `url_encoded:${encodeURIComponent(html!)}`,
                allowedTools: ['book'],
                data: {
                  paths: {
                    seat: '/booking/seat',
                    party: '/party',
                    modelContext: '/context',
                  },
                },
              },
            ],
          },
        },
      ]),
    [`${sandboxOrigin}/__braid/sandbox`, appHtml],
  );
  for (let i = 0; i < 150; i++) {
    for (const frame of page.frames()) {
      if (frame.url() !== 'about:srcdoc') continue;
      if (
        await frame
          .evaluate(() => window.a2uiProbe?.connected === true)
          .catch(() => false)
      )
        return { page, app: frame };
    }
    await page.waitForTimeout(100);
  }
  const state = await page.evaluate(() => ({
    html: document.body.innerHTML.slice(0, 600),
    shadow:
      document
        .querySelector('a2ui-surface-mcp-app')
        ?.shadowRoot?.innerHTML.slice(0, 300) ?? null,
    sent: JSON.stringify(window.host.sent).slice(0, 600),
  }));
  throw new Error(
    `the app never connected: ${JSON.stringify({ frames: page.frames().map((f) => f.url()), ...state })}`,
  );
}

const updates = (app: Frame) =>
  app.evaluate(() =>
    window.a2uiProbe.seen
      .filter((m) => m.method === 'ui/notifications/data-model-update')
      .map((m) => m.params),
  );

const actions = (page: Page) =>
  page.evaluate(() =>
    window.host.sent.flatMap((m) =>
      'action' in m ? [{ name: m.action.name, context: m.action.context }] : [],
    ),
  );

describe('A2UI McpApp with the official MCP Apps SDK', () => {
  it('runs the app inside <mcp-app> on the sandbox origin, and sends it the bound values and its input', async () => {
    const { page, app } = await start();
    // the app's document is the proxy's child, and the proxy is on the sandbox origin
    expect(
      app.parentFrame()!.url().startsWith(`${sandboxOrigin}/__braid/sandbox`),
    ).toBe(true);
    expect(
      await page.evaluate(
        () =>
          !!document
            .querySelector('a2ui-surface-mcp-app')
            ?.shadowRoot?.querySelector('mcp-app'),
      ),
    ).toBe(true);
    // the app cannot reach the host page
    expect(
      await app.evaluate(() => {
        try {
          return String(window.top!.document);
        } catch {
          return 'blocked';
        }
      }),
    ).toBe('blocked');
    await app.waitForFunction(() =>
      window.a2uiProbe.log.some(([kind]) => kind === 'tool-input'),
    );
    expect(await updates(app)).toEqual([
      { key: 'seat', value: { code: '1A', aisle: false } },
      { key: 'party', value: 2 },
    ]);
    expect(
      await app.evaluate(
        () => window.a2uiProbe.log.find(([kind]) => kind === 'tool-input')![1],
      ),
    ).toEqual({
      arguments: { seat: { code: '1A', aisle: false }, party: 2 },
    });
    await page.close();
  });

  it('refuses a tool outside allowedTools; a listed one becomes an action, or goes to callTool when the surface has one', async () => {
    const { page, app } = await start();
    const refused = await app.evaluate(() =>
      window.a2uiProbe.app
        .callServerTool({ name: 'cancel', arguments: {} })
        .then(
          () => 'answered',
          (error: Error) => error.message,
        ),
    );
    expect(refused).toMatch(/not available to this app/);

    const asAction = await app.evaluate(() =>
      window.a2uiProbe.app.callServerTool({
        name: 'book',
        arguments: { seat: '4C' },
      }),
    );
    expect(asAction).toEqual({ content: [] });
    await page.waitForFunction(() => window.host.sent.length > 0);
    expect(await actions(page)).toEqual([
      { name: 'book', context: { seat: '4C' } },
    ]);

    await page.evaluate(() => window.host.answerTools());
    const called = await app.evaluate(() =>
      window.a2uiProbe.app.callServerTool({
        name: 'book',
        arguments: { seat: '5D' },
      }),
    );
    expect(called).toEqual({
      content: [{ type: 'text', text: 'ran book' }],
      structuredContent: { ok: true },
    });
    expect(await page.evaluate(() => window.host.calls)).toMatchObject([
      { name: 'book', arguments: { seat: '5D' } },
    ]);
    expect(await actions(page)).toHaveLength(1);
    await page.close();
  });

  it('sends ui/message as a2ui.mcpAppMessage, and opens only http(s) links', async () => {
    const { page, app } = await start();
    await app.evaluate(() =>
      window.a2uiProbe.app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: 'window seat please' }],
      }),
    );
    await page.waitForFunction(() => window.host.sent.length > 0);
    expect(await actions(page)).toEqual([
      {
        name: 'a2ui.mcpAppMessage',
        context: {
          role: 'user',
          content: [{ type: 'text', text: 'window seat please' }],
        },
      },
    ]);
    expect(
      await app.evaluate(() =>
        window.a2uiProbe.app.openLink({ url: 'javascript:alert(1)' }),
      ),
    ).toEqual({ isError: true });
    await page.close();
  });

  it('syncs data.paths both ways without echo, writes model context, and refuses function calls', async () => {
    const { page, app } = await start();
    await app.waitForFunction(
      () =>
        window.a2uiProbe.seen.filter(
          (m) => m.method === 'ui/notifications/data-model-update',
        ).length === 2,
    );

    // the agent changes a bound value: the app hears it
    await page.evaluate(() =>
      window.host.surface.push([
        {
          version: '1.0',
          updateDataModel: { surfaceId: 's', path: '/party', value: 3 },
        },
      ]),
    );
    await app.waitForFunction(
      () =>
        window.a2uiProbe.seen.filter(
          (m) => m.method === 'ui/notifications/data-model-update',
        ).length === 3,
    );
    expect((await updates(app))[2]).toEqual({ key: 'party', value: 3 });

    // the app changes one, by subpath: the data model takes it, and nothing comes back
    await app.evaluate(() =>
      window.a2uiProbe.raw({
        method: 'ui/notifications/data-model-change',
        params: { key: 'seat', subpath: '/aisle', value: true },
      }),
    );
    await page.waitForFunction(
      () => window.host.read('/booking/seat/aisle') === true,
    );
    expect(
      await page.evaluate(() => window.host.read('/booking/seat')),
    ).toEqual({ code: '1A', aisle: true });

    // through a prototype, or to an unbound key: nothing
    await app.evaluate(() =>
      Promise.all([
        window.a2uiProbe.raw({
          method: 'ui/notifications/data-model-change',
          params: { key: 'seat', subpath: '/__proto__/x', value: 1 },
        }),
        window.a2uiProbe.raw({
          method: 'ui/notifications/data-model-change',
          params: { key: 'secret', value: 1 },
        }),
      ]),
    );

    await app.evaluate(() =>
      window.a2uiProbe.app.updateModelContext({
        structuredContent: { picked: '1A aisle' },
      }),
    );
    await page.waitForFunction(
      () => window.host.read('/context') !== undefined,
    );
    expect(await page.evaluate(() => window.host.read('/context'))).toEqual({
      picked: '1A aisle',
    });
    expect(
      await page.evaluate(() => window.host.read('/secret')),
    ).toBeUndefined();

    await app.evaluate(() =>
      window.a2uiProbe.raw({
        id: 'fn-1',
        method: 'ui/requests/function-call',
        params: { call: 'formatString', args: {} },
      }),
    );
    await app.waitForFunction(() =>
      window.a2uiProbe.seen.some((m) => m.id === 'fn-1'),
    );
    expect(
      await app.evaluate(
        () => window.a2uiProbe.seen.find((m) => m.id === 'fn-1')!.error!.code,
      ),
    ).toBe(-32601);

    // after all that, the app was sent no update it did not need: its own write never came back,
    // as a value or as the tool input made of the bound values; the agent's change went as both
    expect(await updates(app)).toHaveLength(3);
    expect(
      await app.evaluate(() =>
        window.a2uiProbe.seen
          .filter((m) => m.method === 'ui/notifications/tool-input')
          .map((m) => m.params.arguments),
      ),
    ).toEqual([
      { seat: { code: '1A', aisle: false }, party: 2 },
      { seat: { code: '1A', aisle: false }, party: 3 },
    ]);
    await page.close();
  });
});
