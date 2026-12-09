# First-class A2UI and MCP Apps across core, gateway and sdui — plan

Status: approved 2026-12-07 — P1–P2 built (gateway `streaming` and `sandbox`; `@braidlabs/core/mcp-app`), P3 built (`kind: 'mcp'`), P4–P5 built · Speaks: [A2UI v1.0](https://a2ui.org/specification/v1.0-a2ui/),
[MCP Apps 2026-01-26](https://github.com/modelcontextprotocol/ext-apps) (`io.modelcontextprotocol/ui`) · Builds on:
the untrusted tier in `@braidlabs/core`, `@braidlabs/gateway`, `@braidlabs/sdui` (see `sdui-cms-plan.md`)

## Two protocols, one boundary

- **A2UI** is UI as data: a surface of catalog components, a data model, actions back. `@braidlabs/sdui`
  already implements v1.0 — the projector, prerendered variants and `<a2ui-surface>`.
- **MCP Apps** is UI as HTML: a tool names a `ui://` resource of type `text/html;profile=mcp-app`; the
  host renders it in a sandboxed frame on an origin of its own and speaks JSON-RPC to it over
  `postMessage` (`ui/initialize`, `ui/notifications/tool-input`, `…/tool-result`, `tools/call`,
  `ui/notifications/size-changed`, `ui/open-link`, `ui/message`, `ui/resource-teardown`, …).
- Upstream already joins them: A2UI over MCP carries `application/a2ui+json` in a tool result, and the
  A2UI MCP catalog has an `McpApp` component that embeds an MCP App in a surface.

Not WebMCP (a page offering its own tools to an agent in the browser), which was rejected in October.
MCP Apps is the other direction: a server's UI, rendered by the host.

What Braid adds that the official SDKs do not: **version skew** (each MCP client gets A2UI projected to
the catalog it can draw), **composition** (an agent's surface holds another team's fragment, or an MCP
App), and **isolation by default** (a sandbox origin served by a stateless gateway).

## What exists

- `core`'s untrusted tier is a visible cross-origin frame, refusing `allow-same-origin` and top
  navigation, checking `event.source` (`libs/core/src/realm/sandbox-realm.ts`). It requires a URL —
  `srcdoc` and `blob:` are refused — speaks Weave over a port, and has no auto-height.
- The gateway's per-fragment `timeoutMs` (default 1500 ms) aborts the whole response, body included,
  so a server-sent event stream through `/__braid/frag/*` is cut off.
- `sdui` has no transport binding; `callAgentFunction` is recognised by the projector and never sent.

## Phases

### P1 — Gateway foundation

- A manifest can declare `streaming: true`: `timeoutMs` then bounds the time to response headers, not
  the body, which flows until the endpoint ends it or the client goes away.
- `sandbox: { origin, hosts }`: the gateway serves the MCP Apps sandbox proxy at `/__braid/sandbox`
  on that origin, and nothing else there; on any other origin the path is a 404. No cookies, a CSP of
  `frame-ancestors` only (a `srcdoc` app inherits its parent's policy), nothing stored.

### P2 — The MCP App host in core (`@braidlabs/core/mcp-app`)

- `<mcp-app>`: given a proxy URL, the resource's HTML and its `_meta.ui`, it frames the proxy through the
  untrusted tier's origin checks, hands the HTML over per the spec's proxy handshake, and hosts the view:
  `ui/initialize` with a minimal `hostContext` (theme, locale, time zone, container size), tool input
  and result, `size-changed` → frame height, `tools/call` and `resources/read` to a host handler with an
  allowlist and `visibility` enforced, `ui/open-link` (http/https only) and `ui/message` to host
  handlers, `ui/resource-teardown` with a bounded wait on `close()` (a removed frame is already gone).
- The proxy page ships as an asset of the subpath, so a host without the gateway serves it from any
  static origin. The inner frame is opaque (`allow-scripts` only) by default; the CSP it runs under is
  built from `_meta.ui.csp`.
- Its own small JSON-RPC host, not `@modelcontextprotocol/ext-apps/app-bridge`, which would bring zod
  and the MCP SDKs into a package with no dependencies. Conformance is proven in Chromium against the
  official view SDK (`App`), a dev dependency.

### P3 — Gateway MCP proxy (`kind: 'mcp'`)

Built. An MCP server is a registry manifest with `kind: 'mcp'`, reached at `/__braid/frag/:id/*`. There
is no namespace of its own, because the fragment namespace already carries Streamable HTTP. The
browser uses the official MCP SDK client against it. Both eras pass through:

- **2025-11-25:** sessions, the GET stream, DELETE.
- **2026-07-28:** stateless, with `Mcp-Method`/`Mcp-Name`.

Access rules and credential scoping apply. `Mcp-Session-Id` passes through, and nothing is stored.

The kind holds the server to less than a fragment, which security review showed it needs: whatever
an endpoint answers reaches the host's origin.

- It is always streaming.
- Its responses lose every header that acts on the host's origin, and get a `sandbox` CSP.
- It has no realm, document route or socket.
- Its `Origin` is never rewritten.

The same review found that single-flight could join two users' MCP streams under a non-streaming
manifest. That is fixed for every manifest. Proven over real HTTP (`libs/braid-gateway/src/mcp.spec.ts`), at the gateway's edge
(`mcp-kind.spec.ts`) and from Chromium (`e2e/mcp-server.e2e.ts`).

One finding went into the docs: a server answering a call in plain JSON sends its headers only with
the result, so behind a gateway it answers over SSE or gets a `timeoutMs` above its slowest tool.

### P4 — A2UI over MCP (`@braidlabs/sdui/a2ui`) — built

Pure functions: renderer capabilities from MCP `initialize` (`capabilities.a2ui.rendererCapabilities`)
or `tools/call` `_meta.a2ui`, and a `CallToolResult` per renderer through the projector, with a text
fallback. `<a2ui-surface>` accepts a tool result and sends actions back as `tools/call`; the web renderer
sends `callAgentFunction` for functions it lacks.

Built to the A2UI v1.0 MCP extension (`org.a2ui/ui`): capabilities read from 2026-07-28 `_meta` client
capabilities first, then `_meta.a2ui`, then `initialize`; results carry messages in an `application/a2ui+json`
`EmbeddedResource` (or `_meta["org.a2ui/ui"].messages`); actions, errors and function calls go to the four
app-only reserved tools (`a2ui_action`, `a2ui_error`, `a2ui_call_function`, `a2ui_function_response`),
which `a2uiMessageFromToolCall` decodes and refuses without A2UI capability. Proven in Chromium against
the official SDKs on both protocol eras. Running it found that the server SDK moves the reserved `_meta`
keys into `ctx.mcpReq.envelope` (readers take it), and that projection disabled gestures calling
agent-run functions (`ProjectionOptions.agentFunctions`). Review then found that a partial
`io.modelcontextprotocol/clientCapabilities` in per-call `_meta` replaced the SDK client's own (A2UI is
now declared once, with `a2uiClientCapabilities`, when the client is made), and closed the loops and
leaks: nothing an `a2ui_error` call returns is reported back, only a gesture's own call is delegated and
rate-limited, pending calls are dropped with their surface or their listener, and only tool-created
surfaces send their data models, sized before they are copied.

Follow-ups: `a2ui://` templates (`resourceUri`, `resources/read`, TTL cache, live-surface dedup) and
`resource_link`; `surfaceId` namespacing for one element across servers or conversations; retrying
`input_required`; a capability for renderers that delegate agent functions, so `agentFunctions` need not
be the agent's word about its renderers.

### P5 — `McpApp` in the web renderer — built

The upstream MCP catalog's `McpApp`, drawn by `<mcp-app>`; `allowedTools` enforced; a tool call with no
MCP client becomes an A2UI action named after the tool, `ui/message` an `a2ui.mcpAppMessage` action;
`data.paths` sync both ways.

As built: `defineA2uiSurface({ mcpApp: { proxy } })` draws it and declares the MCP catalog. The
component is a bridge element hosting the host's own `<mcp-app>` in its shadow root, so `sdui` takes
no dependency on core; core gained `ui/update-model-context`, `handler.extension.notification` for an extension's
`ui/*` notifications, and `notify()`. A tool call goes to the surface's `callTool` when it has one. The
reserved `data.paths` keys map to the protocol's tool input, tool result and model context, as the
reference renderer does. The host narrows the agent's `csp` with `allowedDomains`, and an app's
actions and writes are rate limited. An `McpApp`'s literal `htmlContent` may run to 1.9M characters, past the
100,000-character string limit, since a real app is a bundle. Cut: `allowedFunctions` and
`ui/requests/function-call` (refused; this renderer runs none of the MCP catalog's functions), and
those functions (`callMcpTool` and the rest). `e2e/a2ui-mcp-app.e2e.ts` runs it in Chromium around an
app built with the official SDK.

## Later

A browser-run MCP OAuth flow through the gateway (today the host mints credentials with
`additionalHeaders`, since `forwardCredentials` would also forward the shell's cookies); A Braid fragment packed as an MCP App (`braid pack mcp-app` and a guest adapter); the gateway piercing
A2UI surfaces; contract-versioned `structuredContent`; auto-height for ordinary untrusted fragments.

## Cut

- An MCP client of our own → the official SDK, through the gateway.
- An MCP-specific gateway namespace → the fragment namespace, under `kind: 'mcp'` (P3).
- `ext-apps/app-bridge` in core → a small host of our own, tested against the official view SDK.
- Tool visibility enforced at the gateway → it cannot tell a view's call from the model's; the host does.
- Legacy MCP-UI resource types (remote-dom, external URL); A2UI v0.8/v0.9.

## Risks

- The spec gives the inner frame `allow-same-origin`, making every app on one sandbox origin one origin.
  The default here is an opaque inner frame, as A2UI's own guide does; apps that need `localStorage`
  need the opt-in, which is allowed only with a per-server sandbox origin (the spec's `domain`).
- The spec contradicts itself in places (`ui/initialize`'s parameter name, the default `connect-src`,
  `clipboard-write`) and a draft track is moving: pinned to 2026-01-26 and tested against the SDK.
- **The app's policy bounds what it loads and connects to; it is not a boundary against sending
  data away.** An app can navigate its own frame to any URL, carrying data in it, and neither CSP nor
  the sandbox can stop a frame navigating itself. The proxy removes a frame that finishes loading a
  second document and reports it, but that is best effort: a navigation answered with a 204, or to a
  page that never finishes loading, is not seen. Anything a navigated-to page could do, the app could
  already do through the host. Found in security review, 2026-12-07.
- **A server chooses its app's network.** `_meta.ui.csp` is the server's word; the host does not
  narrow it yet. An `allowedCspDomains` option on `<mcp-app>` (the spec's `hostCapabilities.sandbox`)
  is a follow-up.
- **Streams have no idle or concurrency limit.** A `streaming` fragment's body holds a connection
  until it ends or the client leaves. MCP makes long-lived streams the steady state: one GET per
  sessioned tab, and `subscriptions/listen` in the 2026-07-28 era. An idle timeout between chunks
  and per-fragment and per-user caps are a follow-up for the gateway.
- **Found in P3's security review and left for later, across all fragments:**
  - a `development` gateway accepts any `Host`, so DNS rebinding reaches it;
  - a client's `x-forwarded-for`/`forwarded` reach endpoints unchanged;
  - `Referer` reaches fragments that are not credentialed.
- A sandbox origin is a second hostname and certificate in production.
- Long-lived streams through some serverless bindings may not hold, whatever the gateway does.
- A2UI's MIME type: written `application/a2ui+json`, `application/json+a2ui` accepted on read.
