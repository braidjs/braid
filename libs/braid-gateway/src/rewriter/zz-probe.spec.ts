import { it } from 'vitest';
import { prepareFragmentHtml } from './transforms.js';

const chunked = (markup: string, size: number) => {
  const chunks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (let at = 0; at < markup.length; at += size) chunks.push(enc.encode(markup.slice(at, at + size)));
  return chunks;
};
const runOnce = async (markup: string, size: number) => {
  const chunks = chunked(markup, size);
  const started = performance.now();
  await new Response(prepareFragmentHtml(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } }), { fragmentId: 'f' })).text();
  return performance.now() - started;
};
const shapes: Record<string, [(n: number) => string, number, number[]]> = {
  'many distinct attributes': [(n) => `<div ${Array.from({ length: n / 8 }, (_, i) => `a${i}`).join(' ')}>x</div>`, 1024, [250_000, 500_000, 1_000_000, 2_000_000, 4_000_000]],
  'a quoted attribute value': [(n) => `<div title="${'a'.repeat(n)}">x</div>`, 1024, [250_000, 500_000, 2_000_000, 4_000_000]],
  'end tags blocked by a table cell': [(n) => '<b><table><tr><td>' + '<span>'.repeat(n) + '</b>'.repeat(n), 1 << 30, [5_000, 10_000, 20_000, 40_000, 80_000]],
  'unmatched end tags under deep nesting': [(n) => '<div>'.repeat(n) + '</span>'.repeat(n), 1 << 30, [5_000, 10_000, 40_000, 80_000]],
  'many attributes': [(n) => `<div ${'a '.repeat(n / 2)}>x</div>`, 1024, [250_000, 500_000, 2_000_000, 4_000_000]],
  'a tag with many inline handlers': [(n) => `<div ${Array.from({ length: n }, (_, i) => `on${String.fromCharCode(97 + (i % 26))}${i.toString(36).replace(/\d/g, 'z')}=x`).join(' ')}>`, 1 << 30, [5_000, 10_000, 40_000, 80_000]],
};
it('probe', async () => {
  for (const [name, [shape, size, ns]] of Object.entries(shapes)) {
    await runOnce(shape(ns[0]), size);
    const line: string[] = [];
    for (const n of ns) {
      const ts: number[] = [];
      for (let r = 0; r < 7; r++) ts.push(await runOnce(shape(n), size));
      ts.sort((a, b) => a - b);
      line.push(`${n}: min ${ts[0].toFixed(1)} med ${ts[3].toFixed(1)} max ${ts[6].toFixed(1)}`);
    }
    console.info(`PROBE ${name}\n  ${line.join('\n  ')}`);
  }
}, 600_000);
