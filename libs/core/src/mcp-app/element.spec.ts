import { afterEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_READY } from '../realm/sandbox-realm.js';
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

  describe('removed', () => {
    const disconnect = vi.fn();
    // jsdom has no ResizeObserver; the element's use of it is what is under test
    class FakeResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = disconnect;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      disconnect.mockClear();
    });

    function appended(): McpAppElement {
      const el = document.createElement('mcp-app') as McpAppElement;
      el.proxy = 'https://sandbox.example.com/__braid/sandbox';
      el.resource = { html: '<p>app</p>' };
      el.handler = { callTool: async () => ({ content: [] }) };
      document.body.append(el);
      return el;
    }

    async function frameOf(el: McpAppElement): Promise<HTMLIFrameElement> {
      for (let i = 0; i < 50; i++) {
        const frame = el.shadowRoot?.querySelector('iframe');
        if (frame) return frame;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      throw new Error('the proxy frame was never made');
    }

    it('after the proxy connected, closes its port and stops observing its size', async () => {
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      const el = appended();
      const frame = await frameOf(el);
      // jsdom gives a frame in a shadow tree no window, so the proxy's is borrowed from one in the page
      const stand_in = document.createElement('iframe');
      document.body.append(stand_in);
      const window_ = stand_in.contentWindow!;
      Object.defineProperty(frame, 'contentWindow', { get: () => window_ });
      const ports: MessagePort[] = [];
      vi.spyOn(window_, 'postMessage').mockImplementation((_message: unknown, _target: unknown, transfer?: unknown) => {
        ports.push(...((transfer as MessagePort[] | undefined) ?? []));
      });
      window.dispatchEvent(new MessageEvent('message', { data: { braid: SANDBOX_READY, v: 1 }, origin: 'null', source: window_ }));
      await vi.waitFor(() => expect(ports).toHaveLength(1));
      const proxySide = ports[0]!;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const closePort = vi.spyOn(MessagePort.prototype, 'close');
      const closed = new Promise((resolve) => el.addEventListener('mcp-app:closed', resolve));

      el.remove();

      await closed;
      expect(closePort).toHaveBeenCalled();
      expect(disconnect).toHaveBeenCalled();
      expect(frame.isConnected).toBe(false);
      proxySide.close();
      stand_in.remove();
    });

    it('during the handshake, stops waiting for the proxy at once', async () => {
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      const el = appended();
      await frameOf(el);
      const removed = vi.spyOn(window, 'removeEventListener');
      const errors: unknown[] = [];
      el.addEventListener('mcp-app:error', (event) => errors.push((event as CustomEvent).detail));

      el.remove();
      await new Promise((resolve) => setTimeout(resolve, 0));

      // the realm's handshake listener is gone now, not at its 15 s timeout, and a removal is no error
      expect(removed).toHaveBeenCalledWith('message', expect.any(Function));
      expect(errors).toEqual([]);
    });
  });
});
