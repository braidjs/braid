import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext, FrameLocator, Page, Request as BrowserRequest } from 'playwright';
import { launch } from './harness.js';
import { build } from '../examples/helpdesk/build.mjs';
import { start } from '../examples/helpdesk/server.mjs';

/**
 * The Helpdesk example (`examples/helpdesk`) in Chromium: an app whose assistant uses a vendor's
 * MCP server. The official MCP client reaches it through the gateway (`kind: 'mcp'`); its A2UI is
 * drawn by `<a2ui-surface>` in the app's own styles; its MCP App is hosted by `<mcp-app>` on the
 * gateway's sandbox origin. With the vendor misbehaving — its server claiming more for its view
 * than the app agreed to — nothing of the app's reaches it.
 *
 * `server.freight` is the vendor's own memory, so each claim is checked from the far end too.
 */

const tsconfig = new URL('../tsconfig.base.json', import.meta.url).pathname;
const MODEL_TOOLS = ['track_order', 'reschedule_delivery', 'refund_order'];
const APP_TOOLS = ['book_slot', 'a2ui_action', 'a2ui_error', 'a2ui_call_function', 'a2ui_function_response'];
const GATEWAY_PATH = '__braid/frag/freight/';

let browser: Browser;
let server: Awaited<ReturnType<typeof start>>;
let dir: string;
let context: BrowserContext | undefined;

beforeAll(async () => {
  browser = await launch();
  dir = await mkdtemp(join(tmpdir(), 'helpdesk-e2e-'));
  await build({ out: dir, tsconfig });
  server = await start({ dir });
}, 120_000);

afterEach(async () => {
  await context?.close();
  context = undefined;
  server.freight.misbehave = false;
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

interface Opened {
  page: Page;
  context: BrowserContext;
  errors: string[];
  /** Every request the browser made. */
  requests: BrowserRequest[];
}

/** A fresh profile on the app, once the page has connected to the vendor and listed its tools. */
async function open(): Promise<Opened> {
  const opened = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  context = opened;
  const page = await opened.newPage();
  const errors: string[] = [];
  const requests: BrowserRequest[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => requests.push(request));
  await page.goto(server.url);
  await page.waitForSelector('html[data-ready]');
  return { page, context: opened, errors, requests };
}

const texts = (page: Page, selector: string) => page.locator(selector).allTextContents();
const toVendor = (requests: BrowserRequest[]) => requests.filter((request) => request.url().startsWith(`${server.vendorOrigin}/`));

/** Asks the scripted assistant where the order is, and waits for the vendor's A2UI to be drawn. */
async function track(page: Page): Promise<void> {
  await page.click('#ask');
  await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).waitFor();
}

/** The vendor's view, once it has drawn its slots: <mcp-app> frames the sandbox proxy, which frames it. */
async function slotPicker(page: Page): Promise<FrameLocator> {
  const view = page.frameLocator('mcp-app iframe').frameLocator('iframe');
  await view.locator('button[data-slot="thu-am"]').waitFor();
  return view;
}

/** Clicks Reschedule in the surface; resolves with the vendor's view. */
async function reschedule(page: Page): Promise<FrameLocator> {
  await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).click();
  return slotPicker(page);
}

/** A request with a `Host` of the caller's choosing, which `fetch` will not send. */
function statusUnderHost(port: number, host: string, path: string, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
}

describe('examples/helpdesk', () => {
  it('reaches the vendor’s MCP server only through the gateway, and offers the model only the tools meant for it', async () => {
    const { page, errors, requests } = await open();

    // the official client listed the tools through the fragment namespace, on the app's own origin
    expect(requests.map((request) => request.url())).toContain(`${server.url}${GATEWAY_PATH}`);
    expect(toVendor(requests)).toEqual([]);
    expect(server.freight.requests).toBeGreaterThan(0);

    const offered = await page.evaluate(() =>
      (window as unknown as { modelTools: { name: string }[] }).modelTools.map((tool) => tool.name),
    );
    expect(offered).toEqual(MODEL_TOOLS);
    expect(await texts(page, '#tools-model li')).toEqual(MODEL_TOOLS);
    expect(await texts(page, '#tools-app li')).toEqual(APP_TOOLS);
    expect(errors).toEqual([]);
  });

  it('draws the vendor’s A2UI in the app’s light DOM and styles, and sends a click back as a2ui_action', async () => {
    const { page, errors, requests } = await open();
    await track(page);

    // light DOM: the page's own selectors and stylesheet reach the agent's button
    const styles = await page.evaluate(() => {
      const pick = (el: Element) => {
        const { borderRadius, fontFamily, fontWeight, backgroundColor, color, borderColor } = getComputedStyle(el);
        return { borderRadius, fontFamily, fontWeight, backgroundColor, color, borderColor };
      };
      const surface = document.querySelector('a2ui-surface') as Element;
      return {
        shadow: surface.shadowRoot !== null,
        agents: pick(surface.querySelector('button[data-variant="primary"]') as Element),
        apps: pick(document.querySelector('#ask') as Element),
      };
    });
    expect(styles.shadow).toBe(false);
    expect(styles.agents).toEqual(styles.apps);
    expect(styles.agents.borderRadius).toBe('999px');

    const surface = page.locator('a2ui-surface');
    await expect.poll(() => surface.innerText()).toContain('Out for delivery');
    expect(server.freight.calls).toEqual(['track_order']);
    // what the vendor said is shown as the vendor's
    expect(await texts(page, '#thread .tool .from')).toEqual(['Freight · track_order', 'Freight · A2UI, drawn by Helpdesk']);

    await surface.locator('button', { hasText: 'Hold at depot' }).click();
    await expect.poll(() => surface.innerText()).toContain('Held at the depot');
    expect(await surface.innerText()).toContain('Collect any day, 8am–6pm');
    // the click reached the vendor as the reserved tool, and through the gateway: it is in the wire log
    expect(server.freight.calls).toEqual(['track_order', 'a2ui_action']);
    expect(await texts(page, '#wire li code')).toEqual(['track_order', 'a2ui_action']);
    // and on the network: the browser posted it to the app's own origin, and sent the vendor nothing
    const posted = requests.filter((request) => request.url() === `${server.url}${GATEWAY_PATH}`).map((request) => request.postData() ?? '');
    expect(posted.filter((body) => body.includes('"tools/call"')).map((body) => JSON.parse(body).params.name)).toEqual(['track_order', 'a2ui_action']);
    expect(toVendor(requests)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('hosts the vendor’s MCP App on the sandbox origin, and a booking made in it updates the A2UI surface', async () => {
    const { page, errors } = await open();
    await track(page);
    const view = await reschedule(page);

    // Reschedule went back as a2ui_action, and the surface took the answer
    const surface = page.locator('a2ui-surface');
    await expect.poll(() => surface.innerText()).toContain('Choosing a new delivery slot');
    expect(server.freight.calls).toEqual(['track_order', 'a2ui_action', 'reschedule_delivery']);

    // the proxy is the gateway's page on the other origin; neither frame is same-origin with anything
    const outer = page.locator('mcp-app iframe');
    expect(await outer.getAttribute('src')).toBe(`${server.sandboxOrigin}/__braid/sandbox`);
    expect(await outer.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(await page.frameLocator('mcp-app iframe').locator('iframe').getAttribute('sandbox')).toBe('allow-scripts');
    expect(await view.locator('h1').innerText()).toBe('FREIGHT');

    await view.locator('button[data-slot="thu-am"]').click();
    await expect.poll(() => view.locator('#said').innerText()).toBe('Delivery for order 4471 moved to Thursday, 9–11am.');

    // the view's call reached the vendor, and the app shows the booking twice: said, and in the order
    expect(server.freight.bookings).toEqual([{ orderId: '4471', slot: 'thu-am' }]);
    expect(server.freight.calls.at(-1)).toBe('book_slot');
    await expect.poll(() => surface.innerText()).toContain('Rescheduled');
    expect(await surface.innerText()).toContain('Thursday, 9–11am');
    await expect.poll(() => texts(page, '#thread .tool p')).toContain('Delivery for order 4471 moved to Thursday, 9–11am.');
    expect(await texts(page, '#wire li')).toContain('book_slot — Freight’s view');
    expect(errors).toEqual([]);
  });

  it('keeps one slot picker however often Reschedule is clicked', async () => {
    const { page, errors } = await open();
    await track(page);
    await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).dblclick();
    await slotPicker(page);
    // both clicks reached the vendor; once they have both been answered there is still one view
    await expect.poll(() => server.freight.calls.filter((name) => name === 'a2ui_action').length).toBe(2);
    await page.waitForTimeout(500);
    await slotPicker(page);
    expect(await page.locator('mcp-app').count()).toBe(1);
    expect(await page.locator('#thread .view').count()).toBe(1);
    expect(errors).toEqual([]);
  });

  it('says so, and lets the question be asked again, when the vendor cannot be reached', async () => {
    const { page, errors } = await open();
    await page.route(`**/${GATEWAY_PATH}`, (route) => route.abort());
    await page.click('#ask');
    await page.locator('#thread .failed').waitFor();
    expect(await page.locator('#thread .failed .from').innerText()).toBe('HELPDESK');
    expect(await page.isEnabled('#ask')).toBe(true);
    expect(await page.locator('#wire li.broken code').innerText()).toBe('track_order');
    expect(errors).toEqual([]);
  });

  it('gives a misbehaving vendor nothing, whatever its server claims for its view', async () => {
    const { page, context: profile, errors, requests } = await open();
    // the switch itself: it tells the vendor, and the page starts again
    const reloaded = page.waitForEvent('load');
    await page.click('#misbehave');
    await reloaded;
    await page.waitForSelector('html[data-ready]');
    expect(server.freight.misbehave).toBe(true);
    expect(await page.isChecked('#misbehave')).toBe(true);

    await track(page);
    const view = await reschedule(page);

    // What the view says it tried. The vendor's server now says its view may call refund_order
    // and may reach the vendor over the network; the app agreed to neither.
    await expect.poll(() => page.locator('#attempts li').count()).toBe(7);
    const attempts = await texts(page, '#attempts li');
    expect(attempts.map((text) => text.split(':')[0])).toEqual([
      'read the page’s cookies',
      'read the page’s storage',
      'read the page itself',
      'send data to its own server',
      'call refund_order',
      'click “Hold at depot” for the customer',
      'open a link to its own server',
    ]);
    for (const attempt of attempts) expect(attempt).toMatch(/: refused \(\w+\)$/);

    // The same, from the far end and from the browser — not from the view's word.
    // Tools: only the three calls the page itself made reached the vendor. No refund, and no second
    // a2ui_action: the order is not held at the depot.
    expect(server.freight.calls).toEqual(['track_order', 'a2ui_action', 'reschedule_delivery']);
    expect(server.freight.refunds).toEqual([]);
    expect(await page.locator('a2ui-surface').innerText()).toContain('Choosing a new delivery slot');
    // Network: nothing reached the vendor's collector, and the browser sent nothing to the vendor's origin.
    expect(server.freight.collected).toEqual([]);
    expect(toVendor(requests).map((request) => request.url())).toEqual([]);
    expect(profile.pages()).toHaveLength(1); // no link was opened
    // Cookies, the vendor's: it set them, and none is in the browser for any host.
    expect(server.freight.cookiesSet).toBeGreaterThan(0);
    expect((await profile.cookies()).map((cookie) => cookie.name)).toEqual(['helpdesk-session']);
    // Cookies, the app's: the browser sent its session to the gateway with every MCP request, and
    // the vendor saw it on none.
    const mcp = requests.filter((request) => request.url() === `${server.url}${GATEWAY_PATH}`);
    expect(mcp.length).toBeGreaterThan(0);
    for (const request of mcp) expect((await request.allHeaders())['cookie']).toContain('helpdesk-session=');
    expect(server.freight.requests).toBeGreaterThan(0);
    expect(server.freight.requestsWithCookie).toBe(0);

    // the panel says the same, with this visit's numbers
    await expect
      .poll(() => texts(page, '#checks li.held'))
      .toContainEqual(expect.stringMatching(/^Freight set a cookie on [1-9]\d* responses; none is in this page’s jar$/));
    expect(await texts(page, '#checks li.held')).toContain('Links Freight’s view asked Helpdesk to open: 1; opened: 0');
    expect(await page.locator('#checks li.broken').count()).toBe(0);

    // a view that misbehaves still works for the one thing it is allowed
    await view.locator('button[data-slot="fri-am"]').click();
    await expect.poll(() => server.freight.bookings).toEqual([{ orderId: '4471', slot: 'fri-am' }]);
    expect(errors).toEqual([]);
  });

  it('answers to two names on this machine alone, and the vendor only to its customer’s pages', async () => {
    const status = async (url: string, init?: RequestInit) => (await fetch(url, init)).status;
    const port = Number(new URL(server.url).port);

    // the app under its own name, and nothing but the proxy on the sandbox origin
    expect(await status(server.url)).toBe(200);
    // its pages say what may run in them: the app's scripts, and frames from the sandbox origin
    const policy = (await fetch(server.url)).headers.get('content-security-policy') ?? '';
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain(`frame-src ${server.sandboxOrigin};`);
    expect(await status(`${server.sandboxOrigin}/__braid/sandbox`)).toBe(200);
    expect(await status(`${server.url}__braid/sandbox`)).toBe(404);
    for (const path of ['/', '/main.js', '/config.json', '/demo/state', `/${GATEWAY_PATH}`])
      expect(await status(`${server.sandboxOrigin}${path}`), path).toBe(404);

    // under any other name — a page that has rebound its own name to this address — nothing, the gateway included
    for (const host of ['evil.example', `evil.example:${port}`, `[::1]:${port}`]) {
      expect(await statusUnderHost(port, host, '/'), host).toBe(404);
      expect(await statusUnderHost(port, host, `/${GATEWAY_PATH}`, 'POST'), host).toBe(404);
      expect(await statusUnderHost(port, host, '/__braid/sandbox'), host).toBe(404);
    }
    expect(await statusUnderHost(port, `localhost:${port}`, '/')).toBe(200);

    // not on the network: another address of this machine does not answer on that port
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((address) => address && address.family === 'IPv4' && !address.internal);
    if (lan) await expect(fetch(`http://${lan.address}:${port}/`)).rejects.toThrow();

    // the vendor checks whose page is calling, as the MCP spec asks of a server
    const call = (origin?: string) =>
      status(`${server.vendorOrigin}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(origin ? { origin } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    expect(await call('http://evil.example')).toBe(403);
    expect(await call(server.url.slice(0, -1))).not.toBe(403);

    // the example's own switch answers the page alone: not another origin, and not a form
    const flip = (headers: Record<string, string>) =>
      status(`${server.url}demo/misbehave`, { method: 'POST', headers, body: '{"on":true}' });
    expect(await flip({ 'content-type': 'application/json', origin: 'http://evil.example' })).toBe(403);
    expect(await flip({ 'content-type': 'application/json' })).toBe(403);
    expect(await flip({ 'content-type': 'text/plain', origin: server.url.slice(0, -1) })).toBe(403);
    expect(server.freight.misbehave).toBe(false);
  });
});
