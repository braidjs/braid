/**
 * An MCP App built with the official SDK (`@modelcontextprotocol/ext-apps`), drawn by an A2UI
 * surface's `McpApp` in `e2e/a2ui-mcp-app.e2e.ts`. The SDK speaks MCP Apps; A2UI's extension
 * messages, which it does not know, go as raw JSON-RPC on its transport. Everything that reaches the
 * app is recorded, in order.
 */
import { App } from '@modelcontextprotocol/ext-apps';

declare global {
  interface Window {
    a2uiProbe: {
      app: App;
      /** Every JSON-RPC message from the host: method, params, and an answer's id, result or error. */
      seen: Array<{
        method?: string;
        params?: any;
        id?: unknown;
        result?: unknown;
        error?: { code: number; message: string };
      }>;
      log: Array<[string, unknown]>;
      connected: boolean;
      /** Sends a raw notification, or a raw request whose answer arrives in `seen`. */
      raw(message: Record<string, unknown>): Promise<void>;
    };
  }
}

const seen: Window['a2uiProbe']['seen'] = [];
window.addEventListener('message', (event) => {
  const data = event.data as Window['a2uiProbe']['seen'][number] & {
    jsonrpc?: string;
  };
  if (data && typeof data === 'object' && data.jsonrpc === '2.0')
    seen.push(data);
});

const app = new App(
  { name: 'a2ui-probe', version: '1.0.0' },
  {},
  { autoResize: false },
);
const log: Window['a2uiProbe']['log'] = [];
app.ontoolinput = (params) => log.push(['tool-input', params]);
app.ontoolresult = (params) => log.push(['tool-result', params]);
window.a2uiProbe = {
  app,
  seen,
  log,
  connected: false,
  raw: (message) =>
    app.transport!.send({ jsonrpc: '2.0', ...message } as never),
};

await app.connect();
window.a2uiProbe.connected = true;
