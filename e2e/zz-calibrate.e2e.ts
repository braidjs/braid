import { afterAll, beforeAll, it } from 'vitest';
import type { Browser } from 'playwright';
import { launch } from './harness.js';

let browser: Browser;
beforeAll(async () => { browser = await launch(); });
afterAll(async () => { await browser?.close(); });

async function once(kind: string): Promise<number> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<!DOCTYPE html><html><body></body></html>');
  const gap = await page.evaluate(async (kind) => {
    const hb = { last: performance.now(), max: 0 };
    setInterval(() => { const n = performance.now(); hb.max = Math.max(hb.max, n - hb.last); hb.last = n; }, 5);
    await new Promise((r) => setTimeout(r, 200));
    hb.max = 0; hb.last = performance.now();
    setTimeout(() => {
      if (kind === 'js') { let x = 0; for (let i = 0; i < 3e7; i++) x = (x + i * 7) % 1000003; (window as any).__x = x; return; }
      const root = document.createElement('div');
      if (kind === 'mixed' || kind === 'row') {
        const row = document.createElement('div');
        row.style.display = 'flex';
        for (let i = 0; i < 98; i++) { const s = document.createElement('span'); s.textContent = 'a '.repeat(1_250); row.append(s); }
        root.append(row);
      }
      if (kind === 'mixed' || kind === 'dates') {
        for (let i = 0; i < 500; i++) { const input = document.createElement('input'); input.type = 'datetime-local'; input.value = '2026-01-01T10:00'; root.append(input); }
      }
      if (kind === 'mixed' || kind === 'video') {
        for (let i = 0; i < 100; i++) { const v = document.createElement('video'); v.controls = true; v.preload = 'metadata'; root.append(v); }
      }
      document.body.append(root);
    }, 0);
    await new Promise((r) => setTimeout(r, 800));
    return Math.round(Math.max(hb.max, performance.now() - hb.last));
  }, kind);
  await context.close();
  return gap;
}

it('calibrate', async () => {
  for (let round = 0; round < 2; round++)
    for (const kind of ['js', 'row', 'dates', 'video', 'mixed']) {
      const gaps: number[] = [];
      for (let i = 0; i < 7; i++) gaps.push(await once(kind));
      console.info(`PROBE ref ${kind}: ${gaps.join(' ')} median ${[...gaps].sort((a, b) => a - b)[3]}`);
    }
}, 300_000);
