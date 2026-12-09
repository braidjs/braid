# @braidlabs/core

The foundational Braid client runtime. Compose independently deployed frontend apps into one cohesive page: one origin, one layout, and one accessibility tree, while each application retains its own isolated JavaScript realm, framework version, dependencies, and deployment schedule.

---

## Installation

```bash
npm install @braidlabs/core
```

---

## Key Primitives & Architecture

```mermaid
flowchart LR
  subgraph HostApp ["Host Application"]
    Slot["<fragment-slot name='billing'>"]
    ShadowRoot["Shadow Root (#shadow-root)"]
  end

  subgraph Realm ["Hidden Iframe Realm"]
    JS["Fragment App Runtime"]
    Facade["Proxy Document & Window Facade"]
  end

  Slot --> ShadowRoot
  Slot --> Realm
  JS --> Facade
  Facade -.->|DOM Projection & Events| ShadowRoot
```

### 1. The `<fragment-slot>` Element

`<fragment-slot>` is the custom HTML element that marks insertion points in the host page. It handles:

- **Shadow Root Lifecycle:** Creates and manages open Shadow Roots (including Declarative Shadow DOM adoption from SSR piercing).
- **Realm Creation:** Spawns and manages hidden, same-origin iframe execution realms.
- **Dynamic Props & Events:** Translates host properties into the fragment and bubbles fragment events.

### 2. Execution Realms

Braid uses hidden, same-origin iframes as synchronous, DOM-capable JavaScript execution contexts:

| Realm Kind      | URL Scheme            | Session History Impact        | Typical Use Case                           |
| :-------------- | :-------------------- | :---------------------------- | :----------------------------------------- |
| `compat-http`   | `/__braid/frag/:id/…` | Managed via `replaceState`    | Legacy applications with zero code changes |
| `contract-blob` | `blob:`               | None (Zero history pollution) | Modern contract-mode fragments             |
| `sandbox`       | Cross-origin URL      | Isolated                      | Untrusted third-party widgets              |

The `sandbox` realm (`trust="untrusted"`) is a performance option as well as a security one. Under site isolation, a cross-_site_ frame gets its own renderer process, so a CPU-heavy fragment runs off the host's main thread. This needs a different registrable domain: a sibling subdomain shares the host's process. It doesn't apply on Android, where Chrome isolates only some sites, or in Safari. See [the trust tiers](../braid-boundary.md).

### 3. The Compat Adapter

For applications that cannot be altered during a migration, the **Compat Adapter** provides full browser emulation strictly contained inside that fragment's realm:

- **Zero Host Pollution:** Never modifies global variables (`window.*`), DOM prototypes, or listeners on the host page.
- **Document Facade:** Proxies `document.getElementById`, `querySelector`, and DOM insertions directly into the fragment's shadow root.
- **Script Neutralization:** Scripts rendered via SSR are neutralized into `<script type="inert">` so they do not execute on the host, then activated safely inside the realm.

---

## Host Integration API

Initialize Braid in your host application:

```ts
import { initBraid } from '@braidlabs/core';

// Initialize the runtime on the host page
initBraid({
  // Notify fragments on host navigation without patching host History API
  onHostNavigation: (notify) => {
    window.addEventListener('popstate', () => notify());
  },
  // Trusted fragments use the host's analytics instead of a realm-local copy
  sharedGlobals: ['dataLayer', 'adobeDataLayer', '_satellite', 'KAMPYLE'],
});
```

### Shared host globals

A compat fragment runs its JavaScript in a hidden same-origin realm. Without `sharedGlobals`, its
`window.adobeDataLayer.push(…)` goes into an array nobody watches. The usual workaround is a second
copy of the vendor script. Each listed name becomes an accessor on the fragment's realm window that
reads the host's property live and writes it back, bare identifiers included:
`var dataLayer = dataLayer || []` finds the host's array.

- **Trusted tier only.** Compat and custom-element fragments get the accessors. Untrusted
  (cross-origin) fragments ignore it, and so do contract fragments, whose host API is the contract.
- **Per fragment.** `capabilities.sharedGlobals` in the registry manifest or in
  `initBraid({ capabilities })` replaces the default. `[]` opts a fragment out.
- **Fragments can write these globals.** Initialize them on the host first.
- **It doesn't dedupe vendor scripts.** A fragment's own `<script src=".../launch.js">` still runs
  unless the fragment guards it with `if (!window._satellite)`.
- **Names the realm already defines are skipped,** with a dev-mode warning. That covers
  `location`, `document` and constructors.
- **Objects pushed from a fragment come from another realm,** so host code that checks
  `instanceof Object` on them sees `false`.
- **The accessor is configurable.** A fragment's `delete window.dataLayer` or
  `function dataLayer(){}` takes the name back into its own realm.
- **Grants ride on the realm stub,** which is cached for up to an hour. Revoking a registry grant
  reaches browsers on that schedule.

### Loading and fallback

A slot can carry host content for two moments: while its fragment boots, and if it fails.

```html
<fragment-slot name="orders" style="min-height: 320px">
  <div slot="loading" class="skeleton" aria-hidden="true" inert></div>
  <p slot="fallback">Orders are unavailable right now.</p>
</fragment-slot>
```

- **The loading content shows only while nothing of the fragment is on screen.** The slot must be
  `state="loading"` with nothing painted yet. It gives way the moment the fragment's document
  paints, which is usually before the fragment is `ready`. It also gives way on `error` (the
  fallback takes over) and on teardown. A server-rendered (pierced) fragment doesn't show it,
  because its content is already there. After `reload()`, the slot fetches afresh and can show it.
- **It suits documents that have something to show.** A fragment whose document is an empty app
  shell (`<div id="app"></div>` plus a bundle) paints that empty shell at once. The loading content
  then gives way to a blank area until the app renders. For such fragments, have the document
  carry its own skeleton inside `#app` for the app to replace, or server-render them.
- **After a delay.** It stays hidden for `--braid-loading-delay` (default `200ms`), so a fast boot
  never flashes it. Set the variable on `:root` or on one slot; `0s` shows it at once.
- **Optional.** Without a `slot="loading"` child, nothing changes. While its loading content may
  show (a client-built slot with a loading child, before first paint) the slot carries
  `aria-busy="true"`. Afterwards it puts back whatever `aria-busy` the host had set.
- **The host owns the look.**
  - Reserve the slot's size (`min-height`, `aspect-ratio`) so the swap to real content doesn't
    shift the page.
  - Mark skeletons `aria-hidden` and `inert`.
  - Keep shimmer animations inside `@media (prefers-reduced-motion: no-preference)`.
- **Before the runtime loads,** a `slot="loading"` child is ordinary light DOM and renders as
  such. Add `fragment-slot:not(:defined) > [slot] { display: none; }` to the host's CSS if it
  should wait for the runtime instead.
- **Not for untrusted fragments yet.** Their cross-origin frame doesn't show the loading slot.
- Listen to `braid:state` on the slot (it doesn't bubble) to follow every state change.

### A header of the host's own

A `slot="header"` child shows above the fragment: while it loads, once it is ready, and if it fails.
It is the host's markup in the host's document, so it is the place for a tile's title and controls
in a workspace.

```html
<fragment-slot name="chart">
  <div slot="header">Chart <button type="button">Pop out</button></div>
</fragment-slot>
```

- **It moves with the slot.** Reorder the slot and its header goes along; the fragment keeps
  running (see [Moving a slot](#moving-a-slot)).
- **The host styles it, mostly.** The header is light DOM, so the host's CSS applies. But the slot
  it shows through is in the fragment's shadow root, beside the fragment's own styles, so a
  fragment's broad rules (`slot { … }`, `* { color: … }`) can reach it. That is the trusted tier's
  namespace isolation, not a boundary: style the header explicitly rather than relying on inherited
  defaults.
- **Server-rendered slots have it from the first paint**, because the gateway writes it into the
  declarative shadow root, and it stays while a slot is idle or reloading.
- **Untrusted fragments too.** It sits above their frame.

### Booting on intent

By default a slot boots its fragment as soon as it connects. `boot` defers all of it: the realm
iframe, the document fetch, and the fragment's framework and app.

```html
<fragment-slot name="reviews" boot="visible" style="min-height: 480px"></fragment-slot> <fragment-slot name="cart" boot="interaction"></fragment-slot>
```

| `boot`            | Boots                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `eager` (default) | at once, as before                                                                              |
| `idle`            | after the page's `load`, when the browser is next idle, or 2 seconds after `load` at the latest |
| `visible`         | when the slot comes within one viewport of the screen                                           |
| `interaction`     | on the first hover, pointer, key or focus inside the slot, after the next paint                 |

- **Keep the page's main content eager.** A deferred slot's content waits for its trigger, so a
  fragment that holds the largest element on screen (the LCP element) should stay `eager`.
- **`interaction` is for server-rendered (pierced) slots.** Their content is on screen before any
  of the fragment's code runs, so there is something to interact with. A slot that was not pierced
  has nothing to show yet, so `interaction` behaves like `visible` there. The boot starts after the
  next paint, so its work does not slow the frame that answers the interaction itself.
- **Clicks and submits are held, not lost.** Until `braid:ready`, a click or submit inside the slot
  is cancelled: a link is not followed, a form is not posted. Once the fragment is ready, it is
  replayed on the same element, one action per element, one per task. Three anxious clicks on "Pay"
  become one.
  - The host's bubbling listeners see the action once, as the replay. Capturing listeners on
    `document` also see the cancelled original.
  - Typed text and focus need no replay, because they are already in the DOM the fragment adopts.
- **A replay is not the user's own event.** It is synthetic (`isTrusted` is false) and arrives a
  little later, so anything that needs a fresh user gesture will not work from it: opening a
  window, a file picker, the clipboard, a `target="_blank"` link. A replay that throws is logged
  under the fragment's name.
- **Replay needs the fragment to adopt its markup.** A fragment whose framework re-renders over
  the server-rendered DOM, rather than hydrating it, replaces the element that was clicked. That
  click is dropped, with a warning in dev mode.
- **A failed fragment lets go.** If the slot reaches `error` or `gone`, nothing is held any more.
  What was held is dropped, so the server-rendered links and the host's fallback content work again.
- **The listeners are the slot's own.** They sit on the slot's shadow root, and every one except
  `click` and `submit` is passive, so touch scrolling is never blocked. `visible` observes only the
  slot; `idle` waits for the window's `load` once, if the page has not loaded yet.
- **Read once.** `boot` is read when the slot connects, or, for a slot whose markup arrives late,
  when that markup does. `reload()` boots at once, whatever the slot was waiting for.

### Prefetching before a slot exists

On a page the gateway did not compose, typically a client-side navigation, a slot fetches its
fragment's document only once it mounts. `prefetchFragment` starts that work early, from a link's
hover or a router's preload hook:

```ts
import { clearPrefetchedFragments, prefetchFragment } from '@braidlabs/core';

link.addEventListener('pointerenter', () => prefetchFragment('billing', '/billing/invoices'));
signOutButton.addEventListener('click', () => clearPrefetchedFragments());
```

- **`route` is what the slot will render.** For a routed fragment that is the destination page's
  path; for a widget it is the slot's `src`.
- **The document is handed over once.** The next slot for that fragment and route to mount within
  10 seconds uses it and makes no document request of its own. After 10 seconds the request is
  aborted and dropped.
- **It was rendered for whoever was signed in.** Call `clearPrefetchedFragments()` when the user
  signs out or switches account, so a held document is never shown to the next one. It is also sent
  with the current page as its return URL: a fragment that answers with a login redirect sends the
  user back to the page they hovered on, not the one they were heading to.
- **Scripts go through the HTTP cache.** The scripts the document names in its fragment's own
  namespace, and only those, are added as `<link rel="prefetch">` in the CORS mode the realm will
  request them in, once each. Safari ignores `rel=prefetch`, so there only the document is early.
- **The realm stub is not prefetched.** A host-page prefetch does not satisfy the realm iframe's
  navigation in Chrome's cache, so it would only be fetched twice.
- **Compat fragments only.** Contract and untrusted fragments load no Braid document.

### Late, out-of-order fragments

A gateway can stream past a slow fragment's slot (manifest `stream: "out-of-order"`, see the gateway
docs). The slot arrives marked `data-braid-deferred`. The fragment's markup follows at the end of the
document inside a hidden `<braid-late>`, which `initBraid()` defines: it moves the markup into the
slot, and the slot then boots exactly as a pierced slot does. If the fragment failed, or the
document ends without its markup, the slot boots client-side.

- **Load the runtime early to paint late content as it arrives.** With a classic script in
  `<head>`, or a `type="module" async` one, each late fragment moves into its slot the moment its
  markup is parsed. With a `defer` or plain module script, the runtime only runs once the whole
  document has parsed, so every late fragment waits for the slowest one.
- **Only the gateway's markup is accepted.** The gateway pairs each deferred slot with its late
  markup through a token minted per response. Markup that does not carry it, sits anywhere but
  directly in `<body>`, or comes before its slot is removed unread. So a fragment's own HTML cannot
  fill another fragment's slot.
- **Reserve the slot's space.** Style `fragment-slot[data-braid-deferred]` as a skeleton of the
  fragment's usual size, so the content landing does not shift the page.

### Modals and menus that escape the slot (opt-in)

UI libraries render modals, menus and tooltips by appending to `document.body`, which normally escapes whatever clips the component that opened them. In a compat fragment, `document.body` is the fragment's own body inside the slot. So a host container with `overflow: hidden` clips the fragment's modal, and a transformed container becomes its fixed-position frame.

```html
<fragment-slot name="billing" overlays="top-layer"></fragment-slot>
```

- **What the fragment appends to its body after it mounts is lifted into the browser's top layer**, as a manual popover. It renders above and outside every ancestor's clipping, `content-visibility: auto` included. It stays where it was in the DOM: inside the fragment's shadow tree, styled by the fragment's stylesheets, its events handled by the fragment's own listeners. Removing it closes it, appending it again shows it again (libraries reuse their portal element), and moving it into the fragment's app makes it an ordinary element once more. Client-rendered and server-rendered (pierced) slots behave the same.
- **It is laid out against the page, not the slot**, as a body child would be. The browser's popover look (centred, bordered, padded) is undone by rules in a cascade layer ranked below everything of the fragment's, so the library's own styles win: unlayered, inline or in layers of their own, as Tailwind's are. A portal anchored by `right` or `bottom` stays anchored there.
- **It stacks by the order it was shown, not by `z-index`.** In the top layer, the most recently shown element is on top, and every lifted element is above all of the host's non-top-layer content, sticky headers and `z-index` modals included. Don't enable it for a fragment whose visual containment the host relies on.
- **Left alone:**
  - elements the fragment marks `popover` itself, which are the fragment's to show;
  - `<dialog>`, which has the top layer of its own through `showModal()`;
  - scripts, styles and other non-rendering elements;
  - everything in the body before mount, which is the fragment's own app.
- **Opt-in, because it changes positioning.** A fragment that appends its whole app to the body after it mounts would see the app lifted too.
- **A move keeps it open.** A move that takes the slot out of the page and puts it back (see [Moving a slot](#moving-a-slot)) closes every open popover inside it, so the slot shows what it lifted again. `moveBefore()` never closes them.
- **The attribute is read when the fragment boots.** Changing it on a running slot takes effect at the next reload.
- **Compat fragments only.** A contract fragment renders into `env.root` and can use `popover` itself.

### Skipping offscreen fragments

For a fragment below the fold, the browser can skip rendering it until it's near the viewport:

```css
fragment-slot.below-fold {
  content-visibility: auto;
  contain-intrinsic-size: auto 600px;
}
```

- **It clips.** `content-visibility: auto` brings paint containment, so anything the fragment draws outside its slot is cut off: dropdowns, tooltips, modals portaled to its body. Portals lifted with `overlays="top-layer"` escape it; everything else doesn't. Use it on slots whose content stays inside them, or together with `overlays="top-layer"`.
- **Reserve the space.** `contain-intrinsic-size: auto <height>` keeps the page from shifting while the fragment is skipped. `auto` remembers the real size once the fragment has rendered.

### Asking before leaving unsaved work

A fragment declares unsaved work with `env.setDirty(reason)`, and its slot holds it as `slot.dirty`. Braid can ask before a navigation loses it:

```ts
initBraid({ confirmLeave: (slots) => myDialog.confirm(`Leave ${slots.length} unsaved form(s)?`) });
```

- **Navigations to another document on this origin** wait while any slot is dirty, then go if `confirmLeave` resolves `true`. These are links, `location` changes and `navigation.navigate()` calls. This uses the Navigation API's `navigate` event, a listener on `navigation`, so nothing on the page is patched. Browsers without the API don't ask.
- **One question at a time.** A link clicked while the user is still answering doesn't open a second dialog: a yes goes to the last one clicked. The navigation is started again as it was, a push or a replace, with its history state.
- **Not held:** form posts, whose body would be lost when the navigation is started again; downloads; reloads; and back/forward, which can't be cancelled across documents. If you want the browser's own prompt for those, add a `beforeunload` handler, and check `leaveConfirmed()` so a navigation the user already said yes to isn't asked about twice:

  ```ts
  addEventListener('beforeunload', (event) => {
    if (dirtySlots().length && !leaveConfirmed()) event.preventDefault();
  });
  ```

- **Slots in shadow DOM count.** `dirtySlots()` looks inside every open shadow root, fragments' and components' alike (a Lit element, an Angular `ShadowDom` view).
- **Calling `initBraid` again** only changes the guard if it passes `confirmLeave`. Pass `null` to remove it.
- **Navigations inside a single-page app belong to its router.** Cancelling a router's own `pushState` would leave the router believing it navigated. Use the router's guard and `dirtySlots()` from `@braidlabs/core`, or `braidLeaveGuard` from `@braidlabs/angular`.

### Moving a slot

A slot can move without its fragment noticing. If you reorder a keyed list, reparent the slot in a framework, or append it to another container, the fragment keeps running. It keeps the same realm and the same state, and its document isn't fetched again. A slot only closes its fragment when it actually leaves the page.

- **"Moved" means put back by the same synchronous code that took it out.** A slot decides one microtask after it's disconnected. If it's connected again by then, it moved. If it isn't, it left: its fragment is closed and its unsaved work is negotiated, as before. If the slot comes back after an `await`, a timer or a later render, the fragment boots again. So `slot.state` only becomes `closing` one microtask after `remove()`.
- **`moveBefore()` keeps even more.** Where the browser supports it (Chromium today), `parent.moveBefore(slot, ref)` doesn't disconnect the slot at all. Focus inside the fragment, running CSS animations and transitions all carry over.
- **Some moves still reboot**, because what the fragment booted with no longer holds:
  - **An untrusted slot moved by anything other than `moveBefore`.** Its frame lives inside the slot, and the browser reloads a frame that is taken out of the page and put back.
  - **A slot renamed while it was out of the page.**
  - **A slot moved into another document.**
  - **A slot that had failed** (`error`, or `gone` without unsaved work): it gets the retry a remount always gave it.
- **Moving a slot into another fragment still has to obey that fragment's rules.** A slot that brings its own code (`entry`, or `trust="untrusted"`) is refused when it's moved into another fragment's DOM, just as it would have been refused there from the start.

### Recovering from transient failures (opt-in)

```ts
initBraid({ recover: true }); // or { attempts: 3, delayMs: 1000 }
```

- **What triggers a reboot.** A fragment that fails for a reason a retry can fix is rebooted after
  1, 4 and 16 seconds, at most three times. Fixable means:
  - its document fetch, realm, handshake, boundary or mount failed;
  - or it stopped answering (`gone`).
- **The limits.** At most 10 attempts may be configured, and no wait exceeds five minutes.
- **What never retries.** Each of these fails the same way every time:
  - a misconfigured slot;
  - an adapter this client lacks;
  - a contract the host and fragment cannot agree on;
  - a context version that cannot be bridged;
  - a failed prerequisite;
  - a user who is not entitled;
  - a document that answered with a redirect or a 4xx (other than 408 and 429).
- **Unsaved work is left alone.** A fragment that goes `gone` while it has declared unsaved work
  (`braid:dirty`) is not rebooted, because it may come back with that work.
- **Each reboot is announced.** The slot dispatches `braid:recovering` with
  `{ fragmentId, attempt, delayMs, reason }` before it waits. The host's fallback content shows in
  the meantime, as it would without recovery.
- **The budget lasts until the slot is removed or the host reloads it.** Either of those cancels a
  pending reboot and restores the full budget. A slot that recovers on its own keeps what it spent.
- **State is not restored.** The rebooted fragment starts fresh, like any reload.
- **Off by default.** Without `recover`, a failed slot stays failed until the host reloads it.

### Sanitizing a fragment's own HTML writes (opt-in)

The gateway neutralizes the markup a fragment _sends_: no handler, script, `javascript:` frame or
meta refresh in its server-rendered HTML runs in the host page. Markup a compat fragment's code
_writes_ at runtime has had no such treatment. `el.innerHTML = untrusted` with an `<img onerror>`
compiles that handler in the host page's realm, because the element belongs to the host document.
An XSS in one fragment becomes script in the shell.

`capabilities.html`, from the registry manifest or `initBraid({ capabilities })`, applies rules
like the gateway's to those writes:

```jsonc
"capabilities": { "html": "report" }   // then "sanitize"
```

- **`"sanitize"` removes what could run, or make Braid run something:**
  - every `<script>`, data blocks included (the compat boundary would run a `type="inert"` one in
    the realm);
  - `on*` attributes;
  - `javascript:` URLs in `href`, `src`, `action`, `formaction`, `xlink:href` and `data`;
  - frame documents (`iframe`, `frame`, `embed`, `object`) from anything but an `http(s)` URL,
    a relative one, or `about:blank`, as the gateway does, and `srcdoc`;
  - SVG animation (`animate`, `set`, `animateMotion`, `animateTransform`, `discard`), which can set
    a link's `href`;
  - `<meta http-equiv="refresh">` and `<base>`;
  - Braid's own elements (`fragment-slot`, `braid-late`) and the markers only the gateway writes
    (`link[rel^="inert-"]`, `data-script-type`). A written `<fragment-slot entry>` would boot a
    realm.
- **Writes mean what they meant.** Markup is parsed by the browser's own parser, using an element
  like the target for context, in a document where nothing loads or runs, and the cleaned nodes
  are inserted. So `svg.innerHTML` yields SVG, a `<tr>` written into a table gets its `<tbody>`,
  and `null` clears.
  - Writes whose result is only text (into `textarea`, `style`, `script`, `title`) are written
    natively.
  - So are `TrustedHTML` values, which the host's own policy already vetted.
  - Any other value is converted to a string and cleaned.
  - Nothing is serialized and parsed a second time, which is how sanitizers get bypassed.
- **Where it differs from the gateway.** The gateway leaves `javascript:` on links and forms
  (`a`, `area`, `form`), because a user must click them, and keeps scripts inert rather than
  removing them. `"sanitize"` removes both.
- **`"report"` writes the markup unchanged.** It warns once per kind of finding and sink, up to 50,
  then says it has stopped. It parses every write twice to find out, so use it in development and
  staging, then switch to `"sanitize"`.
- **What is covered.** `innerHTML` on the fragment's elements and shadow root, and
  `insertAdjacentHTML`: the sinks the compat boundary already intercepts.
- **What is not covered:**
  - `outerHTML`, `setHTMLUnsafe` and `Range.createContextualFragment`;
  - markup parsed elsewhere and then inserted: `DOMParser`, `document.implementation`,
    `jQuery.parseHTML` without a context;
  - `document.write`, and native setters a fragment captured before the boundary stamped it;
  - attributes set one by one (`img.setAttribute('onerror', …)`, `a.href = 'javascript:…'`);
  - CSS: a written `<style>`, stylesheet link or `style` attribute can still restyle or overlay the
    host page;
  - custom elements the host defines: they upgrade wherever they are inserted, so their tags in
    written markup are as capable as the elements are;
  - contract, custom-element and untrusted fragments. An untrusted fragment's DOM is its own
    document anyway.
- **Legacy apps may depend on what it removes.** jQuery-era code often puts `onclick="…"` inside
  HTML strings, and `"sanitize"` breaks it. That is what `"report"` is for.
- **An unknown value is ignored, with a warning.** It never turns the policy on.

### Hosts that enforce Trusted Types

Braid runs on a host page with `Content-Security-Policy: require-trusted-types-for 'script'`. List its policy, `braid`, in your `trusted-types` directive:

```
Content-Security-Policy: require-trusted-types-for 'script'; trusted-types braid my-app-policy
```

- **Braid's own writes go through the `braid` policy.** That means parsing the markup the gateway prepared, marking a fragment's script as already started, and, with `capabilities.html: 'sanitize'`, parsing a fragment's write into an inert document to clean it. Braid creates the policy in `initBraid`, before any fragment code runs, and never exports it.
- **The name is the capability.** Your directive grants whoever creates `braid` first, so Braid creates it at once. Don't add `'allow-duplicates'`, which would let any script create another. If creation fails, Braid warns and says why: the name isn't listed, or it was already taken, for example by a second copy of the runtime.
- **A fragment's plain-string HTML writes meet your enforcement.** `el.innerHTML = '<b>…</b>'` in a fragment throws, even through a setter the fragment captured, because the node belongs to your document. A fragment that writes HTML should use `capabilities.html: 'sanitize'`, whose cleaned nodes are inserted directly and never need a trusted string.
- **Your allowlist doesn't bind a fragment's own policies.** A compat realm is its own document, and the gateway doesn't give it your Trusted Types directives. So a fragment can create a policy there (Angular's, DOMPurify's, its own) and assign the trusted values it mints to your nodes, and the browser accepts them. With `capabilities.html: 'sanitize'`, Braid cleans those values like any string. Only `TrustedHTML` minted by your page passes through untouched. The trusted tier is an accident barrier, not a boundary: use the untrusted tier for code you don't trust.
- **A compat fragment that creates scripts at runtime** (chunk loaders, analytics snippets) creates them in your document, so setting their `src` or text throws under enforcement.
- **A contract fragment's realm inherits your policy.** Its `blob:` document takes the host's CSP, and Braid creates its policy there too, to load the fragment's entry module.
- **Without `braid` in the directive**, Braid's writes are refused and reported, and fetched compat and contract fragments fail to boot. Pierced compat fragments still boot, because their markup arrives in the page itself.
- **Scripts inside a `<template>` in a fragment's markup** are reported when the fragment clones them, although they never run in your page.

### Mount prerequisites

Some fragments can't do anything useful until something outside them is ready, most often a
session for their own authorization server. Without help, such a fragment boots, calls its API,
gets a 401, hops through a login and retries, on every cold load. The host usually knows how to
warm that session, so it registers resolvers, and fragments declare the keys they need:

```ts
initBraid({
  prerequisites: {
    // exact keys, or `prefix*` patterns
    'session:*': (key, { signal }) => sessions.ensure(key.slice('session:'.length), { signal }),
    'group:hr': async () => ((await me()).groups.includes('hr') ? 'ready' : 'not-entitled'),
  },
});
```

```html
<fragment-slot name="kcd" requires="session:kcd"></fragment-slot>
```

or in the registry manifest:

```jsonc
{ "id": "payroll", "requires": ["group:hr"] }
```

- **The fragment's code waits for every key.**
  - **Markup keys** (`requires` on the slot) start resolving as the slot boots, alongside the
    realm and document fetches. Nothing of the fragment goes on screen until they hold.
  - **Manifest keys** start when the realm stub arrives. The fragment's document may already be on
    screen, inert, by then.
  - **Every tier honours markup keys:** compat, contract and untrusted. On untrusted and contract
    slots no frame or realm is created until the keys hold. Manifest keys exist only where the
    gateway serves a realm stub.
- **Not access control.** A prerequisite is about the experience. Withholding a fragment from users
  who may not see it is the gateway's `access.fetch.roles`, which keeps its markup from ever
  reaching them. A federated registry drops `requires` from team manifests, because which of the
  shell's resolvers run is the org's decision.
- **One resolution per key at a time,** however many slots wait on it. The resolver's `signal`
  aborts if every waiting slot goes away before it answers, or at the timeout, but never after it
  answers. Answers are not cached: a later boot asks again, so a resolver should be cheap when
  the thing is already ready. Removing a slot while it waits reports nothing.
- **Outcomes:**
  - `'ready'` boots the fragment.
  - `'not-entitled'` shows the slot's `fallback`, clears any of the fragment's content, and
    reports a `braid:error` with stage `prerequisite` and `notEntitled: true`, without logging it
    as a failure. The error is a `NotEntitledError`. The fragment's other keys stop resolving.
  - A throw, any other value, or no answer within `prerequisiteTimeoutMs` (15 s by default) is
    a `prerequisite` error.
- **Braid doesn't know what a key means.** A recipe for a page whose fragments use different
  identity providers or groups:
  1. Map the user's groups to the gateway's `Principal.roles`, and set `access.fetch.roles` on
     each fragment's manifest. A user without the group never receives that fragment at all.
  2. For fragments that are composed, use a `session:<audience>` resolver that warms the
     audience's session. One hop per audience, even across tabs, is the resolver's job; Web Locks
     and a BroadcastChannel do it well.
  3. Give each fragment its own storage and cookies with `capabilities.storage` (below), so the
     sessions don't overwrite each other.

### Cross-frame messages

A compat fragment's `message` listener hears every reply meant for it, once each, whether it
arrives on the host window or the realm window, and whether it was registered with
`addEventListener('message')` or `window.onmessage`:

- an iframe in the fragment's DOM, such as a silent-renew frame, posts to `parent`, the host
  window;
- a popup posts to `opener`, the realm window;
- the fragment can also post to itself.

`event.origin` and `event.source` are untouched, so a library's own origin checks still apply.
That matters, because both styles also hear every other message posted to the host window,
other fragments' traffic included: check `event.origin` and `event.source` before trusting one.
A `{ once: true }` listener fires once, whichever window the message lands on.

### Per-fragment storage

A compat fragment's realm is same-origin, so its `localStorage` and `sessionStorage` are the host
origin's. Two fragments whose libraries use the same fixed key, such as two OIDC clients against
different issuers, overwrite each other. Their `storage` listeners also hear each other's writes
and copy the wrong value back. `capabilities.storage` gives a fragment a store of its own:

```jsonc
"capabilities": { "storage": "partitioned" }            // its own store, keyed by fragment id
"capabilities": { "storage": { "partition": "kcd" } }   // a store shared by every fragment naming "kcd"
```

- **Zero app-code change.** The realm's `localStorage` and `sessionStorage` become views on the
  partition, and they are in place before the fragment's first script runs. Reads, writes,
  `length`, `key()`, `clear()`, named properties and `Object.keys()` see only the partition's
  entries, under their own names.
- **Events stay inside.** `storage` events, through `addEventListener` or `onstorage`, arrive
  only for the partition's keys, with the prefix removed and `storageArea` set to the
  fragment's own view. As in a native window, a fragment does not hear its own writes.
- **Named partitions share.** Fragments that use one issuer and want one login name the same
  partition. They see each other's entries and events.
- **In the real store** entries live under `braid:storage:<partition>:<key>`. A host's
  `localStorage.clear()` clears every partition too.
- **Default is `'shared'`,** exactly as before. Compat fragments only; custom-element, contract
  and untrusted fragments ignore it.
- **Turning it on starts the fragment empty.** Entries the fragment wrote while shared stay in
  the origin store under their old names. It doesn't see them, and nothing migrates or removes
  them.
- **`'partitioned'` is shorthand for `{ partition: <fragment id> }`.** So a fragment named
  `kcd` shares a store with fragments that name the partition `kcd`.
- **Small differences from a native store:**
  - `clear()` raises one `storage` event per removed entry, not one with `key === null`.
  - An event's `key` and `storageArea` are translated only while the listener runs, so read
    them before an `await`.
  - A listener attached with the original `EventTarget.prototype.addEventListener` deliberately
    goes around the filter.
- **Cookies follow the same grant.** The gateway scopes the cookies a partitioned fragment's
  backend sets and sends it only its own (see `@braidlabs/gateway`, "Per-fragment cookies"). The
  fragment's `document.cookie` shows its own cookies under their own names, plus the host's;
  cookies it writes from script go into its scope.
- **IndexedDB and Cache Storage, too, with `{ databases: true }`.** `capabilities.storage: { databases: true }` (with or without `partition`) gives the partition its own `indexedDB` and `caches` in the realm, installed before any fragment code runs:
  - **Where the browser has Storage Buckets** (Chromium), the realm gets a bucket of its own (`braid-db_…`). The browser quotas, evicts and deletes it per partition, so one fragment filling its store doesn't cost another its data.
  - **Elsewhere**, database and cache names are prefixed with the partition (`braid:<partition>:`), and only the partition's own are listed. `IDBDatabase.name` still shows the prefix.
  - **A partition stays where its data is.** If it already has prefixed databases, it keeps using them even after the browser gains buckets.
  - **Turning the grant on hides the fragment's existing data.** It was in the origin's shared store, and nothing migrates it.
  - **Sign-out must clear it.** A partition's data isn't listed by the origin's own `indexedDB.databases()` or `caches.keys()`, so a sign-out routine that clears those leaves it behind. Call `clearBraidDatabases()` from `@braidlabs/core`, which deletes every partition's buckets, prefixed databases and caches and nothing else, or send `Clear-Site-Data: "storage"`.
  - **What it doesn't cover:**
    - workers the fragment starts, which see the origin's shared store;
    - the origin private file system (`navigator.storage.getDirectory()`);
    - `navigator.storage.persist()` and `estimate()`, which apply to the shared store.

  Without a `partition`, the grant also partitions Web Storage and cookies under the fragment's id, as `'partitioned'` does.

- **An accident barrier, not a security boundary.** Same-origin code can still reach the shared store:
  - `top.localStorage` and the raw cookie jar;
  - `parent.indexedDB` and `top.caches`;
  - other partitions' buckets, through `navigator.storageBuckets`;
  - prefixed databases, opened by their full names.

  Buckets separate quota and eviction, not access. BroadcastChannel is not partitioned.

Mounting in HTML:

```html
<!-- Mounts the billing fragment -->
<fragment-slot name="billing" trust="trusted"></fragment-slot>
```

### Shared context, and fragments that mount late

For how context compares with props, slot events, channels and intents, see the
[events and data guide](../events-and-data.md).

The host publishes state on the context bus. Each fragment reads it at the contract version it
declares:

```ts
// host
braidContext.set('session', { userId: 'user:ana' });

// fragment: the current value now, then every change
env.context.subscribe('session', (session) => signIn(session));
```

The bus keeps the last value of each key. A fragment's copy is seeded with every value the moment
it connects, before its code runs, and kept current by messages after that. So
`env.context.get(key)` returns the current value however late the fragment mounted. A key the
fragment may not read returns `undefined`. `subscribe` is called at once with the current value,
when there is one, and then on every change, so there is no separate `get` to remember. Pass
`replay: false` to hear only later changes. Host code's `braidContext.subscribe` behaves the same.

**Upgrading:** before this, `subscribe` fired only on later changes. Code that called `get` and then
`subscribe` now handles the first value twice. Drop the `get`, or pass `replay: false`.

The replay runs inside `subscribe`, before it returns. A listener that unsubscribes itself through
the returned function (`const off = subscribe(key, (v) => done(v) && off())`) has no `off` yet on
that first call. Use a `signal` instead:

```ts
const stop = new AbortController();
env.context.subscribe('job', (job) => job.finished && stop.abort(), { signal: stop.signal });
```

---

## MCP Apps

`@braidlabs/core/mcp-app` hosts [MCP Apps](https://github.com/modelcontextprotocol/ext-apps)
(2026-01-26, `io.modelcontextprotocol/ui`) inline: a tool's `ui://` resource, an HTML document, runs
in a sandbox and talks to the host over JSON-RPC.

```ts
import { defineMcpAppElement } from '@braidlabs/core/mcp-app';
defineMcpAppElement();

const view = document.createElement('mcp-app');
view.proxy = 'https://sandbox.example.com/__braid/sandbox';
view.resource = { uri, html: contents.text, meta: contents._meta?.ui }; // from resources/read
view.tools = tools; // from tools/list
view.tool = calledTool; // the tool whose call this view shows
view.handler = {
  callTool: (params) => client.callTool(params),
  openLink: (url) => window.open(url, '_blank', 'noopener'),
  message: (params) => conversation.append(params),
};
document.body.append(view);
view.toolInput = args;
view.toolResult = result;
```

**Where it runs.** `proxy` is the sandbox page on another origin — the gateway's
[sandbox origin](./gateway.md#a-sandbox-origin-for-mcp-apps-opt-in), or `MCP_APP_PROXY_HTML`
served from any static origin. It is framed through the untrusted tier, so the cross-origin check and
the refused sandbox tokens are the same, and the proxy runs in an opaque origin. Inside it the app's
HTML runs in a second frame sandboxed to `allow-scripts` alone — an opaque origin with no cookies,
storage or access to the host — under a Content-Security-Policy built from its resource's
`_meta.ui.csp`: no network, nested frames or remote resources unless declared. The spec's inner frame
also has `allow-same-origin`; this one does not, so an app that needs `localStorage` will not find it.
An inner frame seen loading a second document is removed, and `mcp-app:error` fires. That is best
effort, and the policy is not a boundary against sending data away: a frame can navigate itself to
any URL, and nothing in the browser stops it. The resource's `_meta.ui.csp` is the server's choice;
the host does not narrow it yet. At most 16 requests from one view are worked on at once, and a
handler's own error messages are not passed to the view.

**What the view may do.** `tools/call` reaches `handler.callTool` only for a tool in `tools` whose
`_meta.ui.visibility` includes `app` (and, if set, in `allowedTools`); anything else is refused
before the handler sees it. `resources/read` reaches `handler.readResource` only for URIs in
`allowedResources`. `ui/open-link` accepts http(s) URLs only. `ui/message` is refused without a
`message` handler, and `ui/update-model-context` without an `updateModelContext` one. Browser
features in `_meta.ui.permissions` are delegated only if listed in `grantedPermissions`.

**Extensions.** A `ui/` method the host does not implement itself, such as A2UI's
`ui/notifications/data-model-change`, goes to `handler.extension`: `notification(method, params)`
takes notifications, and `request(method, params)` answers requests. To refuse a request in words
the view may see, throw an `McpAppRefusal`; anything else thrown reaches the view as the host's
failure, with no detail. Without the hook, requests are answered "method not found" and
notifications are dropped. `view.notify(method, params)` sends an extension's notification once the
view is initialized, in order with everything else. The protocol's own notifications have
properties of their own and are refused there. `@braidlabs/sdui/web` builds A2UI's `McpApp` on these
([sdui](./sdui.md#mcp-apps-inside-a-surface-mcpapp)).

**What it is told.** The host context is presentation only — theme (the `theme` attribute, or the
user's preference), locale (the `locale` attribute, the page's `lang`, or the browser's), time zone,
width, `inline` display mode and the tool — never the user agent, platform or device. Nothing reaches
the view before it says it is initialized, and the tool's input always arrives before its result.

**Size and teardown.** The view's `size-changed` sets the element's height, up to `maxHeight`.
`close()` sends `ui/resource-teardown`, waits up to `teardownTimeoutMs` (500 ms) for the view to
save, then removes the element. Removing the element directly frees everything at once — a removed
frame's document is already gone, so there is nobody left to ask.

Events: `mcp-app:initialized`, `mcp-app:error` (detail: the error), `mcp-app:closed`.

[`examples/helpdesk`](https://github.com/braidjs/braid/tree/main/examples/helpdesk) hosts a vendor's view this way, with a switch that has the view try what it should not.

---

## Custom Element Adapter

If a fragment publishes a native Web Component / Custom Element, configure it in the manifest without full document emulation:

```json
{
  "id": "star-rating",
  "endpoint": "http://localhost:4503",
  "adapter": "custom-element",
  "entry": "/star-rating.js",
  "element": "star-rating",
  "events": ["rating:change"]
}
```

The custom element upgrades inside the isolated realm and is adopted into the host's Shadow DOM, keeping the host's `customElements` registry unpolluted.

---

## API Reference

### `initBraid(options?: InitBraidOptions): void`

Registers the `<fragment-slot>` custom element and sets up global runtime observers.

```ts
interface InitBraidOptions {
  /** What this host offers fragments, as a contract they can require a range of. */
  contract?: HostContract;
  /** Per-fragment capability grants, by fragment id. The registry's grants win where both speak. */
  capabilities?: Record<string, FragmentCapabilities>;
  /** Host globals trusted fragments share instead of a realm-local copy (see "Shared host globals"). */
  sharedGlobals?: string[];
  /** Development diagnostics: unaudited-API warnings, boundary-bypass reports, verbose boot logs. */
  dev?: boolean;
  /** Callback to wire host router navigation events to fragments. */
  onHostNavigation?: (notify: () => void) => void;
  /** The gateway's mount when the host does not own the domain root ('/manage'); must match the gateway's basePath. */
  basePath?: string;
  /** Reboot fragments that fail for a fixable reason (see "Recovering from transient failures"). Off by default. */
  recover?: boolean | { attempts?: number; delayMs?: number };
}
```

### `prefetchFragment(fragmentId: string, route: string): void`

Starts loading a compat fragment's document and scripts before its slot mounts. The next slot for
that fragment and route to mount within 10 seconds uses the document. See "Prefetching before a
slot exists".

### `clearPrefetchedFragments(): void`

Drops every held prefetch. Call it when the user signs out or switches account.

### `FragmentSlotElement` (`<fragment-slot>`)

DOM Properties and methods on the custom element:

| Property / Method | Type                                        | Description                                                                                                                                                |
| :---------------- | :------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | `string`                                    | The fragment ID registered in the gateway manifest.                                                                                                        |
| `trust`           | `'trusted' \| 'untrusted'`                  | Trust level (`'trusted'` for realm isolation; `'untrusted'` for sandboxed iframe).                                                                         |
| `outlet`          | attribute                                   | Marks the slot the gateway fills with the page's routed fragment and names after it. A nameless outlet waits quietly, and boots when it is given a `name`. |
| `boot`            | attribute                                   | When to boot: `eager` (default), `idle`, `visible`, or `interaction`. See "Booting on intent".                                                             |
| `props`           | `Record<string, unknown>`                   | Reactive props passed into the fragment.                                                                                                                   |
| `state`           | `'idle' \| 'loading' \| 'ready' \| 'error'` | Current lifecycle state of the slot.                                                                                                                       |
| `reload()`        | `() => Promise<void>`                       | Destroys current realm and forces a fresh network fetch & boot.                                                                                            |

### Events Dispatched by `<fragment-slot>`

- `braid:ready`: Dispatched when the fragment has completed booting — its code has run. It does not
  wait for the fragment's images or its window `load` event, which fires later inside the realm; a
  host that needs the fragment fully loaded should have the fragment say so with an event.
- `braid:error`: Dispatched if fragment fails to fetch or throws during boot.
- `braid:event`: Dispatched when a fragment emits a custom event to the host.
