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

## Try it live

<https://helpdesk-953626652416.us-central1.run.app/>

It runs on Google Cloud Run as two services built from one image: `helpdesk` for the app, and
`helpdesk-sandbox` for the sandbox origin, which serves only `/__braid/sandbox`. Each visitor gets
their own Freight, so one person's misbehave switch or bookings never reach another. Sessions
expire after 30 idle minutes and are capped at 200. The services scale to zero, so the first visit
after a quiet spell takes a few seconds. To redeploy from a checkout (needs `gcloud` signed in):

```bash
examples/helpdesk/deploy/deploy.sh
```

`PROJECT` and `REGION` override the defaults (`braid-demos-helpdesk`, `us-central1`). To check a
deployment, run the deploy e2e against it:

```bash
HELPDESK_LIVE_URL=https://helpdesk-953626652416.us-central1.run.app/ HELPDESK_LIVE_SANDBOX=https://helpdesk-sandbox-953626652416.us-central1.run.app npx vitest run --config e2e/vitest.config.mts helpdesk-deploy
```

## Run it

From inside a Braid checkout:

```bash
BRAID_TSCONFIG=tsconfig.base.json node examples/helpdesk/server.mjs
```

Then open <http://localhost:3920/>. Use that name: `localhost` is the app, and `127.0.0.1` on the
same port is the sandbox origin, where there is nothing to see. Both servers listen on this machine
alone, and Helpdesk answers to those two names and no other.

The folder has its own `package.json`, for running it outside a checkout. That waits on
`@braidlabs/sdui` reaching npm, which as of 0.10.0 it has not.

## Try it

1. **Where is order 4471?** The assistant calls `track_order`. Freight answers with A2UI, and the
   order appears as part of the conversation: Helpdesk's card, Helpdesk's buttons.
2. **Reschedule.** The click goes back to Freight as `a2ui_action`, one of four reserved tools, and
   the order's status changes. The assistant then calls `reschedule_delivery`, which names an MCP
   App: Freight's slot picker, in Freight's own design, in a frame.
3. **Pick a slot.** The view calls `book_slot` through the host. Freight answers with the order's
   new state as A2UI, so the booking made in Freight's frame updates the card drawn by Helpdesk.
   Freight knows this host can draw it because, on MCP 2026-07-28, the client's capabilities go
   with every request, the view's included.
4. **Freight misbehaves.** Turn the switch on and do it again. Freight's server now sets a cookie
   on every response, says its view needs the network, and stops marking `refund_order` as the
   model's alone. Its view then tries seven things: the page's cookies, its storage, the page
   itself, a request to Freight's own server, `refund_order`, the order's "Hold at depot" button
   on the customer's behalf, and a link out. The Boundary panel shows what Helpdesk and Freight's
   server each saw; under it, what the view says happened.

## What holds, and where

- **The gateway** (`src/server-lib.js`). Freight is registered with `kind: 'mcp'`, and the page
  talks to `/__braid/frag/freight/` on its own origin. The browser's cookies are removed on the way
  out; `set-cookie`, and the other response headers that would act on Helpdesk's origin, are
  removed on the way back. Register Freight as an ordinary fragment instead and its cookie lands.
- **`<mcp-app>`, and what Helpdesk tells it** (`src/main.js`). Freight's HTML runs in a frame
  sandboxed to `allow-scripts` alone, inside a proxy page on the gateway's sandbox origin: an
  opaque origin with no cookies, no storage and no way to read the page. The rest is the host's to
  decide, and none of it is left to Freight:
  - **Network: none.** A resource's `_meta.ui.csp` is the vendor asking for hosts its view may
    reach, and `<mcp-app>` builds the view's Content-Security-Policy from what it is given.
    Helpdesk gives it the HTML and not the ask.
  - **Tools: `allowedTools: ['book_slot']`.** A tool's `visibility` is the vendor's word, and a
    vendor can change it. The list is Helpdesk's. It also leaves out the `a2ui_*` tools, which
    would let the view press the order's buttons as if it were the customer.
  - **Links: none.** `handler.openLink` refuses. A link carries data in its address.
- **`<a2ui-surface>`** (`src/main.js`). A2UI is data, not markup: Freight names components from a
  catalog and the renderer draws them in light DOM, where `host.css` applies. Nothing Freight
  writes runs, and with `urlPolicy: { hosts: [] }` no link it sends leads to another site.
- **The tool list** (`src/main.js`). Five of Freight's eight tools are app-only: `book_slot`, and
  the four `a2ui_*` tools that carry what a person did. A host that offered them to a model would
  let the model act as the person, so only the other three are in `window.modelTools`.
- **The servers** (`server.mjs`, `src/vendor/server.js`). Helpdesk's pages carry a
  Content-Security-Policy of their own: scripts from the app, frames from the sandbox origin.
  Requests under any `Host` but the two it was started with are a 404 before the gateway sees
  them. Freight checks `Host` and `Origin`, as the MCP specification asks of a server a browser can
  reach.

What does not hold, and the example does not pretend otherwise:

- The view's policy stops `fetch`, images and the like, but [a frame can still navigate
  itself](../../docs/packages/core.md#mcp-apps). `<mcp-app>` removes a view it sees doing so, as
  best effort.
- The three decisions above are this host's. Left to its defaults, `<mcp-app>` grants the hosts a
  resource asks for when it is handed the resource's `_meta.ui`, lets a view call any tool the
  server marks for apps, and opens any http(s) link a view asks for in a new tab.
- The A2UI surface looks like Helpdesk because Helpdesk draws it. What it says is still Freight's,
  which is why each line of the conversation says whose it is.
- "What Freight's view says it tried" is the view's own report, sent over the one channel it has.
  The lines above it are the ones checked from both ends.
- This is not a deployment. A real one puts the sandbox on its own HTTPS hostname ([the gateway's
  sandbox origin](../../docs/packages/gateway.md#a-sandbox-origin-for-mcp-apps-opt-in)), decides
  who may reach `/__braid/frag/freight/`, and gives the gateway a credential for the vendor. Here
  the gateway passes on whatever the page sends, to a vendor that asks for none.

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
