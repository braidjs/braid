import { describe, expect, it } from 'vitest';
import { defineMcpAppElement, type McpAppElement } from './element.js';

defineMcpAppElement();

function mount(html: string): Promise<{ events: string[]; error: unknown }> {
  const el = document.createElement('mcp-app') as McpAppElement;
  el.proxy = 'https://sandbox.example.com/__braid/sandbox';
  el.resource = { html };
  el.handler = { callTool: async () => ({ content: [] }) };
  const events: string[] = [];
  return new Promise((resolve) => {
    let error: unknown;
    el.addEventListener('mcp-app:error', (event) => {
      events.push('error');
      error = (event as CustomEvent).detail;
    });
    el.addEventListener('mcp-app:closed', () => {
      events.push('closed');
      resolve({ events, error });
    });
    document.body.append(el);
  });
}

describe('<mcp-app>', () => {
  it('refuses a resource too large for the sandbox to take, saying so, before closing', async () => {
    const { events, error } = await mount('x'.repeat(8_000_000));
    expect(events).toEqual(['error', 'closed']);
    expect(String(error)).toMatch(/over the 7900000 the sandbox takes/);
  });

  it('refuses a resource whose policy domains are not origins', async () => {
    const el = document.createElement('mcp-app') as McpAppElement;
    el.proxy = 'https://sandbox.example.com/__braid/sandbox';
    el.resource = { uri: 'ui://x', html: '<p>', meta: { csp: { connectDomains: ["https://a.example 'unsafe-eval'"] } } };
    el.handler = { callTool: async () => ({ content: [] }) };
    const error = new Promise((resolve) => el.addEventListener('mcp-app:error', (event) => resolve((event as CustomEvent).detail)));
    document.body.append(el);
    expect(String(await error)).toMatch(/csp.connectDomains/);
  });
});
