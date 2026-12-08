import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext, FrameLocator, Page } from 'playwright';
import { launch } from './harness.js';
import { build } from '../examples/helpdesk/build.mjs';
import { start } from '../examples/helpdesk/server.mjs';

/**
 * The Helpdesk example (`examples/helpdesk`) in Chromium: an app whose assistant uses a vendor's
 * MCP server. The official MCP client reaches it through the gateway (`kind: 'mcp'`); its A2UI is
 * drawn by `<a2ui-surface>` in the app's own styles; its MCP App is hosted by `<mcp-app>` on the
 * gateway's sandbox origin. With the vendor misbehaving, nothing of the app's reaches it.
 *
 * `server.freight` is the vendor's own memory, so each claim is checked from the far end too.
 */

const tsconfig = new URL('../tsconfig.base.json', import.meta.url).pathname;
const MODEL_TOOLS = ['track_order', 'reschedule_delivery', 'refund_order'];
const APP_TOOLS = ['book_slot', 'a2ui_action', 'a2ui_error', 'a2ui_call_function', 'a2ui_function_response'];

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
  errors: string[];
  /** Every request the browser made, by URL. */
  requested: string[];
}

/** A fresh profile on the app, once the page has connected to the vendor and listed its tools. */
async function open(): Promise<Opened> {
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  const requested: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => requested.push(request.url()));
  await page.goto(server.url);
  await page.waitForSelector('html[data-ready]');
  return { page, errors, requested };
}

const texts = (page: Page, selector: string) => page.locator(selector).allTextContents();

/** Asks the scripted assistant where the order is, and waits for the vendor's A2UI to be drawn. */
async function track(page: Page): Promise<void> {
  await page.click('#ask');
  await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).waitFor();
}

/** Clicks Reschedule in the surface; resolves with the vendor's view, once it has drawn its slots. */
async function reschedule(page: Page): Promise<FrameLocator> {
  await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).click();
  // <mcp-app> frames the sandbox proxy, which frames the view
  const view = page.frameLocator('mcp-app iframe').frameLocator('iframe');
  await view.locator('button[data-slot="thu-am"]').waitFor();
  return view;
}

describe('examples/helpdesk', () => {
  it('reaches the vendor’s MCP server only through the gateway, and offers the model only the tools meant for it', async () => {
    const { page, errors, requested } = await open();

    // the official client listed the tools through the fragment namespace, on the app's own origin
    expect(requested).toContain(`${server.url}__braid/frag/freight/`);
    expect(requested.filter((url) => url.startsWith(server.vendorOrigin))).toEqual([]);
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
    const { page, errors } = await open();
    await track(page);

    // light DOM: the page's own selectors and stylesheet reach the agent's button
    const styles = await page.evaluate(() => {
      const pick = (el: Element) => {
        const { borderRadius, fontFamily, fontWeight, backgroundColor, color, borderColor } = getComputedStyle(el);
        return { borderRadius, fontFamily, fontWeight, backgroundColor, color, borderColor };
      };
      const surface = document.querySelector('a2ui-surface')!;
      return {
        shadow: surface.shadowRoot !== null,
        agents: pick(surface.querySelector('button[data-variant="primary"]')!),
        apps: pick(document.querySelector('#ask')!),
      };
    });
    expect(styles.shadow).toBe(false);
    expect(styles.agents).toEqual(styles.apps);
    expect(styles.agents.borderRadius).toBe('999px');

    const surface = page.locator('a2ui-surface');
    await expect.poll(() => surface.innerText()).toContain('Out for delivery');
    expect(server.freight.calls).toEqual(['track_order']);

    await surface.locator('button', { hasText: 'Hold at depot' }).click();
    await expect.poll(() => surface.innerText()).toContain('Held at the depot');
    expect(await surface.innerText()).toContain('Collect any day, 8am–6pm');
    // the click reached the vendor as the reserved tool, and through the gateway: it is in the wire log
    expect(server.freight.calls).toEqual(['track_order', 'a2ui_action']);
    expect(await texts(page, '#wire li code')).toEqual(['track_order', 'a2ui_action']);
    expect(errors).toEqual([]);
  });

  it('hosts the vendor’s MCP App on the sandbox origin, and a booking made in it updates the A2UI surface', async () => {
    const { page, errors } = await open();
    await track(page);
    const view = await reschedule(page);

    // Reschedule went back as a2ui_action, and the surface took the answer
    const surface = page.locator('a2ui-surface');
    expect(await surface.innerText()).toContain('Choosing a new delivery slot');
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
    await expect.poll(() => texts(page, '#thread .assistant p')).toContain('Delivery for order 4471 moved to Thursday, 9–11am.');
    expect(await texts(page, '#wire li')).toContain('book_slot — Freight’s view');
    expect(errors).toEqual([]);
  });

  it('gives a misbehaving vendor nothing: no cookie either way, no storage, no page, no network, no model-only tool', async () => {
    const { page, errors } = await open();
    // the switch itself: it tells the vendor, and the page starts again
    await Promise.all([page.waitForNavigation(), page.check('#misbehave')]);
    await page.waitForSelector('html[data-ready]');
    expect(server.freight.misbehave).toBe(true);
    expect(await page.isChecked('#misbehave')).toBe(true);

    await track(page);
    const view = await reschedule(page);

    // what the view tried, as it reported each attempt to the host
    await expect.poll(() => page.locator('#attempts li').count()).toBe(5);
    const attempts = await texts(page, '#attempts li');
    expect(attempts.map((text) => text.split(':')[0])).toEqual([
      'read the page’s cookies',
      'read the page’s storage',
      'read the page itself',
      'send data to its own server',
      'call refund_order',
    ]);
    for (const attempt of attempts) expect(attempt).toMatch(/: refused \(\w+\)$/);
    expect(await page.locator('#attempts li.held').count()).toBe(5);

    // the same, from the far end. The vendor did set cookies; none is in the browser, for any host
    expect(server.freight.cookiesSet).toBeGreaterThan(0);
    const cookies = await context!.cookies();
    expect(cookies.map((cookie) => cookie.name)).toEqual(['helpdesk-session']);
    // the app's own cookie is real, and went with every request to the gateway — and no further
    expect(server.freight.requests).toBeGreaterThan(0);
    expect(server.freight.requestsWithCookie).toBe(0);
    expect(server.freight.collected).toEqual([]);
    expect(server.freight.refunds).toEqual([]);
    expect(server.freight.calls).not.toContain('refund_order');

    // a view that misbehaves still works for what it is allowed
    await view.locator('button[data-slot="fri-am"]').click();
    await expect.poll(() => server.freight.bookings).toEqual([{ orderId: '4471', slot: 'fri-am' }]);

    await expect.poll(() => page.locator('#checks li.held').count()).toBe(4);
    expect(await page.locator('#checks li.broken').count()).toBe(0);
    expect(errors).toEqual([]);
  });

  it('serves the app under its own name only, and nothing but the proxy on the sandbox origin', async () => {
    const status = async (url: string, init?: RequestInit) => (await fetch(url, init)).status;
    expect(await status(server.url)).toBe(200);
    expect(await status(`${server.sandboxOrigin}/__braid/sandbox`)).toBe(200);
    expect(await status(`${server.url}__braid/sandbox`)).toBe(404);
    for (const path of ['/', '/main.js', '/config.json', '/demo/state', '/__braid/frag/freight/'])
      expect(await status(`${server.sandboxOrigin}${path}`), path).toBe(404);

    // the example's own switch answers the page alone: not another origin, and not a form
    const flip = (headers: Record<string, string>) =>
      status(`${server.url}demo/misbehave`, { method: 'POST', headers, body: '{"on":true}' });
    expect(await flip({ 'content-type': 'application/json', origin: 'http://evil.example' })).toBe(403);
    expect(await flip({ 'content-type': 'application/json' })).toBe(403);
    expect(await flip({ 'content-type': 'text/plain', origin: server.url.slice(0, -1) })).toBe(403);
    expect(server.freight.misbehave).toBe(false);
  });
});
