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
/**
 * A test can hold the answer to `ui/initialize` back from the SDK (`window.holdInitializeResult`, in
 * ms, set by a script ahead of this one), which holds back the SDK's `initialized` with it: anything
 * the host sends in that gap arrives before the view said it was ready, and shows up here first.
 */
const hold = (window as { holdInitializeResult?: number }).holdInitializeResult;
let held = false;
// Everything that reaches the view, in order, before the SDK sees it.
window.addEventListener('message', (event) => {
  if (!event.isTrusted) {
    raw.push({ method: '(initialize result handed to the SDK)', hasResult: false });
    return;
  }
  const data = event.data as { method?: string; id?: unknown; result?: unknown };
  const hasResult = data !== null && typeof data === 'object' && 'result' in data;
  raw.push({ method: data?.method, id: data?.id, hasResult });
  if (hold && hasResult && !held) {
    held = true;
    event.stopImmediatePropagation();
    setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: event.data, origin: event.origin, source: event.source })), hold);
  }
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
