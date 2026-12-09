/**
 * The host page of `e2e/a2ui-mcp-app.e2e.ts`: core's `<mcp-app>`, and an `<a2ui-surface>` that draws
 * `McpApp` in it. Bundled for the page by `bundleModule`.
 */
import { defineMcpAppElement } from '../libs/core/src/mcp-app.js';
import type { A2uiRendererMessage } from '../libs/sdui/src/a2ui/messages.js';
import {
  type A2uiSurfaceElement,
  defineA2uiSurface,
} from '../libs/sdui/src/web/element.js';

declare global {
  interface Window {
    host: {
      start(proxy: string, messages: unknown[]): Promise<void>;
      surface: A2uiSurfaceElement;
      sent: A2uiRendererMessage[];
      calls: unknown[];
      /** Sets the surface's callTool to one that records the call and answers it. */
      answerTools(): void;
      read(pointer: string): unknown;
    };
  }
}

defineMcpAppElement();
const sent: A2uiRendererMessage[] = [];
const calls: unknown[] = [];

window.host = {
  sent,
  calls,
  surface: undefined as unknown as A2uiSurfaceElement,
  async start(proxy, messages) {
    defineA2uiSurface({ mcpApp: { proxy } });
    const surface = document.createElement(
      'a2ui-surface',
    ) as A2uiSurfaceElement;
    surface.addEventListener('a2ui:message', (event) => {
      sent.push((event as CustomEvent<A2uiRendererMessage>).detail);
      event.preventDefault();
    });
    surface.style.width = '480px';
    document.body.append(surface);
    window.host.surface = surface;
    surface.push(messages);
    await surface.settled();
  },
  answerTools() {
    window.host.surface.callTool = async (params) => {
      calls.push(params);
      return {
        content: [{ type: 'text', text: `ran ${params.name}` }],
        structuredContent: { ok: true },
      };
    };
  },
  read(pointer) {
    const model = window.host.surface.surfaces.get('s')!.dataModel as unknown;
    return pointer
      .split('/')
      .slice(1)
      .reduce<unknown>(
        (node, key) =>
          node && typeof node === 'object'
            ? (node as Record<string, unknown>)[key]
            : undefined,
        model,
      );
  },
};
