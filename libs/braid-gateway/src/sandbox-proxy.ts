/**
 * The MCP Apps sandbox proxy: the document `<mcp-app>` frames on an origin other than the host's.
 *
 * Keep this file byte-identical to `libs/braid-gateway/src/sandbox-proxy.ts`, which serves the same
 * page from the gateway's sandbox origin; a gateway test compares the two. Neither package depends
 * on the other, so the page is written out twice rather than imported.
 *
 * What it does, and nothing else:
 *
 * 1. Announces itself to its parent with core's untrusted-tier handshake (`braid:ready`) and takes
 *    the `MessagePort` the host answers with — from `window.parent` only, once. From then on the
 *    host speaks to it over that port, so no other window can reach the host through it.
 * 2. Takes the app's HTML once, in `ui/notifications/sandbox-resource-ready`, and frames it as
 *    `srcdoc` in an inner frame sandboxed to `allow-scripts` alone: an opaque origin, with no
 *    cookies, storage or access to this document, under the Content-Security-Policy the host built
 *    from the resource's `_meta.ui.csp` (the `policy` param), delegated only the features the host
 *    granted (the `allow` param).
 * 3. Relays JSON-RPC between the port and the inner frame, as plain JSON copies of bounded size.
 *    `ui/notifications/sandbox-*` messages are this link's own and are never relayed.
 * 4. Removes the inner frame when it finishes loading a second document — a navigation away from
 *    the resource, which the policy cannot follow — and tells the host. Best effort: a navigation
 *    that never commits a document (a 204) or never finishes loading is not seen, and a navigation
 *    carries its URL out whatever happens next. The policy bounds what an app loads and connects to;
 *    it is not a boundary against an app sending data away by navigating.
 *
 * The page holds no secret and stores nothing: framing it from anywhere gives the framer a sandbox
 * it controls, and no more. The outer frame is itself opaque (core never grants it
 * `allow-same-origin`), which is what core's handshake checks.
 */
export const MCP_APP_PROXY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>MCP App sandbox</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}iframe{display:block;border:0;width:100%;height:100%}</style>
</head>
<body>
<script>
(() => {
  'use strict';
  const MAX_CHARS = 8000000;
  const RESOURCE_READY = 'ui/notifications/sandbox-resource-ready';
  let port = null;
  let inner = null;
  let loads = 0;

  const isRpc = (m) => m !== null && typeof m === 'object' && !Array.isArray(m) && m.jsonrpc === '2.0';
  const isLinkMessage = (m) => typeof m.method === 'string' && m.method.startsWith('ui/notifications/sandbox-');
  const plain = (data) => {
    try {
      const text = JSON.stringify(data);
      return typeof text === 'string' && text.length <= MAX_CHARS ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };
  const toHost = (method, params) => port && port.postMessage({ jsonrpc: '2.0', method, params });
  const escapeAttribute = (value) =>
    value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // A doctype of our own and then the policy, ahead of every byte of the app's: the policy lands in
  // the head before anything can run or load, whatever the app's document starts with. Finding the
  // app's own doctype is not attempted — a comment can be closed early ("<!-->") with live markup
  // after it, and a character the parser does not count as whitespace (U+00A0) starts the body,
  // where a policy meta is ignored. The app's doctype, now late, is a parse error the parser drops.
  const withPolicy = (html, policy) =>
    '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + escapeAttribute(policy) + '">' + html;

  const mount = (params) => {
    if (params === null || typeof params !== 'object') return;
    const { html, policy, allow } = params;
    if (typeof html !== 'string' || typeof policy !== 'string' || policy === '') return;
    inner = document.createElement('iframe');
    inner.setAttribute('sandbox', 'allow-scripts');
    inner.setAttribute('allow', typeof allow === 'string' ? allow : '');
    inner.setAttribute('title', 'MCP App');
    inner.addEventListener('load', () => {
      loads += 1;
      if (loads === 1) return;
      inner.remove();
      toHost('ui/notifications/sandbox-navigated', {});
    });
    inner.srcdoc = withPolicy(html, policy);
    document.body.append(inner);
  };

  const fromHost = (event) => {
    const message = plain(event.data);
    if (!isRpc(message)) return;
    if (message.method === RESOURCE_READY) {
      if (inner === null) mount(message.params);
      return;
    }
    if (isLinkMessage(message) || inner === null || !inner.isConnected) return;
    inner.contentWindow.postMessage(message, '*');
  };

  window.addEventListener('message', (event) => {
    if (port === null) {
      if (event.source !== window.parent || event.ports.length !== 1) return;
      if (event.data === null || typeof event.data !== 'object' || event.data.braid !== 'braid:connect') return;
      port = event.ports[0];
      port.onmessage = fromHost;
      toHost('ui/notifications/sandbox-proxy-ready', {});
      return;
    }
    if (inner === null || event.source === null || event.source !== inner.contentWindow) return;
    const message = plain(event.data);
    if (!isRpc(message) || isLinkMessage(message)) return;
    port.postMessage(message);
  });

  window.parent.postMessage({ braid: 'braid:ready', v: 1 }, '*');
})();
</script>
</body>
</html>
`;
