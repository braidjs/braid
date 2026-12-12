import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launch } from './harness.js';
// the example itself, not a copy of it: what it documents is what this runs
import { bundle, start } from '../examples/sw-gateway/server.mjs';

/**
 * Server-side contract interpretation, seen in a page: `examples/sw-gateway`'s contract-diff page
 * asks for the invoice at the version it was built for, the service worker gateway migrates it
 * with `@braidlabs/sdui/interpret`, and the page draws the diff from the paths the worker reported.
 */

const root = new URL('../', import.meta.url).pathname;
const CONTRACT = '/billing-app/.well-known/skew/contracts/invoice';

let browser: Browser;
let server: { url: string; close(): Promise<void> };
let bundles: Record<string, string>;
const reachedServer: string[] = [];

beforeAll(async () => {
  browser = await launch();
  bundles = await bundle({ tsconfig: `${root}tsconfig.base.json` });
  server = await start({ bundles, onRequest: (path: string) => reachedServer.push(path) });
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe('contract interpretation in the service worker gateway', () => {
  it('draws the worker’s contract diff, and the page never fetches a contract itself', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageRequests: string[] = [];
    page.on('request', (request) => pageRequests.push(new URL(request.url()).pathname));

    await page.goto(`${server.url}contract-diff.html`);
    await page.waitForFunction(
      () => document.querySelectorAll('section[data-ready="true"]').length === 2,
      undefined,
      { timeout: 15_000 },
    );

    const panel = (id: string) =>
      page.evaluate((sectionId) => {
        const section = document.getElementById(sectionId)!;
        return {
          heading: section.querySelector('h2')!.textContent,
          summary: section.querySelector('.summary')!.textContent,
          rows: [...section.querySelectorAll<HTMLElement>('.row')].map((row) => ({
            kind: row.className.replace('row ', ''),
            path: row.dataset.path,
            tag: row.dataset.tag ?? null,
          })),
        };
      }, id);

    // v2 → v1: what the v1 shape has no room for is marked lost
    const down = await panel('downgrade');
    expect(down.heading).toContain('v2 → v1');
    expect(down.summary).toBe('+1 −5 · 2 lost · 0 guessed');
    const lost = down.rows.filter((row) => row.tag === 'lost').map((row) => row.path);
    expect(lost.sort()).toEqual(['status', 'total.currency']);
    expect(down.rows).toContainEqual({ kind: 'add', path: 'amount', tag: null });

    // v1 → v2: what the migration filled in is marked guessed
    const up = await panel('upgrade');
    expect(up.heading).toContain('v1 → v2');
    expect(up.summary).toContain('2 guessed');
    const guessed = up.rows.filter((row) => row.tag === 'derived').map((row) => row.path);
    expect(guessed.sort()).toEqual(['status', 'total.currency']);

    // the worker fetched the contract; the page asked only for payloads
    expect(reachedServer).toContain(CONTRACT);
    expect(pageRequests.filter((path) => path.includes('/.well-known/skew/contracts/'))).toEqual([]);
    expect(pageRequests).toContain('/__braid/frag/billing/api/invoice');
    await context.close();
  });

  it('ships the page no interpreter', () => {
    const page = bundles['/contract-diff.js'];
    for (const interpreterOnly of ['compileLens', 'createContractResolver', 'createContractInterpreter'])
      expect(page).not.toContain(interpreterOnly);
    // the worker carries it instead
    expect(bundles['/sw.js']).toContain('createContractInterpreter');
  });
});
