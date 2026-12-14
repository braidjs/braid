## 0.11.2 (2026-12-14)

### 📜 Licensing

- Every published `@braidlabs` package now ships the project's `LICENSE` file, which 0.11.0 packages lacked.
- `LICENSE` now carries the MIT notice of [web-fragments](https://github.com/web-fragments/web-fragments) (© Web Fragment Authors), from which parts of `@braidlabs/core` are derived. Each derived source file in `@braidlabs/core` keeps that notice in a license header, in the published `.js` and `.d.ts` files too.
- The release check now refuses to publish a package without `LICENSE`, or `@braidlabs/core` without the web-fragments notice.

No code behaviour changed. Version 0.11.1 was skipped: its release run failed partway, and only `@braidlabs/build@0.11.1` was published.

## 0.11.0 (2026-12-09)

### 🚀 Features

- **core:** mcp-app takes model context and carries an extension's messages ([516da8d](https://github.com/braidjs/braid/commit/516da8d))
- **examples:** Helpdesk — a vendor's MCP server, its A2UI and its MCP App in one page ([18a774e](https://github.com/braidjs/braid/commit/18a774e))
- **sdui:** draw A2UI's McpApp, an MCP App inside a surface ([a615552](https://github.com/braidjs/braid/commit/a615552))
- **sdui:** let an McpApp carry a real app's HTML, and prove it in Chromium ([1c40db3](https://github.com/braidjs/braid/commit/1c40db3))

### 🩹 Fixes

- **core:** bound what mcp-app holds for a view, and drop an unused hook ([fb5f171](https://github.com/braidjs/braid/commit/fb5f171))
- **e2e,sdui:** give the A2UI view its own global; say what an app gets back ([43fe801](https://github.com/braidjs/braid/commit/43fe801))
- **examples:** Helpdesk decides what the vendor's view may do ([367ae5c](https://github.com/braidjs/braid/commit/367ae5c))
- **sdui:** bound what an McpApp can send, reach and cost ([346a00e](https://github.com/braidjs/braid/commit/346a00e))
- **sdui,core:** send an McpApp's tool input again when it changes ([4a39886](https://github.com/braidjs/braid/commit/4a39886))

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.10.0 (2026-12-07)

### 🚀 Features

- **console:** @braidlabs/console/tiles — move, edge resize, keyboard, pop-out; Starport on it ([#90](https://github.com/braidjs/braid/pull/90))
- **core:** @braidlabs/core/mcp-app — host MCP App views inline on the untrusted tier ([61dd72f](https://github.com/braidjs/braid/commit/61dd72f))
- **examples:** Starport shows events crossing boundaries, popped-out windows included ([b4cb5f6](https://github.com/braidjs/braid/commit/b4cb5f6))
- **gateway:** streaming fragments outlive timeoutMs, and stop when the client leaves ([910ec39](https://github.com/braidjs/braid/commit/910ec39))
- **gateway:** sandbox origin — serve the MCP Apps proxy page, and nothing else, there ([f83b65e](https://github.com/braidjs/braid/commit/f83b65e))
- **gateway:** kind: 'mcp' — an MCP server held to less than a fragment ([ad6adc8](https://github.com/braidjs/braid/commit/ad6adc8))
- **sdui:** @braidlabs/sdui core, and the plan for a server-driven UI CMS ([#91](https://github.com/braidjs/braid/pull/91))
- **sdui:** first-class A2UI v1.0 — projection, prerendered variants, Braided web renderer ([#93](https://github.com/braidjs/braid/pull/93))
- **sdui:** A2UI over MCP — capabilities, tool results, reserved tools ([996d34f](https://github.com/braidjs/braid/commit/996d34f))
- **sdui:** <a2ui-surface> over MCP, and callAgentFunction ([72522ff](https://github.com/braidjs/braid/commit/72522ff))
- **sdui:** structuredContent binds to the surface the tool names, when the result names none ([41765ff](https://github.com/braidjs/braid/commit/41765ff))

### 🩹 Fixes

- **core:** an untrusted realm aborted mid-handshake stops waiting at once ([5b80083](https://github.com/braidjs/braid/commit/5b80083))
- **core,gateway:** an MCP App's policy can no longer be put behind its own markup ([652ac49](https://github.com/braidjs/braid/commit/652ac49))
- **core,gateway:** toolInfo only for a tool the view accepts; comment placement ([7da3270](https://github.com/braidjs/braid/commit/7da3270))
- **deps:** in-range lockfile updates for cross-spawn, dompurify, http-proxy-middleware, terser ([9efdc99](https://github.com/braidjs/braid/commit/9efdc99))
- **deps:** ws 8.23.1, and override the copy @nestjs/platform-ws pins ([046be34](https://github.com/braidjs/braid/commit/046be34))
- **deps:** override websocket-driver to 0.8.3 under sockjs ([7769d82](https://github.com/braidjs/braid/commit/7769d82))
- **examples:** review findings — Traffic lines in the order they happened; hardened state ([3d801a3](https://github.com/braidjs/braid/commit/3d801a3))
- **gateway:** read fragment markup as the browser does — a spec rewriter that is a real boundary ([#94](https://github.com/braidjs/braid/pull/94))
- **gateway:** never coalesce an event stream or an MCP session's request ([f24f1d7](https://github.com/braidjs/braid/commit/f24f1d7))
- **gateway,core:** sandbox origin matched by Host, sockets refused there; view hardening ([f8b544e](https://github.com/braidjs/braid/commit/f8b544e))
- **sdui:** size limits that hold, and a state check that parses ([#92](https://github.com/braidjs/braid/pull/92))
- **sdui:** A2UI over MCP — tighter reading, and request meta that keeps the client's own ([3166b12](https://github.com/braidjs/braid/commit/3166b12))
- **sdui:** <a2ui-surface> over MCP — no error loops, no stuck calls, bounded data models ([988d560](https://github.com/braidjs/braid/commit/988d560))
- **sdui:** a2uiClientCapabilities keeps the client's own extensions; tool results name their structuredContent surface ([506d6ae](https://github.com/braidjs/braid/commit/506d6ae))
- **sdui:** quiet surfaces end when a person acts; data models bounded by values, largest left off first ([0dea64c](https://github.com/braidjs/braid/commit/0dea64c))

### ❤️ Thank You

- Jeff @Jefftopia
- Jeff Smith @Jefftopia

## 0.9.0 (2026-11-11)

### 🚀 Features

- **core,console:** a header slot for host chrome; spans, moves and snapshots in workspace layouts ([0925d43](https://github.com/braidjs/braid/commit/0925d43))
- **examples:** Starport tiles you can move, resize and pop out, and a seams view ([3478e44](https://github.com/braidjs/braid/commit/3478e44))

### 🩹 Fixes

- code review — keep popped-out apps across a desk reload; robust drags; a move without dragging ([c4966ca](https://github.com/braidjs/braid/commit/c4966ca))
- **examples:** goal check — tests that can fail, and a popped-out window that reloads keeps its app ([62549d4](https://github.com/braidjs/braid/commit/62549d4))
- **examples,core:** security review — a popped-out app comes back only to the desk that sent it ([93ba9be](https://github.com/braidjs/braid/commit/93ba9be))

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.8.1 (2026-11-11)

### 🚀 Features

- **examples:** Starport, a workspace of five apps with intents and layouts ([c179426](https://github.com/braidjs/braid/commit/c179426))
- **examples:** Starport as static files, with the gateway in a service worker ([7669723](https://github.com/braidjs/braid/commit/7669723))

### 🩹 Fixes

- **examples:** review findings — a malformed request no longer stops Starport; close from the dock ([df99c5a](https://github.com/braidjs/braid/commit/df99c5a))
- **examples:** Starport keeps a restored course, and its README says what runs today ([f931120](https://github.com/braidjs/braid/commit/f931120))
- **examples:** review findings — Starport's build clears only its own output; real boundary checks; shared departures ([c1559d5](https://github.com/braidjs/braid/commit/c1559d5))
- **examples:** a malformed request no longer stops the sw-gateway server ([be73d1b](https://github.com/braidjs/braid/commit/be73d1b))
- **examples:** Starport fits a phone ([a33c6e6](https://github.com/braidjs/braid/commit/a33c6e6))
- **fdc3:** declare uuid, which the FINOS agent proxy imports and does not declare ([e1998bb](https://github.com/braidjs/braid/commit/e1998bb))
- **gateway:** refuse a path separator or dot segment hidden by percent-encoding ([87857d0](https://github.com/braidjs/braid/commit/87857d0))
- **gateway:** close the rest of the hidden-separator family; function endpoints too ([4becf05](https://github.com/braidjs/braid/commit/4becf05))

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.8.0 (2026-11-11)

### 🚀 Features

- ask before a navigation loses a fragment's unsaved work ([0d33e7c](https://github.com/braidjs/braid/commit/0d33e7c))
- per-fragment IndexedDB and Cache Storage, with Storage Buckets ([9bcdd7c](https://github.com/braidjs/braid/commit/9bcdd7c))
- **console:** design a workspace area into a shell ([9462451](https://github.com/braidjs/braid/commit/9462451))
- **core:** a slot that moves keeps its fragment running ([dd1aba0](https://github.com/braidjs/braid/commit/dd1aba0))
- **core:** run on hosts that enforce Trusted Types ([35da155](https://github.com/braidjs/braid/commit/35da155))
- **core:** lift a fragment's portals into the top layer (opt-in) ([a1ac1fc](https://github.com/braidjs/braid/commit/a1ac1fc))
- **core:** give the realmGlobals hook the slot a fragment boots in ([9ffaf62](https://github.com/braidjs/braid/commit/9ffaf62))
- **fdc3:** add client and server preference stores ([7bfc04b](https://github.com/braidjs/braid/commit/7bfc04b))
- **fdc3:** launch apps, resolve intents, keep preferences and layouts ([3c4401e](https://github.com/braidjs/braid/commit/3c4401e))
- **gateway:** Speculation Rules from the registry (opt-in) ([0d7afed](https://github.com/braidjs/braid/commit/0d7afed))
- **gateway:** serve per-user preferences at /__braid/preferences ([80a70ac](https://github.com/braidjs/braid/commit/80a70ac))
- **registry:** a Cache Storage snapshot store, so the console can edit behind the service-worker gateway ([40892d8](https://github.com/braidjs/braid/commit/40892d8))
- **sw:** @braidlabs/sw/gateway, the gateway run inside the service worker ([aa4eba9](https://github.com/braidjs/braid/commit/aa4eba9))
- **sw:** start the worker only for what it answers (static routes) ([508e8e9](https://github.com/braidjs/braid/commit/508e8e9))

### 🩹 Fixes

- storage buckets never delete what is not theirs, and sign-out clears them ([0175841](https://github.com/braidjs/braid/commit/0175841))
- the leave guard asks once, sees shadow DOM, and can be scoped ([42715b7](https://github.com/braidjs/braid/commit/42715b7))
- a partition with only cached data stays put, and bucket names fit ([4f7ad4c](https://github.com/braidjs/braid/commit/4f7ad4c))
- review findings — framework-owned workspace areas, late containers, in-worker API hardening ([44e3ad6](https://github.com/braidjs/braid/commit/44e3ad6))
- review findings — prove the plain event was dispatched, cover compat events in the guide ([b52ee65](https://github.com/braidjs/braid/commit/b52ee65))
- **angular-workflow:** scope drafts to the signed-in person ([574cd2e](https://github.com/braidjs/braid/commit/574cd2e))
- **angular-workflow:** a new person gets a fresh run, and no scope keeps nothing ([6b95fb5](https://github.com/braidjs/braid/commit/6b95fb5))
- **cli,console:** generated gateways read NODE_ENV for their mode ([fc0a67e](https://github.com/braidjs/braid/commit/fc0a67e))
- **console:** say what the workspace does, not more ([faecfc5](https://github.com/braidjs/braid/commit/faecfc5))
- ⚠️  **core:** refuse non-https untrusted src and normalize sandbox tokens ([6adc2ca](https://github.com/braidjs/braid/commit/6adc2ca))
- ⚠️  **core:** an untrusted fragment with no context grant reads nothing ([2fbef3d](https://github.com/braidjs/braid/commit/2fbef3d))
- ⚠️  **core:** refuse allow-popups-to-escape-sandbox; load the URL checked ([7ce05df](https://github.com/braidjs/braid/commit/7ce05df))
- ⚠️  **core:** connect untrusted fragments from an opaque origin ([6fb5881](https://github.com/braidjs/braid/commit/6fb5881))
- **core:** reboot a moved slot whose boot no longer holds ([5d36f96](https://github.com/braidjs/braid/commit/5d36f96))
- **core:** claim the braid policy first, and bless only neutralized scripts ([ba57fc7](https://github.com/braidjs/braid/commit/ba57fc7))
- **core:** lifted portals survive reuse, keep their anchors, spare dialogs ([e0181b9](https://github.com/braidjs/braid/commit/e0181b9))
- **core:** dirtySlots counts its root, so a ShadowDom view's host finds its slots ([d9b06da](https://github.com/braidjs/braid/commit/d9b06da))
- **core:** the overlay reset loses to a fragment's layered styles ([9501ef8](https://github.com/braidjs/braid/commit/9501ef8))
- **core:** keep a fragment's neutralized SVG scripts ([0ec5dc2](https://github.com/braidjs/braid/commit/0ec5dc2))
- **core:** a moved slot shows its lifted overlays again ([7ec60b0](https://github.com/braidjs/braid/commit/7ec60b0))
- **data:** let the outbox follow the signed-in person ([efc863e](https://github.com/braidjs/braid/commit/efc863e))
- **data:** keep each queued entry in its own partition through a flush ([9c055d4](https://github.com/braidjs/braid/commit/9c055d4))
- **data:** sign-in waits for a purge, and the event queue follows the user ([a4fb920](https://github.com/braidjs/braid/commit/a4fb920))
- **data:** switchTenant takes the purge lock and notices an ended session ([b906173](https://github.com/braidjs/braid/commit/b906173))
- **fdc3:** decide launch or reuse in open(), so quick raises mount once ([ba097d7](https://github.com/braidjs/braid/commit/ba097d7))
- **fdc3:** offer only launches for newInstance raises again ([b552586](https://github.com/braidjs/braid/commit/b552586))
- **fdc3:** send a held intent to the instance launched for it ([1880daa](https://github.com/braidjs/braid/commit/1880daa))
- **fdc3:** decide launch or wait from the held intent itself ([8e8f53b](https://github.com/braidjs/braid/commit/8e8f53b))
- **gateway:** promote Angular's CSP-nonce deferred stylesheet media ([c087f39](https://github.com/braidjs/braid/commit/c087f39))
- ⚠️  **gateway:** default mode to production so access rules always apply ([bd30221](https://github.com/braidjs/braid/commit/bd30221))
- **gateway:** ask for development mode where local examples need it ([e29f719](https://github.com/braidjs/braid/commit/e29f719))
- **gateway:** run in a browser's fetch: unpinnable codings, opaque shells ([fcaf478](https://github.com/braidjs/braid/commit/fcaf478))
- **gateway:** speculation without buffering, and narrower rules ([0be7e4e](https://github.com/braidjs/braid/commit/0be7e4e))
- **gateway:** enforce preference quotas inside the write; refuse by Origin ([06e9e4c](https://github.com/braidjs/braid/commit/06e9e4c))
- **registry:** see route overlaps through a slash an optional part owns ([2c7c0b0](https://github.com/braidjs/braid/commit/2c7c0b0))
- **sw:** offline composition keeps nothing no-store, and clears at sign-out ([136be18](https://github.com/braidjs/braid/commit/136be18))
- **sw:** routes match what the workers register, and skip offline ([f381377](https://github.com/braidjs/braid/commit/f381377))

### ⚠️  Breaking Changes

- **core:** connect untrusted fragments from an opaque origin  ([6fb5881](https://github.com/braidjs/braid/commit/6fb5881))
  allow-same-origin is refused for untrusted fragments,
  and so is allow-popups-to-escape-sandbox. Every untrusted frame now runs
  in an opaque origin. That was the only configuration that connected
  before, so for a vendor page that relied on it:
  - document.cookie, localStorage, sessionStorage and IndexedDB are
    unavailable;
  - module scripts and other CORS-mode subresources need
    Access-Control-Allow-Origin;
  - its own API calls go out with `Origin: null` and no cookies;
  - it cannot mount a nested untrusted fragment.
  See "What the opaque origin means for a vendor's page" in
  docs/braid-boundary.md.
- **core:** refuse allow-popups-to-escape-sandbox; load the URL checked  ([7ce05df](https://github.com/braidjs/braid/commit/7ce05df))
  untrusted fragments can no longer be granted
  allow-popups-to-escape-sandbox. allow-popups alone still opens windows,
  which stay sandboxed.
- **core:** an untrusted fragment with no context grant reads nothing  ([2fbef3d](https://github.com/braidjs/braid/commit/2fbef3d))
  an untrusted fragment whose capabilities declare no `context.read` now receives no context. List the keys it may read in `capabilities.context.read`.
- **core:** refuse non-https untrusted src and normalize sandbox tokens  ([6adc2ca](https://github.com/braidjs/braid/commit/6adc2ca))
  an untrusted `src` must be https:, or http: on localhost, 127.0.0.1 or [::1]. Sandbox tokens the HTML standard does not define, which browsers ignored, now throw slot-config.
- **gateway:** default mode to production so access rules always apply  ([bd30221](https://github.com/braidjs/braid/commit/bd30221))
  a gateway created without `mode` is now a production
  gateway. Pass `mode: 'development'` for local work that relies on the
  access bypass, unfiltered discovery, verbose errors or the Origin rewrite.

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.7.1 (2026-11-02)

### 🚀 Features

- **angular:** report settled after the first screen has loaded ([b014d37](https://github.com/braidjs/braid/commit/b014d37))
- **core:** settled signal on fragment-slot, separate from liveness ([b3996cf](https://github.com/braidjs/braid/commit/b3996cf))

### 🩹 Fixes

- **angular:** tolerate a host env without settled; note zone timers ([f042088](https://github.com/braidjs/braid/commit/f042088))
- **compat:** let custom elements' own insertion overrides run in fragments ([9ab567a](https://github.com/braidjs/braid/commit/9ab567a))
- **compat:** delegate past every boundary's stamp; bound definition waiters ([7a9e3dc](https://github.com/braidjs/braid/commit/7a9e3dc))
- **gateway:** promote deferred stylesheets instead of leaving them print-only ([6156d05](https://github.com/braidjs/braid/commit/6156d05))
- **gateway:** drop wire framing headers from decoded upstream responses ([6cdde57](https://github.com/braidjs/braid/commit/6cdde57))
- **gateway:** harden upstream framing and the deferred stylesheet match ([3357435](https://github.com/braidjs/braid/commit/3357435))
- **gateway:** never trust a fetched length under any coding; strict writes ([204a43b](https://github.com/braidjs/braid/commit/204a43b))
- **gateway:** refuse an upstream coding that was not requested ([1f2ac8f](https://github.com/braidjs/braid/commit/1f2ac8f))

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.7.0 (2026-10-30)

### 🚀 Features

- **core:** per-fragment Web Storage for trusted fragments (capabilities.storage) ([a1faa26](https://github.com/braidjs/braid/commit/a1faa26))
- **core:** boot fragments on intent with a slot boot attribute ([89dde11](https://github.com/braidjs/braid/commit/89dde11))
- **core:** prefetchFragment starts a fragment's load before its slot exists ([6757b65](https://github.com/braidjs/braid/commit/6757b65))
- **core:** opt-in self-healing slots with initBraid({ recover }) ([e3755f5](https://github.com/braidjs/braid/commit/e3755f5))
- **core,gateway:** mount prerequisites — named things a fragment waits for before its code runs ([1508b13](https://github.com/braidjs/braid/commit/1508b13))
- **core,gateway:** opt-in capabilities.html for a fragment's own HTML writes ([cc49ffb](https://github.com/braidjs/braid/commit/cc49ffb))
- **core,react,angular:** optional loading states for booting fragments ([a505de0](https://github.com/braidjs/braid/commit/a505de0))
- **gateway,core:** per-fragment cookies for partitioned fragments ([786de89](https://github.com/braidjs/braid/commit/786de89))
- **gateway,core:** stream past slow fragments with stream: out-of-order ([ce652ef](https://github.com/braidjs/braid/commit/ce652ef))
- **gateway,core:** turn capabilities.network into a realm policy ([0c51912](https://github.com/braidjs/braid/commit/0c51912))
- **otel,gateway:** OpenTelemetry tracing of fragment fetches; safe baggage ([41f6159](https://github.com/braidjs/braid/commit/41f6159))
- **site:** serve the site at oss.braidcloud.com ([bffb5ba](https://github.com/braidjs/braid/commit/bffb5ba))

### 🩹 Fixes

- **core:** storage views answer to Storage.prototype; faster, safer echoes ([6cb00b6](https://github.com/braidjs/braid/commit/6cb00b6))
- **core:** cross-frame replies reach every listener style; script-set URLs resolve into the fragment ([9276e97](https://github.com/braidjs/braid/commit/9276e97))
- **core:** release failed boots, close slot races, tighten prefetch ([0d2011d](https://github.com/braidjs/braid/commit/0d2011d))
- **core:** bound recovery and skip what retrying cannot fix ([b8e254c](https://github.com/braidjs/braid/commit/b8e254c))
- **core:** parse sanitized writes in context, and close the audit's bypasses ([bf4b5ba](https://github.com/braidjs/braid/commit/bf4b5ba))
- **core:** run only what Braid neutralized, never what a fragment writes ([83d70e1](https://github.com/braidjs/braid/commit/83d70e1))
- **core:** mark host scripts started the browser's way, not by shadowing ([b2478c1](https://github.com/braidjs/braid/commit/b2478c1))
- **core,angular:** loading-state review fixes ([3e77812](https://github.com/braidjs/braid/commit/3e77812))
- **core,gateway:** script-set URLs use the gateway's base and never double-prefix; once means once ([efd93f4](https://github.com/braidjs/braid/commit/efd93f4))
- **core,gateway:** decide what runs by provenance, not by markers ([b3e5393](https://github.com/braidjs/braid/commit/b3e5393))
- **core,gateway:** never leave a host script the browser could run ([c6780dd](https://github.com/braidjs/braid/commit/c6780dd))
- **core,gateway,registry:** prerequisites review fixes ([20903df](https://github.com/braidjs/braid/commit/20903df))
- **gateway:** never coalesce two fragments' fetches into one response ([c74a7c2](https://github.com/braidjs/braid/commit/c74a7c2))
- **gateway:** fetch hooks always end, run the fetch, and baggage is matched safely ([f015f08](https://github.com/braidjs/braid/commit/f015f08))
- **gateway:** give a realm stub with a policy its own ETag ([c4af3de](https://github.com/braidjs/braid/commit/c4af3de))
- **gateway,core:** cookie scoping review fixes ([5fd9f31](https://github.com/braidjs/braid/commit/5fd9f31))
- **gateway,core:** deliver late markup only when it is complete and genuine ([ad40964](https://github.com/braidjs/braid/commit/ad40964))
- **gateway,core:** keep bad network entries from breaking startup ([359da14](https://github.com/braidjs/braid/commit/359da14))
- **otel:** one trace context per fragment request, the fetch span active, no context baggage ([cc8fae8](https://github.com/braidjs/braid/commit/cc8fae8))
- **site:** write llms.txt and llms-full.txt as ASCII ([dcf35c6](https://github.com/braidjs/braid/commit/dcf35c6))
- **site:** name astral characters whole in the ASCII guard ([17e705a](https://github.com/braidjs/braid/commit/17e705a))
- **site:** spell em dashes as "--" in the llms files ([6b47dcb](https://github.com/braidjs/braid/commit/6b47dcb))

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.6.0 (2026-10-27)

### 🚀 Features

- ⚠️  **fdc3:** report FDC3 3.0, refuse close() and newInstance:true at once ([2cf7d68](https://github.com/braidjs/braid/commit/2cf7d68))
- **site:** the public site, as static files with no gateway ([e34c799](https://github.com/braidjs/braid/commit/e34c799))
- **site:** "Interested in hosted Braid? Get in touch." on every page ([f444259](https://github.com/braidjs/braid/commit/f444259))
- **site:** a working contact form on a Cloudflare Worker ([089ae5c](https://github.com/braidjs/braid/commit/089ae5c))
- **site:** run the contact form as an AWS Lambda ([f3a4ce2](https://github.com/braidjs/braid/commit/f3a4ce2))
- **site:** a local dev server with a working contact form ([af8d410](https://github.com/braidjs/braid/commit/af8d410))
- **site:** the AWS stack for hosting and the contact form, in CDK ([e765d45](https://github.com/braidjs/braid/commit/e765d45))
- **site:** canonical URLs, share cards and JSON-LD ([1731aad](https://github.com/braidjs/braid/commit/1731aad))
- **site:** robots.txt, sitemap and llms.txt for crawlers ([64f6f5b](https://github.com/braidjs/braid/commit/64f6f5b))

### 🩹 Fixes

- **deps:** clear four high advisories published since the last audit ([4de9c1a](https://github.com/braidjs/braid/commit/4de9c1a))
- **fdc3:** match intent listeners by context type, as FDC3 3.0 does ([997a3dc](https://github.com/braidjs/braid/commit/997a3dc))
- **site:** keep live sections on screen, hide seams, fit phones ([3048006](https://github.com/braidjs/braid/commit/3048006))
- **site:** harden the preview server and the build's output guard ([90f2266](https://github.com/braidjs/braid/commit/90f2266))
- **site:** act on code review — dead CTA, anchor checks, contract, a11y ([d330850](https://github.com/braidjs/braid/commit/d330850))
- **site:** quieter nav — four links, two buttons, hosted line in the dateline ([5878124](https://github.com/braidjs/braid/commit/5878124))
- **site:** drop the date from the masthead dateline ([0b49751](https://github.com/braidjs/braid/commit/0b49751))
- **site:** give nav links a full-size click target ([c746cc2](https://github.com/braidjs/braid/commit/c746cc2))
- **site:** act on the security and code reviews of the contact form ([aa8fff5](https://github.com/braidjs/braid/commit/aa8fff5))
- **site:** CI can only publish content; close the Function URL bypass ([4328f8e](https://github.com/braidjs/braid/commit/4328f8e))
- **site:** trust GitHub's immutable OIDC subject for the publish role ([384558f](https://github.com/braidjs/braid/commit/384558f))
- **site:** let the publish role create Amplify deployments ([e654795](https://github.com/braidjs/braid/commit/e654795))
- **site:** make the llms-full converter strict, and its checks honest ([119d3a0](https://github.com/braidjs/braid/commit/119d3a0))

### ⚠️  Breaking Changes

- **fdc3:** report FDC3 3.0, refuse close() and newInstance:true at once  ([2cf7d68](https://github.com/braidjs/braid/commit/2cf7d68))
  the agent reports FDC3 3.0, and the FINOS 3.0 directory drops
  records whose optional fdc3Version range excludes 3.0.

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.5.0 (2026-10-23)

### 🚀 Features

- **core:** realmGlobals — per-fragment values on a trusted fragment's realm ([e5ebf03](https://github.com/braidjs/braid/commit/e5ebf03))
- **core:** replay the current context value to a subscriber that asks ([ae2a7ac](https://github.com/braidjs/braid/commit/ae2a7ac))
- ⚠️  **core:** context subscribe replays the current value by default ([a251ab5](https://github.com/braidjs/braid/commit/a251ab5))
- **data:** channel state that persists across reloads ([42d6cbd](https://github.com/braidjs/braid/commit/42d6cbd))
- **data:** intents reach handlers in other realms on the page ([00659e2](https://github.com/braidjs/braid/commit/00659e2))
- **fdc3:** @braidlabs/fdc3, an FDC3 2.2 Desktop Agent for Braid pages ([7b2688a](https://github.com/braidjs/braid/commit/7b2688a))
- **registry:** endpointOrigins — an allowlist for where fragment endpoints may point ([fa39e58](https://github.com/braidjs/braid/commit/fa39e58))
- **registry:** serve the registry as an FDC3 App Directory ([7beef57](https://github.com/braidjs/braid/commit/7beef57))
- **registry,console:** page snapshot history, so rollback reaches past 25 ([7f7795d](https://github.com/braidjs/braid/commit/7f7795d))

### 🩹 Fixes

- **appd:** drop bad links instead of failing the listing; a directory-only read right ([144c648](https://github.com/braidjs/braid/commit/144c648))
- **console:** the fragment editor no longer overwrites newer publishes ([339ae03](https://github.com/braidjs/braid/commit/339ae03))
- **console:** keep fragment drafts across tabs, and ask before closing ([7a2a2a6](https://github.com/braidjs/braid/commit/7a2a2a6))
- **console:** ship the standalone app with a Content-Security-Policy ([08fa397](https://github.com/braidjs/braid/commit/08fa397))
- **console:** report editor dirtiness only when it changes ([3845303](https://github.com/braidjs/braid/commit/3845303))
- **console:** review fixes for CSP, permissions refetch and history paging ([eb32df6](https://github.com/braidjs/braid/commit/eb32df6))
- **core:** call the realmGlobals hook only for adapters that install it ([a1288ba](https://github.com/braidjs/braid/commit/a1288ba))
- **data:** page scope crosses a page's realms; late joiners get current state ([18023f2](https://github.com/braidjs/braid/commit/18023f2))
- **data:** set an intent call's error cause by hand for older TS libs ([25c7fb5](https://github.com/braidjs/braid/commit/25c7fb5))
- **data,core:** late join without a storm or false conflict; review fixes ([529792c](https://github.com/braidjs/braid/commit/529792c))
- **data,core:** harden cross-realm intents and persisted state from review ([203c566](https://github.com/braidjs/braid/commit/203c566))
- **fdc3:** harden the agent against review findings ([aabd608](https://github.com/braidjs/braid/commit/aabd608))
- **gateway:** make the App Directory projection conform to FDC3 2.2 AppD ([aeaa39a](https://github.com/braidjs/braid/commit/aeaa39a))
- **registry:** own shell routes, so a team cannot answer another team's pages ([8db6143](https://github.com/braidjs/braid/commit/8db6143))
- **registry:** judge route scope as URLPattern reads it, not as written ([23e5619](https://github.com/braidjs/braid/commit/23e5619))
- **registry:** descriptor probes no longer read the server's network out ([7621528](https://github.com/braidjs/braid/commit/7621528))
- **registry:** cap write bodies, and require JSON from browsers ([e837d20](https://github.com/braidjs/braid/commit/e837d20))
- **registry:** judge shell-route ownership conservatively, not by sampling ([bec45cc](https://github.com/braidjs/braid/commit/bec45cc))
- **registry:** probe only allowed endpoints, and keep refused snapshots unservable ([78a9943](https://github.com/braidjs/braid/commit/78a9943))

### ⚠️  Breaking Changes

- **core:** context subscribe replays the current value by default  ([a251ab5](https://github.com/braidjs/braid/commit/a251ab5))
  code that called get() and then subscribe() handles the
  first value twice. Drop the get(), or pass { replay: false }.
  Also fixes the replay path reading `options.as` when no options were passed,
  which threw inside the guarded call and was only logged.

## 0.4.0 (2026-10-22)

### 🚀 Features

- **cli:** read the registry from a module with --source ([6ff452c](https://github.com/braidjs/braid/commit/6ff452c))
- **console:** query language and stable tag colors ([fbb81c1](https://github.com/braidjs/braid/commit/fbb81c1))
- **console:** generate host code for a shell in four frameworks ([136abb7](https://github.com/braidjs/braid/commit/136abb7))
- **console:** shells on the composition map ([f92c238](https://github.com/braidjs/braid/commit/f92c238))
- **console:** shell designer, history and rollback, and setup states ([de117d9](https://github.com/braidjs/braid/commit/de117d9))
- **console:** Shells and History tabs, and OIDC sign-in for the standalone app ([b0e5239](https://github.com/braidjs/braid/commit/b0e5239))
- **console:** mock Okta demo mode, seeded shell, and topology fixes ([90cd2c0](https://github.com/braidjs/braid/commit/90cd2c0))
- **core:** share named host globals with trusted fragments ([db93c14](https://github.com/braidjs/braid/commit/db93c14))
- **core:** share host globals with custom-element fragments ([32d18aa](https://github.com/braidjs/braid/commit/32d18aa))
- **gateway:** decide credential forwarding per fragment ([d6c0195](https://github.com/braidjs/braid/commit/d6c0195))
- **gateway:** cut off fragment requests that loop through gateways ([b41bb9d](https://github.com/braidjs/braid/commit/b41bb9d))
- **gateway:** pierce a page's routed fragment into an outlet slot ([8cdd204](https://github.com/braidjs/braid/commit/8cdd204))
- **gateway,registry:** hot re-pin — serve a new pin without a restart ([d0b52ec](https://github.com/braidjs/braid/commit/d0b52ec))
- **gateway,registry:** serve shells straight from their definition ([fda09e4](https://github.com/braidjs/braid/commit/fda09e4))
- **registry:** shells as data in snapshots, with ASCII grid layouts ([c9ee9de](https://github.com/braidjs/braid/commit/c9ee9de))
- **registry:** verified publisher, conflict check, permissions, and pin enforcement ([c7ab920](https://github.com/braidjs/braid/commit/c7ab920))
- **registry:** OIDC authorizer for the registry API (Okta and any JWKS issuer) ([021bdca](https://github.com/braidjs/braid/commit/021bdca))
- **registry:** compose team gateways into an org supergraph ([51713d4](https://github.com/braidjs/braid/commit/51713d4))
- **registry:** audit export — one event per attempted write, for a SIEM ([a37a55d](https://github.com/braidjs/braid/commit/a37a55d))
- **registry,console:** per-tag ownership — teams change only what carries their tag ([5b8f2bc](https://github.com/braidjs/braid/commit/5b8f2bc))
- **registry,console:** environments with promotion and approvals ([719a999](https://github.com/braidjs/braid/commit/719a999))
- **registry,console:** GitOps — publish by pull request ([c58ce0b](https://github.com/braidjs/braid/commit/c58ce0b))

### 🩹 Fixes

- one-line grid templates pasted from CSS, and half-typed query keys ([38d1b8a](https://github.com/braidjs/braid/commit/38d1b8a))
- stale HEAD after rollback, 401-only re-sign-in, mixed-row grid parsing ([d537aa9](https://github.com/braidjs/braid/commit/d537aa9))
- **cli:** keep --source runs from borrowing braid.config ([3ec4b2f](https://github.com/braidjs/braid/commit/3ec4b2f))
- **console:** HEAD badge spacing and a note on the plain-JS bare import ([1027451](https://github.com/braidjs/braid/commit/1027451))
- **console:** close codegen escapes, keep drafts, renew sessions, lazy panels ([3282093](https://github.com/braidjs/braid/commit/3282093))
- **core:** validate shared-global grants and pin boot order ([afaa3a2](https://github.com/braidjs/braid/commit/afaa3a2))
- **deps:** refresh in-range transitive dependencies with known CVEs ([b0a28bd](https://github.com/braidjs/braid/commit/b0a28bd))
- **deps:** upgrade Angular 22.2, Nx 23.3 and Nest to clear critical/high CVEs ([5da8ead](https://github.com/braidjs/braid/commit/5da8ead))
- **deps:** clear three high advisories published since the last audit ([695cbf9](https://github.com/braidjs/braid/commit/695cbf9))
- **docs:** contain mermaid render failures inside the diagram's component ([f846669](https://github.com/braidjs/braid/commit/f846669))
- **gateway:** keep credentials off websocket upgrades unless forwarded ([c8385f7](https://github.com/braidjs/braid/commit/c8385f7))
- **gateway:** name a proxied fragment once, not once per gateway ([ad2a098](https://github.com/braidjs/braid/commit/ad2a098))
- **gateway:** close the remaining credential and loop gaps ([6150a10](https://github.com/braidjs/braid/commit/6150a10))
- **gateway:** keep a late named slot from booting a second copy of the outlet's fragment ([d1f4ec1](https://github.com/braidjs/braid/commit/d1f4ec1))
- ⚠️  **gateway:** quiet unchanged reloads, and keep realm stubs off the boot path ([715c773](https://github.com/braidjs/braid/commit/715c773))
- **gateway,registry:** bound what a served shell may claim and load ([51524b7](https://github.com/braidjs/braid/commit/51524b7))
- **registry:** harden shells, OIDC and the write API after review ([c46e4c2](https://github.com/braidjs/braid/commit/c46e4c2))
- **registry:** bound what a subgraph's registry can declare ([8fde69f](https://github.com/braidjs/braid/commit/8fde69f))
- **registry:** audit every write path, and keep the webhook sink calm in an outage ([1632622](https://github.com/braidjs/braid/commit/1632622))
- **registry,console:** close ownership's race, route and input gaps ([a73f42c](https://github.com/braidjs/braid/commit/a73f42c))
- **registry,console:** make four-eyes approval hold ([6660784](https://github.com/braidjs/braid/commit/6660784))
- **registry,console:** GitOps publishing survives republish, size and hostile text ([cd7c9fb](https://github.com/braidjs/braid/commit/cd7c9fb))
- **security:** address review — vue/Nest fixes, isolate and fail-closed scanner ([5f81329](https://github.com/braidjs/braid/commit/5f81329))

### ⚠️  Breaking Changes

- **gateway:** quiet unchanged reloads, and keep realm stubs off the boot path  ([715c773](https://github.com/braidjs/braid/commit/715c773))
  BraidGateway gains required refreshRegistry() and
  close(), Breaker gains required forget(), and TelemetryEvent gains the
  'registry' kind. Code that implements or mocks BraidGateway or Breaker,
  or switches exhaustively over TelemetryEvent kinds, must add them.

### ❤️ Thank You

- Jeff Smith @Jefftopia

## 0.3.0 (2026-10-14)

### 🩹 Fixes

- **packaging:** declare or stop emitting every import a published package makes ([4060e71](https://github.com/braidjs/braid/commit/4060e71))

### ❤️ Thank You

- Claude
- Claude Opus 5.5

## 0.2.0 (2026-10-14)

### 🚀 Features

- **clu:** wip detangle ([e170cf1](https://github.com/braidjs/braid/commit/e170cf1))
- **data:** list the partitions in a collection ([81eae48](https://github.com/braidjs/braid/commit/81eae48))
- **data:** collection change feed and collection queries ([b464791](https://github.com/braidjs/braid/commit/b464791))
- **data:** a sessionStorage record driver ([6e1fb62](https://github.com/braidjs/braid/commit/6e1fb62))
- **docs,bindings:** new bindings and new docs ([4322f97](https://github.com/braidjs/braid/commit/4322f97))
- **gateway:** add documentPath manifest field for SPAs on static origins ([18a4ab4](https://github.com/braidjs/braid/commit/18a4ab4))
- **gateway,core:** basePath for hosts mounted under a path ([b6c19b2](https://github.com/braidjs/braid/commit/b6c19b2))
- **gateway,core:** follow a fragment's login redirect as a page navigation (opt-in) ([b6809c8](https://github.com/braidjs/braid/commit/b6809c8))

### 🩹 Fixes

- **core:** refuse redirects on the fragment document fetch ([212f17b](https://github.com/braidjs/braid/commit/212f17b))
- **data:** review fixes for the collection feed and session driver ([3db9d9a](https://github.com/braidjs/braid/commit/3db9d9a))
- ⚠️  **gateway:** stop forwarding caller credentials to fragment endpoints ([2c4ebdc](https://github.com/braidjs/braid/commit/2c4ebdc))
- **gateway:** keep endpoint requests on the endpoint's origin ([17c7ef2](https://github.com/braidjs/braid/commit/17c7ef2))
- **gateway:** remove inline frame documents from fragment markup ([720f577](https://github.com/braidjs/braid/commit/720f577))
- **gateway:** prepare every /__braid/doc/ body, whatever its content-type ([18a6a86](https://github.com/braidjs/braid/commit/18a6a86))
- **gateway:** parse attributes as the browser does; review fixes ([7396d43](https://github.com/braidjs/braid/commit/7396d43))
- **gateway,core:** reject basePaths that can never match; document basePath ([45cddea](https://github.com/braidjs/braid/commit/45cddea))

### 🔥 Performance

- **core:** report a compat fragment ready without waiting on its images ([ddbb028](https://github.com/braidjs/braid/commit/ddbb028))
- **core:** load one realm stub per fragment, not one per route ([019ec0e](https://github.com/braidjs/braid/commit/019ec0e))
- **core:** paint a client-fetched fragment before its realm boots ([e21b54f](https://github.com/braidjs/braid/commit/e21b54f))
- **gateway:** let fragment assets revalidate with 304s ([dc01066](https://github.com/braidjs/braid/commit/dc01066))
- **gateway:** don't tee a coalesced fetch nobody joined ([bb14854](https://github.com/braidjs/braid/commit/bb14854))
- **gateway:** stream a pierced page as soon as the shell responds ([bdc5a73](https://github.com/braidjs/braid/commit/bdc5a73))
- **gateway:** prefetch a pierced fragment's scripts before it boots ([05d7de4](https://github.com/braidjs/braid/commit/05d7de4))
- **sw:** use navigation preload for navigations the worker handles ([c3dac47](https://github.com/braidjs/braid/commit/c3dac47))

### ⚠️  Breaking Changes

- **gateway:** stop forwarding caller credentials to fragment endpoints  ([2c4ebdc](https://github.com/braidjs/braid/commit/2c4ebdc))
  `Cookie` and `Authorization` are no longer sent to fragment
  endpoints. Set `forwardCredentials: true` to restore the old behaviour.
  `fetchFragment` builds `new Request(url, request)`, which copies every header.
  It removed the caching validators and set the x-forwarded pair, but nothing
  removed the caller's credentials — so every fragment endpoint in a registry
  received the session that authenticates the user to the shell's origin.
  A fragment endpoint is a URL from the registry: frequently a different team,
  often a different company. Forwarding those headers hands each of them the
  ability to act as that user against the shell. That is the trust boundary
  between a host and the fragments it composes, and it should not be crossed by
  default.
  A fragment that needs to know who is asking should get something scoped to it.
  So `additionalHeaders` now also accepts a function of the incoming request,
  for a per-caller identity assertion or trace id — a static Record is read once
  at construction and has nowhere to put one.
  That second change opened a leak, which is the reason the coalescing key moved
  too. `singleFlightKey` is computed from the *outbound* request and read only
  cookie/authorization/user-agent/negotiation; a per-caller header added by
  `additionalHeaders` varied while the key did not, so two callers would have
  shared one fragment render. The key now includes the names the gateway itself
  added. Mutation-checked: reverting that one argument fails the new test.
  The same reasoning changes an existing expectation in the other direction.
  With credentials stripped, two signed-in callers produce a byte-identical
  fragment request, so coalescing them is correct rather than a leak — the
  endpoint cannot tell them apart. `does not coalesce across different sessions`
  became a pair of tests covering both directions.
  219 gateway tests, 17 projects green.

### ❤️ Thank You

- Claude
- Claude Opus 5
- Claude Opus 5.5
- Claude Sonnet 5.5
- Jeff Smith @Jefftopia
- Jeffrey Smith @Jefftopia

## 0.1.1 (2026-08-23)

### 🚀 Features

- **braid:** add demo ([b2dcd2e](https://github.com/braidjs/braid/commit/b2dcd2e))
- **coalesce:** add coalescing to gateway ([9b40d73](https://github.com/braidjs/braid/commit/9b40d73))
- **data:** WIP event bus ([badef28](https://github.com/braidjs/braid/commit/badef28))
- **docs:** improve docs ([29999ac](https://github.com/braidjs/braid/commit/29999ac))
- **docs:** add image ([77d73af](https://github.com/braidjs/braid/commit/77d73af))
- **fdc3:** start adding fdc3 ([f2c6e78](https://github.com/braidjs/braid/commit/f2c6e78))
- **store:** add demo ([8f5b504](https://github.com/braidjs/braid/commit/8f5b504))
- **tutorials:** step-by-step tutorials for core, build, angular-core, and angular-data — served through federation ([885ddd4](https://github.com/braidjs/braid/commit/885ddd4))

### 🩹 Fixes

- **release:** push the changelog commit and version tag after publishing ([6c7c31a](https://github.com/braidjs/braid/commit/6c7c31a))
- **release:** build Angular libs in partial compilation mode ([414427c](https://github.com/braidjs/braid/commit/414427c))

### ❤️ Thank You

- Claude Fable 5
- Jeffrey Smith @Jefftopia