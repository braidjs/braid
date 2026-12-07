/**
 * The browser half of the A2UI-over-MCP e2e: the official MCP SDK client, and `<a2ui-surface>`
 * talking to the server through it. Bundled for the page by `bundleModule`.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { a2uiClientCapabilities } from '../libs/sdui/src/a2ui/mcp.js';
import { type A2uiSurfaceElement, defineA2uiSurface } from '../libs/sdui/src/web/element.js';

declare global {
  interface Window {
    a2uiMcp: {
      start(era: 'modern' | 'legacy'): Promise<{ text: string; modern: boolean }>;
      element(): A2uiSurfaceElement;
      calls: string[];
    };
  }
}

let element: A2uiSurfaceElement;
const calls: string[] = [];

window.a2uiMcp = {
  calls,
  element: () => element,
  async start(era) {
    defineA2uiSurface();
    element = document.createElement('a2ui-surface') as A2uiSurfaceElement;
    const client = new Client(
      { name: 'a2ui-e2e', version: '1.0.0' },
      {
        versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
        // A2UI declared as a client capability, beside one of the client's own that must survive
        capabilities: { elicitation: {}, ...a2uiClientCapabilities(element.capabilities) },
      },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', location.href)));

    // the action-url must go unused while callTool is set
    element.setAttribute('action-url', '/must-not-be-posted');
    element.callTool = (params) => {
      calls.push(params.name);
      return client.callTool(params);
    };
    document.body.append(element);

    // the host's own call of a domain tool declares the renderer, so the server knows what to send
    const result = await client.callTool({
      name: 'show_trip',
      arguments: {},
      _meta: element.requestMeta(),
    });
    await element.pushToolResult(result);
    await element.settled();
    return {
      text: (result.content[0] as { text: string }).text,
      // only a 2026-07-28 connection discovers the server
      modern: client.getDiscoverResult() !== undefined,
    };
  },
};
