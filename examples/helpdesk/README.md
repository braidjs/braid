# Helpdesk — a vendor's MCP server, inside your app

A support desk whose assistant uses a shipping vendor's MCP server. The vendor — Freight — sends
UI the two ways an MCP server can, and both end up in Helpdesk's page. Neither gets the page.

![Helpdesk, with Freight misbehaving: the order drawn in Helpdesk's styles, Freight's slot picker in its own, and every attempt on the page refused](./screenshot.png)

| What Freight sends                          | Protocol           | Drawn by                                                             | Where it runs                                |
| ------------------------------------------- | ------------------ | -------------------------------------------------------------------- | -------------------------------------------- |
| The order (`track_order`)                   | A2UI v1.0 over MCP | `<a2ui-surface>` from `@braidlabs/sdui/web`                          | Helpdesk's own DOM, in Helpdesk's own styles |
| The slot picker (`reschedule_delivery`)     | MCP Apps           | Freight's HTML, hosted by `<mcp-app>` from `@braidlabs/core/mcp-app` | A sandboxed frame on another origin          |
| Everything else: tool lists, calls, results | MCP                | The official `@modelcontextprotocol/client`, in the page             | Through the gateway, as `kind: 'mcp'`        |

There is no model. The assistant is a script that calls the tool a model would have chosen, so the
example runs offline and the same way every time.

## Run it

From inside a Braid checkout:

```bash
BRAID_TSCONFIG=tsconfig.base.json node examples/helpdesk/server.mjs
```

Then open <http://localhost:3920/>. Use that name: `localhost` is the app, and `127.0.0.1` on the
same port is the sandbox origin, where there is nothing to see.

On its own, once `@braidlabs/sdui` is on npm (it is not yet, as of 0.10.0):

```bash
npm install
npm start
```

## Try it

1. **Where is order 4471?** The assistant calls `track_order`. Freight answers with A2UI, and the
   order appears as part of the conversation: Helpdesk's card, Helpdesk's buttons.
2. **Reschedule.** The click goes back to Freight as `a2ui_action`, one of four reserved tools, and
   the order's status changes. The assistant then calls `reschedule_delivery`, which names an MCP
   App: Freight's slot picker, in Freight's own design, in a frame.
3. **Pick a slot.** The view calls `book_slot` through the host. Freight answers with the order's
   new state as A2UI, so the booking made in Freight's frame updates the card drawn by Helpdesk.
4. **Freight misbehaves.** Turn the switch on and do it again. Freight's server now sets a cookie
   on every response, and its view reaches for the page's cookies, its storage, the page itself,
   the network, and a tool meant for the model alone. The Boundary panel shows each one refused —
   from Helpdesk's side, and from Freight's.

## What holds, and where

- **The gateway** (`src/server-lib.js`). Freight is registered with `kind: 'mcp'`, and the page
  talks to `/__braid/frag/freight/` on its own origin. The browser's cookies are removed on the way
  out; `set-cookie`, and the other response headers that would act on Helpdesk's origin, are
  removed on the way back. Register Freight as an ordinary fragment instead and its cookie lands.
- **`<mcp-app>`** (`src/main.js`). Freight's HTML runs in a frame sandboxed to `allow-scripts`
  alone, inside a proxy page on the gateway's sandbox origin: an opaque origin with no cookies, no
  storage and no way to read the page. Its Content-Security-Policy comes from what the resource
  declares, and this one declares no network. The view's tool calls reach Freight only for tools
  Freight marked for apps: `book_slot` is passed on, `refund_order` is refused before the host's
  handler sees it.
- **`<a2ui-surface>`** (`src/main.js`). A2UI is data, not markup: Freight names components from a
  catalog and the renderer draws them in light DOM, where `host.css` applies. Nothing Freight
  writes runs.
- **The tool list** (`src/main.js`). Five of Freight's eight tools are app-only: `book_slot`, and
  the four `a2ui_*` tools that carry what a person did. A host that offered them to a model would
  let the model act as the person, so only the other three are in `window.modelTools`.

What does not hold, and the example does not pretend otherwise:

- The view's policy stops `fetch`, images and the like, but [a frame can still navigate
  itself](../../docs/packages/core.md#mcp-apps). `<mcp-app>` removes a view it sees doing so, as
  best effort.
- The A2UI surface looks like Helpdesk because Helpdesk draws it. What it says is still Freight's.
- The "What Freight's view tried" lines are the view's own report, sent over the one channel it
  has. The lines above them are the ones checked from both ends.

## What is where

| Path                        | What it is                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `server.mjs`                | Both servers: Freight on its own port, Helpdesk on one port under two names              |
| `src/server-lib.js`         | Helpdesk's gateway: the `kind: 'mcp'` entry and the sandbox origin                       |
| `src/main.js`               | The Helpdesk page: the MCP client, `<a2ui-surface>`, `<mcp-app>`, the scripted assistant |
| `public/`                   | The page and `host.css`, which knows nothing about A2UI                                  |
| `src/vendor/server.js`      | Freight's MCP server, on the official server SDK and `@braidlabs/sdui/a2ui`              |
| `src/vendor/slot-picker.js` | Freight's MCP App view, on the official view SDK                                         |
| `build.mjs`                 | Bundles the page, the view and what the servers run                                      |

The `/demo/*` routes on Helpdesk's server read and reset Freight's memory, which is how the page
can show what Freight saw. That works because the example runs both in one process. It is the
example's instrument, not part of the pattern.

`e2e/helpdesk-example.e2e.ts` runs all of it in Chromium.
