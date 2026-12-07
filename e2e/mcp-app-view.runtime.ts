/**
 * An MCP App view built with the official SDK (`@modelcontextprotocol/ext-apps`), bundled into the
 * resource `e2e/mcp-app.e2e.ts` serves. It records what reaches it and exposes the `App` so the test
 * can drive it from inside the sandbox.
 */
import { App } from '@modelcontextprotocol/ext-apps';

declare global {
  interface Window {
    probe: {
      app: App;
      raw: Array<{ method?: string; id?: unknown; hasResult: boolean }>;
      log: Array<[string, unknown]>;
      connected: boolean;
      teardown: 'save' | 'hang';
    };
  }
}

const raw: Window['probe']['raw'] = [];
// Everything that reaches the view, in order, before the SDK sees it.
window.addEventListener('message', (event) => {
  const data = event.data as { method?: string; id?: unknown; result?: unknown };
  raw.push({ method: data?.method, id: data?.id, hasResult: data !== null && typeof data === 'object' && 'result' in data });
});

const app = new App({ name: 'braid-probe', version: '1.0.0' }, {}, { autoResize: false });
const log: Window['probe']['log'] = [];
window.probe = { app, raw, log, connected: false, teardown: 'save' };

app.ontoolinput = (params) => log.push(['tool-input', params]);
app.ontoolresult = (params) => log.push(['tool-result', params]);
app.onhostcontextchanged = (params) => log.push(['host-context-changed', params]);
app.onteardown = async () => {
  if (window.probe.teardown === 'hang') await new Promise(() => undefined);
  await app.callServerTool({ name: 'save-draft', arguments: {} });
  return {};
};

await app.connect();
window.probe.connected = true;
document.body.dataset.connected = 'yes';
