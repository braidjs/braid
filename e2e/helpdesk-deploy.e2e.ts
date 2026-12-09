import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';
import { launch } from './harness.js';
import { build } from '../examples/helpdesk/build.mjs';
import { start } from '../examples/helpdesk/deploy/serve.mjs';

/**
 * Helpdesk as deployed (`examples/helpdesk/deploy/serve.mjs`): many visitors, each with a Freight of
 * their own, on two public names. Runs against a local copy, or against the live deployment when
 * `HELPDESK_LIVE_URL` and `HELPDESK_LIVE_SANDBOX` are set:
 *
 *   HELPDESK_LIVE_URL=https://… HELPDESK_LIVE_SANDBOX=https://… npx vitest run --config e2e/vitest.config.mts helpdesk-deploy
 */

const LIVE = process.env.HELPDESK_LIVE_URL;
const LIVE_SANDBOX = process.env.HELPDESK_LIVE_SANDBOX;
const tsconfig = new URL('../tsconfig.base.json', import.meta.url).pathname;

let browser: Browser;
let dir: string | undefined;
let server: Awaited<ReturnType<typeof start>> | undefined;
let appUrl: string;
let sandboxOrigin: string;
const contexts: BrowserContext[] = [];

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  browser = await launch();
  if (LIVE && LIVE_SANDBOX) {
    appUrl = LIVE.endsWith('/') ? LIVE : `${LIVE}/`;
    sandboxOrigin = new URL(LIVE_SANDBOX).origin;
    return;
  }
  dir = await mkdtemp(join(tmpdir(), 'helpdesk-deploy-e2e-'));
  await build({ out: dir, tsconfig });
  const port = await freePort();
  appUrl = `http://localhost:${port}/`;
  sandboxOrigin = `http://127.0.0.1:${port}`;
  server = await start({ dir, port, hostOrigin: appUrl.slice(0, -1), sandboxOrigin });
}, 120_000);

afterAll(async () => {
  for (const context of contexts) await context.close();
  await browser?.close();
  await server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A visitor: a fresh profile on the app, once the page has listed the vendor's tools. */
async function visit(): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  contexts.push(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(appUrl);
  await page.waitForSelector('html[data-ready]', { timeout: 60_000 });
  return { page, errors };
}

/** What this visitor's Freight saw, asked from the visitor's own page. */
const seen = (page: Page) =>
  page.evaluate(async () => (await fetch('/demo/state')).json()) as Promise<{
    misbehave: boolean;
    bookings: unknown[];
    calls: string[];
  }>;

async function track(page: Page): Promise<void> {
  await page.click('#ask');
  await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).waitFor({ timeout: 30_000 });
}

async function book(page: Page, slot: string): Promise<void> {
  await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).click();
  const view = page.frameLocator('mcp-app iframe').frameLocator('iframe');
  await view.locator(`button[data-slot="${slot}"]`).click({ timeout: 30_000 });
  await expect.poll(() => page.locator('a2ui-surface').innerText(), { timeout: 15_000 }).toContain('Rescheduled');
}

describe(`Helpdesk, deployed (${LIVE ? 'live' : 'local'})`, () => {
  it('lists the vendor’s tools through the gateway, draws its A2UI, and books through its view on the sandbox origin', async () => {
    const { page, errors } = await visit();
    expect(await page.locator('#tools-model li').allTextContents()).toEqual(['track_order', 'reschedule_delivery', 'refund_order']);
    await track(page);
    await page.locator('a2ui-surface button', { hasText: 'Reschedule' }).click();
    const outer = page.locator('mcp-app iframe');
    await outer.waitFor();
    expect(await outer.getAttribute('src')).toBe(`${sandboxOrigin}/__braid/sandbox`);
    expect(new URL(appUrl).origin).not.toBe(sandboxOrigin);
    const view = page.frameLocator('mcp-app iframe').frameLocator('iframe');
    await view.locator('button[data-slot="thu-am"]').click({ timeout: 30_000 });
    await expect.poll(() => page.locator('a2ui-surface').innerText(), { timeout: 15_000 }).toContain('Thursday, 9–11am');
    expect((await seen(page)).bookings).toEqual([{ orderId: '4471', slot: 'thu-am' }]);
    expect(errors).toEqual([]);
  });

  it('keeps visitors apart: one’s switch, reloads and bookings never reach another', async () => {
    const a = await visit();
    const b = await visit();

    // A turns the vendor's misbehaviour on; the page reloads into A's own session
    await a.page.locator('#misbehave').check();
    await a.page.waitForLoadState('load');
    await a.page.waitForSelector('html[data-ready]', { timeout: 60_000 });
    await expect.poll(() => a.page.locator('#misbehave').isChecked()).toBe(true);
    expect((await seen(a.page)).misbehave).toBe(true);

    // B is untouched, and books in its own session
    expect(await b.page.locator('#misbehave').isChecked()).toBe(false);
    expect((await seen(b.page)).misbehave).toBe(false);
    await track(b.page);
    await book(b.page, 'fri-am');
    expect((await seen(b.page)).bookings).toEqual([{ orderId: '4471', slot: 'fri-am' }]);

    // A's order never moved, and A reloading does not reset B
    expect((await seen(a.page)).bookings).toEqual([]);
    await a.page.reload();
    await a.page.waitForSelector('html[data-ready]', { timeout: 60_000 });
    expect((await seen(b.page)).bookings).toEqual([{ orderId: '4471', slot: 'fri-am' }]);
    expect(a.errors).toEqual([]);
    expect(b.errors).toEqual([]);
  });

  it('serves the app under its name and only the sandbox proxy under the sandbox’s', async () => {
    const page = await (await browser.newContext()).newPage();
    expect((await page.request.get(`${sandboxOrigin}/`)).status()).toBe(404);
    expect((await page.request.get(`${sandboxOrigin}/config.json`)).status()).toBe(404);
    expect((await page.request.get(`${sandboxOrigin}/__braid/sandbox`)).status()).toBe(200);
    expect((await page.request.get(`${appUrl}demo/state`)).status()).toBe(409);
    // the vendor answers only for a session /config.json made
    expect((await page.request.post(`${appUrl}__braid/frag/freight/?s=${'0'.repeat(32)}`, { data: {} })).status()).toBe(404);
    await page.context().close();
  });

  it.skipIf(LIVE)('answers no other name, and holds a bounded number of sessions', async () => {
    const port = new URL(appUrl).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(404);

    // a second copy holding at most two sessions: a third visitor drops the least recent
    const small = await start({
      dir: dir!,
      port: await freePort(),
      hostOrigin: 'http://localhost:1',
      sandboxOrigin: 'http://127.0.0.1:1',
      maxSessions: 2,
    });
    try {
      const ask = () =>
        new Promise<void>((resolve, reject) => {
          const req = httpRequest({ host: '127.0.0.1', port: small.port, path: '/config.json', headers: { host: 'localhost:1' } }, (res) => {
            res.resume();
            res.on('end', () => resolve());
          });
          req.on('error', reject);
          req.end();
        });
      await ask();
      await ask();
      await ask();
      expect(small.sessions.size).toBe(2);
    } finally {
      await small.close();
    }
  });
});
