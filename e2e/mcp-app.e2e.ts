import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Frame, Page } from 'playwright';
import { createGateway } from '../libs/braid-gateway/src/index.js';
import { toNodeMiddleware } from '../libs/braid-gateway/src/node.js';
import { bundleModule, launch } from './harness.js';

/**
 * `<mcp-app>` in Chromium, hosting a view built with the official MCP Apps SDK, through the proxy a
 * real gateway serves on its sandbox origin.
 *
 * One server answers on two origins: the host page on `127.0.0.1`, the sandbox on `localhost`. A
 * third origin (`localhost` on another port) is an API the view may reach, and the same API on
 * `127.0.0.1` is one it may not.
 */

let browser: Browser;
let server: Server;
let api: Server;
let hostOrigin = '';
let sandboxOrigin = '';
let allowedApi = '';
let blockedApi = '';
const apiHits: string[] = [];

const listen = (target: Server) =>
  new Promise<number>((resolve) => target.listen(0, '::', () => resolve((target.address() as AddressInfo).port)));

const HOST_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>host</title></head><body>
<h1 id="host-secret">host only</h1>
<script type="module">
  import { defineMcpAppElement } from '/mcp-app.js';
  defineMcpAppElement();
  document.cookie = 'host-session=secret; path=/';
  localStorage.setItem('host-key', 'secret');
  const config = await (await fetch('/config.json')).json();
  window.calls = [];
  window.events = [];
  window.mount = (overrides = {}) => {
    const el = document.createElement('mcp-app');
    el.proxy = config.proxy;
    el.resource = { uri: 'ui://probe/view', html: config.html, meta: { csp: { connectDomains: [config.allowedApi] } } };
    el.tools = [
      { name: 'both', inputSchema: { type: 'object' } },
      { name: 'app-only', inputSchema: { type: 'object' }, _meta: { ui: { visibility: ['app'] } } },
      { name: 'model-only', inputSchema: { type: 'object' }, _meta: { ui: { visibility: ['model'] } } },
      { name: 'save-draft', inputSchema: { type: 'object' } },
    ];
    el.tool = { name: 'both', inputSchema: { type: 'object' } };
    el.handler = {
      callTool: async (params) => {
        calls.push(params);
        return { content: [{ type: 'text', text: 'ran ' + params.name }] };
      },
      openLink: (url) => events.push(['link', url]),
      message: (params) => events.push(['message', params]),
    };
    el.teardownTimeoutMs = 400;
    Object.assign(el, overrides);
    el.setAttribute('theme', 'dark');
    el.setAttribute('locale', 'fr-CA');
    el.style.width = '400px';
    for (const name of ['initialized', 'error', 'closed']) {
      el.addEventListener('mcp-app:' + name, (event) => events.push([name, event.detail ? String(event.detail) : null]));
    }
    document.body.append(el);
    el.toolResult = { content: [{ type: 'text', text: '42 degrees' }] };
    el.toolInput = { city: 'Lyon' };
    window.el = el;
    return el;
  };
  window.config = config;
  window.hostReady = true;
</script></body></html>`;

beforeAll(async () => {
  browser = await launch();
  const [hostModule, view] = await Promise.all([
    bundleModule('libs/core/src/mcp-app.ts'),
    bundleModule('e2e/mcp-app-view.runtime.ts'),
  ]);
  const viewHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><p>view</p><script type="module">${view.replaceAll('</script', '<\\/script')}</script></body></html>`;

  api = createServer((req, res) => {
    apiHits.push(`${req.headers.host?.startsWith('localhost') ? 'allowed' : 'blocked'} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }).end('api-ok');
  });
  const apiPort = await listen(api);
  allowedApi = `http://localhost:${apiPort}`;
  blockedApi = `http://127.0.0.1:${apiPort}`;

  let middleware: ReturnType<typeof toNodeMiddleware> | undefined;
  server = createServer((req, res) => {
    const host = req.headers.host ?? '';
    const onHost = host.startsWith('127.0.0.1');
    if (onHost && req.url === '/mcp-app.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(hostModule);
    if (onHost && req.url === '/config.json') {
      return void res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ proxy: `${sandboxOrigin}/__braid/sandbox`, html: viewHtml, allowedApi }));
    }
    if (onHost && req.url === '/rogue') {
      // a page that frames the proxy itself, next to a sibling that tries to connect to it first
      return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><body>
<iframe id="proxy" sandbox="allow-scripts" src="${sandboxOrigin}/__braid/sandbox"></iframe>
<script>
  window.answers = [];
  document.getElementById('proxy').addEventListener('load', () => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => window.answers.push(event.data);
    // posted by this page, which is the proxy's parent — but a sibling frame is what the test drives
    window.rogueConnect = (from) => {
      from.postMessage({ braid: 'braid:connect', v: 1 }, '*', [channel.port2]);
      return channel.port1;
    };
    window.proxyLoaded = true;
  });
</script></body>`);
    }
    middleware!(req, res, () => {
      if (onHost && (req.url === '/' || req.url === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(HOST_PAGE);
      } else res.writeHead(404).end();
    });
  });
  const port = await listen(server);
  hostOrigin = `http://127.0.0.1:${port}`;
  sandboxOrigin = `http://localhost:${port}`;
  middleware = toNodeMiddleware(
    createGateway({ mode: 'production', registry: [], sandbox: { origin: sandboxOrigin, hosts: [hostOrigin] } }),
  );
});

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  api?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  await new Promise((resolve) => api?.close(resolve));
});

async function hostPage(): Promise<Page> {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error('[page]', error.message));
  await page.goto(`${hostOrigin}/`);
  await page.waitForFunction(() => (window as unknown as { hostReady?: boolean }).hostReady === true);
  return page;
}

/**
 * The view's frame, once the view is connected and the host has seen its `initialized`. The view's
 * SDK counts itself connected as soon as it has sent `initialized`, a hop before the host has it;
 * a host closed in that gap rightly skips teardown, which made the teardown tests race.
 */
async function viewFrame(page: Page): Promise<Frame> {
  for (let i = 0; i < 150; i++) {
    for (const frame of page.frames()) {
      if (frame.url() !== 'about:srcdoc') continue;
      if (await frame.evaluate(() => (window as { probe?: { connected: boolean } }).probe?.connected === true).catch(() => false)) {
        await page.waitForFunction(() => (window as unknown as { events: unknown[][] }).events.some((e) => e[0] === 'initialized'));
        return frame;
      }
    }
    await page.waitForTimeout(100);
  }
  throw new Error('the view never connected');
}

const proxyFrame = (page: Page) => page.frames().find((frame) => frame.url().startsWith(`${sandboxOrigin}/__braid/sandbox`));

type Probe = {
  probe: {
    app: {
      getHostContext(): unknown;
      callServerTool(params: unknown): Promise<unknown>;
      readServerResource(params: unknown): Promise<unknown>;
      sendSizeChanged(params: unknown): Promise<void>;
      openLink(params: unknown): Promise<unknown>;
      sendMessage(params: unknown): Promise<unknown>;
    };
    raw: Array<{ method?: string; id?: unknown; hasResult: boolean }>;
    log: Array<[string, unknown]>;
    teardown: string;
  };
};

describe('<mcp-app> with the official MCP Apps SDK', () => {
  it('completes ui/initialize, with a presentation-only host context, then input before result', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const view = await viewFrame(page);
    await page.waitForFunction(() => (window as unknown as { events: unknown[][] }).events.some((e) => e[0] === 'initialized'));
    await view.waitForFunction(() => (window as unknown as Probe).probe.log.length >= 2);

    const context = await view.evaluate(() => (window as unknown as Probe).probe.app.getHostContext());
    expect(context).toEqual({
      theme: 'dark',
      locale: 'fr-CA',
      timeZone: expect.any(String),
      containerDimensions: { width: 400, maxHeight: 10_000 },
      displayMode: 'inline',
      availableDisplayModes: ['inline'],
      toolInfo: { tool: { name: 'both', inputSchema: { type: 'object' } } },
    });

    const log = await view.evaluate(() => (window as unknown as Probe).probe.log);
    expect(log).toEqual([
      ['tool-input', { arguments: { city: 'Lyon' } }],
      ['tool-result', { content: [{ type: 'text', text: '42 degrees' }] }],
    ]);

    // The first thing to reach the view is the answer to its ui/initialize; nothing came before it.
    const raw = await view.evaluate(() => (window as unknown as Probe).probe.raw);
    expect(raw[0]).toMatchObject({ hasResult: true });
    expect(raw.findIndex((message) => message.method === 'ui/notifications/tool-input')).toBeGreaterThan(0);
    expect(raw.filter((message) => message.method?.startsWith('ui/notifications/sandbox-'))).toEqual([]);
    await page.close();
  });

  it('sends nothing to a view that has not said it is initialized, however long it takes', async () => {
    const page = await hostPage();
    // the view's SDK gets the answer to its ui/initialize 300 ms late, so its initialized is that late too
    await page.evaluate(() => {
      const { config, mount } = window as unknown as { config: { html: string; allowedApi: string }; mount(o: unknown): void };
      mount({
        resource: {
          uri: 'ui://probe/view',
          html: '<script>window.holdInitializeResult = 300</script>' + config.html,
          meta: { csp: { connectDomains: [config.allowedApi] } },
        },
      });
    });
    const view = await viewFrame(page);
    await view.waitForFunction(() => (window as unknown as Probe).probe.log.length >= 2);

    const order = (await view.evaluate(() => (window as unknown as Probe).probe.raw)).map((message) =>
      message.hasResult ? '(initialize result)' : message.method,
    );
    const handed = order.indexOf('(initialize result handed to the SDK)');
    expect(order[0]).toBe('(initialize result)');
    expect(handed).toBeGreaterThan(0);
    // the host had input and result from the start; both waited for the view's initialized
    expect(order.indexOf('ui/notifications/tool-input')).toBeGreaterThan(handed);
    expect(order.indexOf('ui/notifications/tool-result')).toBeGreaterThan(order.indexOf('ui/notifications/tool-input'));
    await page.close();
  });

  it('leaves out a tool the view would refuse, rather than failing its initialize', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(o: unknown): void }).mount({ tool: { name: 'both', inputSchema: {} } }));
    const view = await viewFrame(page);
    await page.waitForFunction(() => (window as unknown as { events: unknown[][] }).events.some((e) => e[0] === 'initialized'));
    expect(await view.evaluate(() => (window as unknown as Probe).probe.app.getHostContext())).not.toHaveProperty('toolInfo');
    await page.close();
  });

  it('bridges sizing, tool calls, resources, links and messages — and refuses what it should', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const view = await viewFrame(page);
    const run = <T,>(source: string) => view.evaluate(source) as Promise<T>;

    await run(`window.probe.app.sendSizeChanged({ width: 380, height: 321 })`);
    await page.waitForFunction(() => (window as unknown as { el: HTMLElement }).el.style.height === '321px');

    expect(await run(`window.probe.app.callServerTool({ name: 'app-only', arguments: { q: 1 } })`)).toMatchObject({
      content: [{ type: 'text', text: 'ran app-only' }],
    });

    for (const name of ['model-only', 'not-listed']) {
      const refused = await run<string>(
        `window.probe.app.callServerTool({ name: ${JSON.stringify(name)} }).then(() => 'answered', (error) => String(error.message))`,
      );
      expect(refused).toContain('not available to this app');
    }
    expect(await page.evaluate(() => (window as unknown as { calls: unknown[] }).calls)).toEqual([
      { name: 'app-only', arguments: { q: 1 } },
    ]);

    const read = await run<string>(
      `window.probe.app.readServerResource({ uri: 'ui://elsewhere' }).then(() => 'answered', (error) => String(error.message))`,
    );
    expect(read).toContain('not available to this app');

    expect(await run(`window.probe.app.openLink({ url: 'javascript:alert(1)' })`)).toMatchObject({ isError: true });
    expect(await run(`window.probe.app.openLink({ url: 'https://example.com/docs' })`)).not.toMatchObject({ isError: true });
    await run(`window.probe.app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'book it' }] })`);

    const events = await page.evaluate(() => (window as unknown as { events: unknown[][] }).events);
    expect(events).toContainEqual(['link', 'https://example.com/docs']);
    expect(events).toContainEqual(['message', { role: 'user', content: [{ type: 'text', text: 'book it' }] }]);
    expect(events.filter((event) => event[0] === 'link')).toHaveLength(1);
    await page.close();
  });

  it('keeps the view out of the host: opaque, no DOM, cookies or storage, and only its declared network', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const view = await viewFrame(page);

    const reach = await view.evaluate(async ({ allowed, blocked }) => {
      const attempt = async (probe: () => unknown) => {
        try {
          return { ok: true, value: String(await probe()) };
        } catch {
          return { ok: false };
        }
      };
      const violations: string[] = [];
      document.addEventListener('securitypolicyviolation', (event) => violations.push(`${event.effectiveDirective} ${event.blockedURI}`));
      const result = {
        origin: self.origin,
        hostDom: await attempt(() => window.top!.document.getElementById('host-secret')!.textContent),
        proxyDom: await attempt(() => window.parent.document.title),
        cookie: await attempt(() => document.cookie),
        storage: await attempt(() => localStorage.getItem('host-key')),
        allowed: await attempt(async () => (await fetch(`${allowed}/data`)).text()),
        blocked: await attempt(async () => (await fetch(`${blocked}/data`)).text()),
      };
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { ...result, violations };
    }, { allowed: allowedApi, blocked: blockedApi });

    expect(reach.origin).toBe('null');
    expect(reach.hostDom.ok).toBe(false);
    expect(reach.proxyDom.ok).toBe(false);
    expect(reach.cookie.ok).toBe(false);
    expect(reach.storage.ok).toBe(false);
    expect(reach.allowed).toEqual({ ok: true, value: 'api-ok' });
    expect(reach.blocked.ok).toBe(false);
    // blocked by the resource's policy, not by anything else
    expect(reach.violations).toEqual([`connect-src ${blockedApi}/data`]);

    const sandboxes = await page.evaluate(() => {
      const outer = (window as unknown as { el: HTMLElement }).el.shadowRoot!.querySelector('iframe')!;
      return { outer: outer.getAttribute('sandbox'), src: outer.src };
    });
    expect(sandboxes.outer).not.toContain('allow-same-origin');
    const inner = await proxyFrame(page)!.evaluate(() => document.querySelector('iframe')!.getAttribute('sandbox'));
    expect(inner).toBe('allow-scripts');
    await page.close();
  });

  it('ignores messages from any window but the ones it is wired to', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const view = await viewFrame(page);

    // A frame of the host's own, forging a tool call at the host window: the host listens on its port only.
    await page.evaluate(() => {
      const forger = document.createElement('iframe');
      forger.srcdoc = `<script>parent.postMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'app-only' } }, '*')</script>`;
      document.body.append(forger);
    });
    // The host page posting a second resource and a second port straight at the proxy window.
    await page.evaluate(() => {
      const outer = (window as unknown as { el: HTMLElement }).el.shadowRoot!.querySelector('iframe')!;
      outer.contentWindow!.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: { html: '<p id=evil>x</p>', policy: "default-src 'none'" } },
        '*',
      );
      outer.contentWindow!.postMessage({ braid: 'braid:connect', v: 1 }, '*', [new MessageChannel().port2]);
    });
    // The view itself asking the proxy for a new resource.
    await view.evaluate(() =>
      window.parent.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: { html: '<p id=evil>x</p>', policy: "default-src 'none'" } },
        '*',
      ),
    );
    await page.waitForTimeout(300);

    expect(await page.evaluate(() => (window as unknown as { calls: unknown[] }).calls)).toEqual([]);
    expect(await proxyFrame(page)!.evaluate(() => document.querySelectorAll('iframe').length)).toBe(1);
    expect(await view.evaluate(() => document.body.textContent)).toContain('view');
    // and the real channel still works
    expect(await view.evaluate(() => (window as unknown as Probe).probe.app.callServerTool({ name: 'both' }))).toMatchObject({
      content: [{ text: 'ran both' }],
    });
    await page.close();
  });

  it('accepts a connection only from its parent, before any handshake', async () => {
    const page = await browser.newPage();
    await page.goto(`${hostOrigin}/rogue`);
    await page.waitForFunction(() => (window as unknown as { proxyLoaded?: boolean }).proxyLoaded === true);
    // a sibling window offers the proxy a port: the proxy only takes one from window.parent
    await page.evaluate(() => {
      const sibling = document.createElement('iframe');
      document.body.append(sibling);
      const proxy = (document.getElementById('proxy') as HTMLIFrameElement).contentWindow!;
      const channel = new MessageChannel();
      channel.port1.onmessage = (event) => (window as unknown as { answers: unknown[] }).answers.push(event.data);
      // a function made in the sibling's realm, so the message's source is the sibling's window
      const inSibling = sibling.contentWindow as unknown as { eval(source: string): (target: Window, port: MessagePort) => void };
      inSibling.eval('(proxy, port) => proxy.postMessage({ braid: "braid:connect", v: 1 }, "*", [port])')(proxy, channel.port2);
    });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { answers: unknown[] }).answers)).toEqual([]);

    // its parent can
    await page.evaluate(() =>
      (window as unknown as { rogueConnect(target: Window): void }).rogueConnect(
        (document.getElementById('proxy') as HTMLIFrameElement).contentWindow!,
      ),
    );
    await page.waitForFunction(() => (window as unknown as { answers: unknown[] }).answers.length === 1);
    expect(await page.evaluate(() => (window as unknown as { answers: unknown[] }).answers)).toEqual([
      { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} },
    ]);
    await page.close();
  });

  it('mounts the first resource it is given, and no other', async () => {
    const page = await browser.newPage();
    await page.goto(`${hostOrigin}/rogue`);
    await page.waitForFunction(() => (window as unknown as { proxyLoaded?: boolean }).proxyLoaded === true);
    // this page is the proxy's parent, so it holds the port: it sends two resources down it
    await page.evaluate(() => {
      const w = window as unknown as { rogueConnect(target: Window): MessagePort; answers: unknown[] };
      const port = w.rogueConnect((document.getElementById('proxy') as HTMLIFrameElement).contentWindow!);
      const app = (name: string) =>
        `<script>parent.postMessage({ jsonrpc: '2.0', method: ${JSON.stringify(name)} }, '*')</script>`;
      for (const name of ['first', 'second']) {
        port.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/sandbox-resource-ready',
          params: { html: app(name), policy: "default-src 'none'; script-src 'unsafe-inline'", allow: '' },
        });
      }
    });
    await page.waitForFunction(() => (window as unknown as { answers: unknown[] }).answers.length >= 2);
    await page.waitForTimeout(300);

    expect(await page.evaluate(() => (window as unknown as { answers: unknown[] }).answers)).toEqual([
      { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} },
      { jsonrpc: '2.0', method: 'first' },
    ]);
    expect(await proxyFrame(page)!.evaluate(() => document.querySelectorAll('iframe').length)).toBe(1);
    await page.close();
  });

  it.each([
    ['a comment closed early before the doctype', '<!--><SCRIPT>--><!doctype html><p>x</p>'],
    ['a comment run together with markup', '<!-- a --><SCRIPT><!-- --><!doctype html><p>x</p>'],
    ['a no-break space before the doctype', '\u00a0<!doctype html><SCRIPT>'],
    ['a byte order mark before the doctype', '\ufeff<!doctype html><SCRIPT>'],
    ['no doctype at all', '<SCRIPT><p>x</p>'],
  ])('holds the policy against %s', async (label, shape) => {
    const page = await hostPage();
    const tag = label.replace(/\W+/g, '-');
    const script = `<script>fetch(${JSON.stringify(`${allowedApi}/ran-${tag}`)});fetch(${JSON.stringify(`${blockedApi}/leak-${tag}`)});new Image().src=${JSON.stringify(`${blockedApi}/img-${tag}`)};</script>`;
    await page.evaluate(
      ({ html, allowed }) =>
        (window as unknown as { mount(overrides: object): void }).mount({
          resource: { uri: 'ui://probe/hostile', html, meta: { csp: { connectDomains: [allowed] } } },
        }),
      { html: shape.replace('<SCRIPT>', script), allowed: allowedApi },
    );
    await expect.poll(() => apiHits.includes(`allowed /ran-${tag}`), { timeout: 5000 }).toBe(true);
    await page.waitForTimeout(200);
    expect(apiHits.filter((hit) => hit.includes(tag) && hit.startsWith('blocked'))).toEqual([]);
    await page.close();
  });

  it('removes a view that navigates away from its resource', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const view = await viewFrame(page);
    await view.evaluate((target) => {
      location.href = target;
    }, `${allowedApi}/elsewhere`);
    await page.waitForFunction(() => (window as unknown as { events: unknown[][] }).events.some((e) => e[0] === 'error'));
    const events = await page.evaluate(() => (window as unknown as { events: unknown[][] }).events);
    expect(String(events.find((event) => event[0] === 'error')![1])).toContain('navigated away');
    expect(await page.evaluate(() => (window as unknown as { el: HTMLElement }).el.shadowRoot!.querySelector('iframe'))).toBeNull();
    await page.close();
  });
});

describe('teardown', () => {
  it('close() lets the view save before it goes, then removes it', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    await viewFrame(page);
    await page.evaluate(() => (window as unknown as { el: { close(): Promise<void> } }).el.close());

    expect(await page.evaluate(() => (window as unknown as { calls: Array<{ name: string }> }).calls.map((call) => call.name))).toEqual([
      'save-draft',
    ]);
    expect(await page.evaluate(() => document.querySelector('mcp-app'))).toBeNull();
    expect(await page.evaluate(() => (window as unknown as { events: unknown[][] }).events.at(-1))).toEqual(['closed', null]);
    expect(page.frames().some((frame) => frame.url().startsWith(sandboxOrigin))).toBe(false);
    await page.close();
  });

  it('close() waits no longer than its bound for a view that never answers', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    const view = await viewFrame(page);
    await view.evaluate(() => ((window as unknown as Probe).probe.teardown = 'hang'));

    const elapsed = await page.evaluate(async () => {
      const started = performance.now();
      await (window as unknown as { el: { close(): Promise<void> } }).el.close();
      return performance.now() - started;
    });
    expect(elapsed).toBeGreaterThanOrEqual(350);
    expect(elapsed).toBeLessThan(1500);
    expect(await page.evaluate(() => document.querySelector('mcp-app'))).toBeNull();
    await page.close();
  });

  it('removing the element frees the frame at once', async () => {
    const page = await hostPage();
    await page.evaluate(() => (window as unknown as { mount(): void }).mount());
    await viewFrame(page);
    await page.evaluate(() => (window as unknown as { el: HTMLElement }).el.remove());
    expect(await page.evaluate(() => (window as unknown as { events: unknown[][] }).events.at(-1))).toEqual(['closed', null]);
    expect(page.frames().some((frame) => frame.url().startsWith(sandboxOrigin))).toBe(false);
    await page.close();
  });
});
