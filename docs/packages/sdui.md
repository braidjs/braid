# @braidlabs/sdui

Server-driven UI that survives app version skew. Every component, action and analytics event is a [`@braidlabs/contract`](./contract.md) document, so a screen is authored once and **projected** to exactly what each binary in the field was built to render.

This package is the core: the document model and its parsers, the projection engine and its fallback ladder, handshake resolution, flag and rollout evaluation, the state specification, and a contract-aware screen diff. It holds no state and does no I/O, and runs unchanged on Node, Workers, Deno, browsers and Hermes. The delivery API, the client and the CMS described in the [plan](../sdui-cms-plan.md) are built on it. Two subpaths add [A2UI](#a2ui): `@braidlabs/sdui/a2ui`, the same model on A2UI's wire format, and `@braidlabs/sdui/web`, a renderer that draws it into the host's own page.

---

## Installation

```bash
npm install @braidlabs/sdui @braidlabs/contract @braidlabs/skew
```

---

## Why projection?

A native binary cannot be redeployed. The usual server-driven UI answers are `if (appVersion >= 5.8)` in the backend, a "minimum app version" field authors must remember, or clients that silently drop what they do not recognise.

Here, each device declares the version of every component it was built with, and the server migrates each node to that version through the component's contract — down for an older binary, up for a newer one:

- **What a downgrade loses is measured**, so the result is labelled, not passed off as exact.
- **Where a step cannot be inverted, nothing is guessed.** The node goes down a fallback ladder.
- **The cost is known before publishing**, because projection is a function an editor can run against every app version in the field.

---

## The three documents

**A catalog** is the app's UI vocabulary, owned by engineering: one contract per component, action and event.

```json
{
  "sduiCatalog": "1",
  "components": {
    "product-card": {
      "contract": {
        "skewContract": "1",
        "name": "sdui.component.product-card",
        "current": 3,
        "steps": [
          {
            "from": 1,
            "to": 2,
            "description": "price becomes an object that can carry a sale price",
            "ops": [{ "wrap": { "path": "price", "key": "amount", "also": { "sale": null } } }]
          },
          {
            "from": 2,
            "to": 3,
            "description": "an optional badge",
            "ops": [{ "default": { "path": "badge", "value": null } }]
          }
        ]
      },
      "criticalPaths": ["price"],
      "fallback": "omit"
    }
  }
}
```

- `criticalPaths` are fields a render must not lose, written as paths in the component's **newest** shape. A downgrade that would discard one is not a degraded render, it is an unsupported one.
- `fallback` is what a device gets when it cannot render the component and the node authored nothing: `omit` (default), `placeholder`, `fail-screen`, or `{ "type": "text", "props": { "content": { "$from": "title" } } }` to build another component from this node's props.
- `slots.<name>.since` says which version introduced a slot; older clients do not get its children.

**A client manifest** is what one binary can render, generated when the app is built. A device sends only its fingerprint (`cm_…`, from `manifestFingerprint`) at handshake.

```json
{
  "sduiManifest": "1",
  "protocol": [1, 1],
  "app": "acme-shop",
  "platform": "ios",
  "version": "5.8.0",
  "components": { "product-card": 2, "text": 2, "stack": 1 },
  "actions": { "navigate": 1 }
}
```

**A screen** is what an editor authors. Every node says which version of its component it was written for.

```json
{
  "id": "screen-home",
  "slug": "home",
  "root": {
    "id": "n_card",
    "type": "product-card",
    "v": 3,
    "props": { "title": "Trail Runner 2", "price": { "amount": 129, "sale": 99 }, "badge": "New" },
    "actions": { "press": { "type": "navigate", "v": 2, "props": { "to": "product/trail-runner-2" } } },
    "visibility": { "all": [{ "flag": "summer-sale" }, { "platform": ["ios", "android"] }] },
    "fallback": { "id": "n_card_fallback", "type": "text", "v": 2, "props": { "content": "Trail Runner 2, now $99" } }
  }
}
```

Nothing in a screen is executable. Conditions are a closed set (`flag`, `platform`, `appVersion`, `audience`, `locale`, `schedule`, combined with `all` / `any` / `not`), not expressions.

---

## Parsing untrusted input

Every document that crosses a trust boundary has a parser that throws a `TypeError` naming the first problem and where it is. Everything downstream assumes its input was parsed.

| Parser                                                       | Input                                          | Notable checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| :----------------------------------------------------------- | :--------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parseScreen`                                                | A screen from an editor                        | Unknown keys; unique node ids; slot and action names; condition bodies; the reserved keys `__proto__`, `constructor`, `prototype` anywhere; prop keys that are empty or contain `.`, `[` or `]`; values in props and flag values that are not JSON (a bigint, a function, `undefined`, a class instance, an array carrying anything besides its elements, a hole in a list); the size limits in `SCREEN_LIMITS` (5,000 nodes, 64 levels of nodes, 32 levels inside props, 128 characters in a prop key; and across all props and flag values together, 200,000 values (each condition counts as one more), 4 million characters of strings and keys, and 16 million characters of paths) |
| `parseCatalog`                                               | A catalog                                      | Contract names; **every step's ops are compiled**, so a catalog that parses can be migrated; fallbacks name real components; the reserved keys and values that are not JSON, anywhere in the document; the limits in `CATALOG_LIMITS` (64 levels, a million values and 8 million characters of document; 32 segments and 200 characters in any path it names — an op's path, a key an op adds, a `$from`, a critical path — counting every separator, with no segment empty; 200 characters in any key anywhere in the document, and none empty)                                                                                                                                         |
| `parseClientManifest`                                        | A manifest, possibly from a device             | Unknown keys (so one binary cannot be given unlimited fingerprints); entry counts; versions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `parseHandshakeRequest`                                      | The first body an unauthenticated device sends | Shape, lengths and unknown keys; `device` is a flat record of short scalars; a manifest sent in full is parsed and must describe the app the request claims to be                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `parseReleasePointer`                                        | A pointer a device received                    | `seq` is a non-negative integer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `parseCondition`, `parseRolloutPlan`, `parseFlagDefinitions` | Operator configuration                         | Closed condition kinds; ascending stages; a flag rule cannot read another flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The parsers vouch for data: what `JSON.parse` returns. They check a value as it is when they read it, and return the object they were given, so an object that answers differently the next time it is read — a proxy, a getter — is outside what they can vouch for. Parse the text that crossed the boundary, not an object built elsewhere.

"Characters of paths" is the text of the path to every value, each written out as a report would name it: `items[2].badge` is 14. A key counts once in a document's size however many values sit under it, and once per value here — which is what bounds how large a report of what was lost or changed can be.

`validateScreen(screen, catalog)` answers a different question — does this screen fit this catalog? — and returns problems instead of throwing: an unknown component or action, a version newer than the catalog, an unknown slot, a slot's `accepts` or `max`. Projection is forgiving about these, which is right for a device and wrong for an author. Whether props match a version's JSON Schema is checked where screens are published.

---

## Projecting a screen

```ts
import { parseCatalog, parseClientManifest, parseScreen, projectScreen, applyVisibility } from '@braidlabs/sdui';

const result = projectScreen(parseScreen(screen), parseCatalog(catalog), parseClientManifest(manifest));

result.outcome; // 'exact' | 'degraded' | 'fallback' | 'blocked'
result.root; // the tree at the device's versions, or null when blocked
result.report; // one entry per authored node: what happened to it, and why
```

For the card above on an app whose `product-card` is v2, the node is downgraded and the report says what was lost:

```json
{ "nodeId": "n_card", "outcome": "downgraded", "rung": 2, "authored": 3, "rendered": 2, "lossyPaths": ["badge"] }
```

On an app whose `product-card` is v1 (and which has the `text` component the fallback uses) the sale price cannot be carried, `price` is critical, and so the node is never rendered as a card with the wrong price. It takes its authored fallback:

```json
{
  "nodeId": "n_card",
  "outcome": "fallback-authored",
  "rung": 3,
  "reason": "\"product-card\" v1 cannot carry \"price.sale\", which must not be lost",
  "replacedBy": { "id": "n_card_fallback", "type": "text" }
}
```

### How loss is measured

`lossyPaths` is not read off the ops. The node is taken down to the device's version and straight back up, and what it held that does not come back is what was lost.

- A field the author left out is not a loss, and neither is a value the trip back up restores; a value that was there and did not come back is.
- Paths are in the component's **newest** shape, the one an author edits and `criticalPaths` are written in. For a node authored below the newest version, the node as authored and the node with what it lost put back as the round trip left it are both lifted to the newest version and compared. A field a later step renamed is found under its current name, and a later step that cannot be inverted is no obstacle, because lifting only goes up.
- That comparison is made once for all the losses together — which is what the device actually gets, and catches losses that only matter in combination — and then once for each loss on its own, to find a loss that leaves no trace in the newest shape: the newest version no longer has the field, a later step folds the lost value and its replacement into one, or the copy cannot be lifted.
- A loss that leaves no trace is still reported, under the name it had where the node was authored. On a component that has critical paths it is treated as critical, because it cannot be compared with them by name: the node is not rendered as itself. It goes down the ladder like any node that cannot be: to its authored fallback, then the catalog's, then omission — which, for a required node, blocks the screen for that device. The reason given says that the loss could not be traced, rather than naming a critical field.
- Tracing each loss on its own is one lift per loss, so it is rationed. A projection has a budget, `TRACE_BUDGET` (2,000,000), spent in document order; tracing a node's losses one by one costs _losses × (size + 32) × versions lifted_, where _size_ is what the node comes to at its newest version: its values, plus one for every 256 characters in its strings and keys. A node with a single loss needs no extra lift and costs nothing. A node with more, whose losses would cost more than is left, is not traced loss by loss: every one of its losses is reported under its authored name (as well as wherever the comparison of all of them together placed it), and if its component has critical paths the node is refused. Authored states are projected after the tree and draw on what is left. A hundred nodes each losing five of twenty fields, lifted one version, spend under 30,000 of it. A list of several thousand elements, each losing a field, costs more than all of it — which is what keeps a screen at the size limits to seconds rather than minutes.

Migrating _up_ never reports a loss: what a newer version of a component no longer has is the catalog's decision. If the way back up cannot be run, the loss cannot be measured, and the node is treated as unsupported. So is a node whose steps give a payload past any of four limits: nested more than 64 levels deep (`MIGRATED_DEPTH_LIMIT`), more than 400,000 values (`MIGRATED_VALUE_LIMIT`), more than 8 million characters in its strings and keys (`MIGRATED_CHARACTER_LIMIT`), or more than 32 million characters of paths (`MIGRATED_PATH_LIMIT`) — each twice what a whole screen may hold. Size is measured as the payload would be written out: a value or a string that steps copy into several places counts once for each.

Those limits are per payload, and a screen has thousands of them. So the migrations of one `projectScreen` call, or one `diffScreens` call, also share an allowance (`MIGRATION_ALLOWANCE`: 8 million values, 64 million characters and 256 million characters of paths between them, drawn down in document order). A migration that finds it spent is not run and fails like a step that failed: in a projection its node goes down the ladder, and in a diff its props are compared as authored. It is there for a catalog whose steps multiply every payload. A projection migrates each node about four times, so a screen at its limits, under a catalog that does not grow its payloads, draws about a tenth of the values and a quarter of the characters and of the paths. The lifts that trace losses one at a time are not drawn from it; the tracing budget rations those. `migrate` on its own has no allowance unless it is passed one as `allowance`.

If the props as a whole do not come back — a `code` step gave back something that is not props — the loss is reported as `""` and is never traced: on a component with critical paths the node is refused.

### The fallback ladder

| Rung | What the device gets                                    | Node outcome               |
| :--- | :------------------------------------------------------ | :------------------------- |
| 1    | The node, exactly as authored                           | `exact`                    |
| 2    | The node, migrated to the device's version              | `downgraded` or `upgraded` |
| 3    | The node's authored `fallback` (which may have its own) | `fallback-authored`        |
| 4    | The component's catalog `fallback`                      | `fallback-catalog`         |
| 5    | Nothing                                                 | `omitted`                  |

Rungs beyond this — an earlier release, the device's cache, the baseline bundled in the binary — belong to the delivery API and the client. A `blocked` result is how projection hands over to them.

**`required` is a property of the node, not of the route to it.** A required node (or a `fail-screen` component) in the screen's tree must reach the screen as itself or as its own fallback. If it does not — because it could not be rendered, because it sat in a slot the device's version lacks, or because an ancestor was omitted or replaced by a fallback — the screen is `blocked` for that device and `blockedBy` names the node.

Inside a fallback, `required` is conditional on that fallback being the thing rendered. A fallback that is itself passed over asks nothing of the screen; one that is rendered must show what it requires. An authored state that loses something required is dropped, and the device uses the default for that state.

The catalog's `placeholder` is the protocol type `sdui.placeholder`, which every client renders. It carries nothing about the component it replaces.

**Actions** go through their own contracts. An action the device cannot run uses the action's `fallback`. Failing that the control is disabled (`"disabled": true`), or, with `"unsupported": "hide"`, the node is taken off the screen: its authored fallback is shown if it has one, and otherwise nothing is. A control is never left looking live with nothing behind it.

### Options

| Option           | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :--------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unsupported`    | Component types to treat as absent on this device whatever its manifest says. An operator's kill switch for a native component that misbehaves in one build: it takes its fallbacks with no release and no app update.                                                                                                                                                                                                                                                |
| `codeSteps`      | Implementations for a contract's named `code` steps. Without one, that step is a gap.                                                                                                                                                                                                                                                                                                                                                                                 |
| `context`        | The clock `$now` reads. One instant is taken from it for the whole projection.                                                                                                                                                                                                                                                                                                                                                                                        |
| `agentFunctions` | Functions the agent runs itself when a gesture calls them (A2UI's `callAgentFunction`). An A2UI call action (`functionCall`) whose own call is one of these is not disabled for missing from the manifest; what its arguments compute, the same function anywhere else (an event's context, say), and every binding in a component are still checked. Only for renderers that delegate, like `@braidlabs/sdui/web`: one that does not fails the call when it is made. |

`projectScreen` is deterministic for a given clock. The clock is read once per call, and what it returns reaches a result only through an op that uses `$now` or a `code` step that reads its context — so for a catalog with neither, a projection can be computed once per release and manifest and cached by their ids, together with the `unsupported` list and the `codeSteps` in use.

### Visibility

Conditions are left on the projected nodes and applied per request:

```ts
const visible = applyVisibility(result, { flags, platform: 'ios', audiences: ['members'], now: new Date() });

visible.root; // pruned, with every condition stripped
visible.states; // authored states, pruned and stripped the same way
visible.hidden; // [{ nodeId, by: 'flag' | 'visibility' }]
```

`applyVisibility` takes the whole projection, because authored states carry conditions too. **What it returns is the only form of a projection that is safe to send to a device**: rules, flag names and audience names never leave the server.

Conditions are three-valued and fail closed. A term about something the context does not say — no platform, a flag that does not exist, a version that is not a version — is _unknown_, unknown survives `not`, and only a condition known to hold shows a node. So `{ "not": { "platform": ["ios"] } }` is not true for a request that never said what it is on. `evaluateCondition` exposes the same evaluation.

---

## Handshake

```ts
import { parseHandshakeRequest, resolveHandshake, decidePointer } from '@braidlabs/sdui';

const answer = resolveHandshake(parseHandshakeRequest(body), {
  authorized: true,
  requiredVersion: '5.2.0',
  recommendedVersion: '6.1.0',
  knowsManifest: (fingerprint) => registered.has(fingerprint),
  registeredVersion: registered.get(fingerprint)?.version,
});
```

| Status                 | HTTP | When                                                                                                                                                                                  |
| :--------------------- | :--- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `protocol-unsupported` | 426  | No wire-protocol version in common. Checked first: nothing else could be read.                                                                                                        |
| `maintenance`          | 503  | The global kill switch.                                                                                                                                                               |
| `unauthorized`         | 401  | `authorized` is anything but `true`.                                                                                                                                                  |
| `update-required`      | 200  | Below `requiredVersion`. A retired binary is told to update and served nothing.                                                                                                       |
| `manifest-unknown`     | 409  | The fingerprint is not registered; the device resends its manifest in full. A manifest sent in full that is not a manifest gets the same status with 400: there is nothing to resend. |
| `update-recommended`   | 200  | Below `recommendedVersion`, or too much of the release renders degraded.                                                                                                              |
| `ok`                   | 200  |                                                                                                                                                                                       |

Three things are deliberate:

- `authorized` is required and only `true` passes. A delivery API with no tokens says so by passing `true`.
- A device reports its own version. Pass `registeredVersion` — the version in the manifest your release job registered — and it is used instead. A version that cannot be read is below any floor.
- A manifest sent in full is validated by `resolveHandshake` itself, and served with `registered: false` in the answer when nobody registered it: its capabilities are the device's own word.

A policy whose own versions are malformed throws, rather than answering every device `ok`.

### Rollback or stale replica?

Both hand a device an older release. `decidePointer` tells them apart with a sequence number that goes up every time an environment's pointer moves:

```ts
decidePointer({ release: 'rel_c', seq: 8 }, { release: 'rel_b', seq: 9, kind: 'rollback' });
// { action: 'adopt', changed: true, rolledBack: true }

decidePointer({ release: 'rel_c', seq: 8 }, { release: 'rel_b', seq: 7 });
// { action: 'ignore-stale', changed: false, rolledBack: false }
```

A device never accepts a lower `seq` than it has seen, and always accepts a higher one, whatever it points at. An offer whose `seq` is missing, fractional or a string is never adopted.

---

## Flags and rollouts

```ts
import { assignRollout, evaluateFlags } from '@braidlabs/sdui';

assignRollout({ stable: 'rel_a', candidate: 'rel_b', stages: [1, 5, 25, 50, 100], stage: 2, salt: 'rollout-r40' }, install);
// { release: 'rel_b', arm: 'candidate', bucket: 1834 }

evaluateFlags([{ key: 'new-search', default: false, rules: [{ when: { appVersion: { min: '6.1' } }, percent: 5, value: true }] }], install, context);
// { values: { 'new-search': true }, assignments: ['new-search:0'] }
```

Each install hashes, with a salt, to a fixed bucket in 0–9999 (`bucketOf`), and a percentage is the set of buckets below a line. Raising the percentage moves the line and never moves a device back across it. Flags are evaluated where this runs — on the server — so a device is sent values and assignment ids, never rules.

- A request with no install id is inside a percentage only when that percentage is 100.
- A `stage` that is not one of the plan's stages is nobody, not everybody.
- **A percentage is not access control.** A device chooses its own install id and the hash is public. Gate what must be gated with an `audience` the server derives from a verified identity.

---

## States

`SESSION_STATES`, `SCREEN_STATES`, `NODE_STATES` and `ACTION_STATES` name every state a server-driven app can be in. Four resolvers turn facts into a state:

| Resolver                     | Returns                                          |
| :--------------------------- | :----------------------------------------------- |
| `resolveSessionState(facts)` | `{ state, source }`                              |
| `resolveScreenState(facts)`  | `{ state, source }`                              |
| `resolveNodeStates(facts)`   | every state that applies, most significant first |
| `resolveActionState(facts)`  | the state                                        |

```ts
resolveScreenState({ fetch: 'failed', failure: 'network', cached: true });
// { state: 'loaded-stale', source: 'cache' }

resolveScreenState({ fetch: 'failed', failure: 'forbidden', cached: true });
// { state: 'forbidden', source: 'system-state' }
```

A transport failure shows the cached copy when there is one. A semantic failure never does: the server has said this content is not for this person now. A failure the client does not recognise is treated as the server's error and never as a reason to show the cache.

`source` says where the pixels come from (`server`, `cache`, `skeleton`, `authored-state`, `system-state`, `earlier-release`, `bundled`, `native`), so a state whose interface the server cannot supply is one the server is not needed for.

`tools/sdui/check-state-matrix.mjs` fails when a state is listed without a conformance vector, or a vector names a state that is in no list. So that a state is not added somewhere the lists do not show, it also holds `states.ts` to a shape the compiler can check. Each list is an `export const` that is exactly `[…] as const` of string literals. Each of the four state types is declared once, as exactly its list. Each resolver is declared once, as returning exactly its state type. And the file holds none of the things that make the compiler take a type on trust: a cast in either spelling other than `as const`, the type `any`, a type predicate or assertion signature, a function signature with no body (an overload), a class, a `declare`, or a `@ts-` directive in any case (the compiler lowercases a directive's name before reading `@ts-nocheck`, and the check lowercases before looking for any of them). With those in place the direct ways of adding one do not compile: `states.push('pulsing')` and `return 'pulsing'` are errors unless the string is in the list.

The check reads `states.ts` with the TypeScript parser, so a declaration in a comment or a string is not taken for one. It is a guard against mistakes, not a proof, and three things are outside it. It reads that one file, so a state invented in another is not seen. A value a library types as `any`, as `JSON.parse` does, passes for anything. And TypeScript itself is not sound: a list of states can be handed to code that takes a list of strings, and written to through that. The vectors set several facts at once where order matters, so the precedence between states is part of the specification.

---

## Diffing two versions of a screen

```ts
import { diffScreens } from '@braidlabs/sdui';

const { unchanged, changes, catalogUpgrades } = diffScreens(before, after, catalog);
```

- Nodes are matched by id, so a move is one `moved` change and not a removal and an addition. Among siblings, the fewest nodes that explain the new order are the ones reported, in `n log n` — a list of thousands costs no more per node than a list of ten.
- Both sides are migrated to the catalog's newest versions first, at one instant, so a component that was only upgraded is listed under `catalogUpgrades` (with the fields it filled by default) and not as an edit. That includes an upgrade inside an action, a fallback or an authored state.
- Equal content addresses (`screenId`) mean `unchanged` without walking either tree. Two documents that differ as bytes and not as screens — `props: {}` against no props — are also `unchanged`.

Change kinds: `added`, `removed`, `moved`, `content` (with the changed paths), `type`, `actions`, `visibility`, `fallback`, `required`, `analytics`, and `screen` for the id, title, slug or an authored state. A `type` change is reported together with whatever else changed on the node.

---

## Interpreting payloads on the server

The `@braidlabs/sdui/interpret` entry.

A client built against v1 of a contract that receives a v2 payload can cure it itself, with `@braidlabs/contract`'s `readResolving`. That puts a lens interpreter in every client. This entry moves the interpretation to the server, or to a gateway in front of it. The client names the version it was built for and receives that version, with the contract diff (what was lost, what was guessed) reported beside it.

The entry is only the interpreter: `migrate` and the three helpers it needs. A test bundles it and fails if catalog, projection, A2UI or web code comes along, so a gateway can carry it without the rest of sdui.

```ts
import { createContractInterpreter, interpretPayload } from '@braidlabs/sdui/interpret';

// the pure function: the same result as `migrate`
const result = interpretPayload(contractDoc, payload, 2, 1);
// { ok: true, value, lossyPaths: ['liquidity.tier'], derivedPaths: [] }

// the HTTP layer, for a gateway or a server
const contracts = createContractInterpreter();
const response = await contracts.interpret(request, upstreamResponse);
```

`createContractInterpreter()` reads the request's `skew-accept-contract` header, a comma-separated list in the `skew-contract` format:

```http
GET /api/funds/1
skew-accept-contract: portfolio-fund; v=1

HTTP/1.1 200 OK
content-type: application/json
skew-contract: </.well-known/skew/contracts/portfolio-fund>; v=1
skew-downgraded-from: 2
skew-lossy-paths: liquidity.tier
vary: skew-accept-contract
```

When the response is JSON and carries a `skew-contract` naming the same contract at another version, the interpreter does three things. It fetches the contract document, migrates the body, and answers with:

| Header                                       | Meaning                                                                                                                                          |
| :------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------- |
| `skew-contract`                              | The same reference, at the version the client accepted                                                                                           |
| `skew-downgraded-from`, `skew-upgraded-from` | The version the payload had                                                                                                                      |
| `skew-lossy-paths`                           | What the older shape has no room for, as paths at the original version. Each path percent-encoded, comma-separated (`parsePathsHeader` reads it) |
| `skew-derived-paths`                         | What the steps filled in with a guess                                                                                                            |
| `skew-paths-truncated: ?1`                   | A list was cut to `maxPathsHeaderLength` (default 4096 characters)                                                                               |
| `vary: skew-accept-contract`                 | On every response that carries a contract, migrated or not, so a cache never serves one client's version to another                              |

The body is re-encoded as UTF-8 JSON, so `content-length` and `content-encoding` are dropped.

- **Documents come from the response's own origin only.** The URL its `skew-contract` links, or the well-known path for a bare name, is resolved against the URL the response came from. The request's URL is never used, since its host is whatever the client sent. A response with no URL of its own (an app answering in process, a fragment whose endpoint is a function) uses `documentOrigin` when the host configures one: `createContractInterpreter({ documentOrigin: 'https://api.example.com' })`. Without one it passes through with `no-origin`. A document on another origin is never fetched, and redirects are refused.
- **Documents are fetched with limits.** The limits are a timeout (`documentTimeoutMs`, 2 s) and a size cap (`maxDocumentBytes`, 256 KiB). Documents are kept in a least-recently-used cache of `maxDocuments` (128), keyed without the query, used for `documentTtlMs` (60 s) and then revalidated with their ETags.
- **The work is bounded.** The client chooses the versions, so a migration may cross at most `maxVersionDistance` (16) of them, within a budget scaled to `maxBodyBytes`.
- **A response that cannot be migrated is passed through byte for byte**, with `skew-contract-error` set to one of `gap`, `threw`, `range`, `unreachable`, `cross-origin`, `no-origin`, `name-mismatch`, `too-large` (over `maxBodyBytes`, default 1 MiB) or `not-json` (also JSON in a charset other than UTF-8). A client that still carries `readResolving` can fall back to it. An upstream body that fails while it is read is answered with a 502 and `upstream`.
- **Validators belong to the migrated body.** The ETag becomes weak and names the contract document and the version, so the upstream never matches it. `last-modified` is dropped. A 304 for another version loses its `skew-contract`, so it cannot relabel the migrated copy a client stored.
- **`code` steps** run when the host supplies them, by contract name: `createContractInterpreter({ codeSteps: { 'portfolio-fund': { 'split-name': { up, down } } } })`.
- **Bound values are not data here.** As in projection, a migration refuses to change a `{ "@path" }` or `{ "@call" }` value. A plain API payload has none.

Both gateways take the interpreter as their `contracts` option, see [the gateway](./gateway.md#contract-interpretation-opt-in) and [the service-worker gateway](./sw.md#contract-interpretation). To show the diff in a UI, fetch the payload as sent and as accepted, and lay the two out with `@braidlabs/studio`'s `diffPayloads(before, after, { lossyPaths, derivedPaths })`. That is a renderer, not an interpreter. [`examples/sw-gateway`](https://github.com/braidjs/braid/tree/main/examples/sw-gateway)'s `/contract-diff.html` does this.

---

## The `sdui` command

```bash
# In a pull request: fail if the catalog rewrites anything already shipped.
sdui catalog check --published catalog.published.json --next catalog.json

# In the app's build: write the manifest for this binary.
sdui manifest gen --catalog catalog.json --app acme-shop --platform ios \
                  --app-version 5.8.0 --pin hero-banner=2 --out client-manifest.json

sdui manifest fingerprint --in client-manifest.json
sdui catalog id --in catalog.json
```

`catalog check` exits 1 and names each problem:

```
sdui.component.product-card step v1 → v2 ("price becomes an object that can carry a sale price") was edited — published steps are frozen; append a correcting step instead
```

Content already in the field was authored under the published steps and is decoded by exactly those steps for as long as a binary that old is running. So `checkCatalog` reports:

- a published step that was edited or moved, compared exactly rather than by a hash;
- a published version's schema that changed;
- a contract that disappeared, or a version number that went down;
- a slot that was removed or whose `since` changed;
- a critical path that was removed.

A component's `fallback`, `accepts`, `max` and editor metadata are policy and may change. A catalog whose ops cannot be compiled is a usage error (exit 2), not an addition.

`checkCatalog`, `createClientManifest`, `catalogId` and `runSdui` are the same things as functions. `migrate(contract, value, from, to, options)` is the single-payload migration projection is built on; its options are `codeSteps`, `context` and `allowance`.

---

## A2UI

[A2UI](https://a2ui.org/specification/v1.0-a2ui/) is how agents describe UI to renderers: surfaces of components from a catalog, a data model they bind to, and actions back. `@braidlabs/sdui/a2ui` speaks v1.0 and joins it to everything above — an A2UI surface is a screen, and a renderer's catalog is a client manifest — so the projection that keeps native binaries safe from version skew keeps A2UI renderers safe too. `@braidlabs/sdui/web` is a renderer that draws A2UI into the host's own page.

A2UI on its own identifies a catalog by an id and nothing else. A renderer built last spring and one built today look the same if they name the same catalog, and an agent writing for one breaks the other. Here:

- **The agent authors against the catalog's own id** (`catalog.a2ui.catalogId`): the newest version of every component.
- **Each renderer names a catalog id derived from what it can draw** — `…/catalog.json?caps=cv_9f2c…`, from `a2uiCatalogId(catalog, manifest)`. Builds that draw alike share an id.
- **Between them, `createA2uiProjector`** projects each surface to that renderer: downgraded where the steps allow, down the fallback ladder where they do not, never with a guessed value. An update reaches the renderer as just the components whose projection changed. A surface a renderer cannot show honestly is not sent; the agent receives an `INCOMPATIBLE` error and can choose something else.

```ts
import { createA2uiProjector, resolveRendererCapabilities } from '@braidlabs/sdui/a2ui';

// `a2uiRendererCapabilities` from the transport: which renderer is this?
const renderer = resolveRendererCapabilities(capabilities, { catalogs: [catalog], manifests });
if (renderer.status !== 'ok') return refuse(renderer.status); // manifest-unknown, protocol-unsupported

const projector = createA2uiProjector({ catalog, manifest: renderer.manifest, catalogId: renderer.catalogId });
for await (const message of agent) {
  const { toRenderer, toAgent } = projector.push(message);
  toRenderer.forEach(sendToRenderer);
  toAgent.forEach(sendToAgent); // INCOMPATIBLE, or a function the renderer lacks
}
```

### The model, in A2UI terms

| A2UI                                      | SDUI model                                                                                                                                                   |
| :---------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a surface's components, a flat list by id | a screen's tree; `surfaceToScreen` and `treeToComponents` convert; every upstream example round-trips, its unreferenced components reported rather than kept |
| `children: ["a", "b"]`, `child: "a"`      | slots; `max: 1` is a single child. `Tabs.tabs[].child` is a slot with `a2ui: { list, key }`                                                                  |
| `children: { path, componentId }`         | a slot whose one node has `repeat: "<path>"`                                                                                                                 |
| a referenced id not yet sent              | an `sdui.placeholder` node, written back as the same dangling reference                                                                                      |
| one component under two parents           | a copy with `copyOf`, written back as a reference                                                                                                            |
| `@accessibility`, `@checks`, `@metadata`  | `annotations`, carried through projection untouched                                                                                                          |
| `action: { event }` / `{ functionCall }`  | the `a2ui.event` / `a2ui.call` actions; an SDUI catalog's own actions are written as events of their name                                                    |
| `{ "@path" }`, `{ "@call" }` in props     | bound values. A step may move, wrap or drop one; a step that converts, maps or reaches into one is a `gap`                                                   |
| catalog functions                         | `catalog.functions`; `manifest.functions` lists what a renderer implements, and a node calling one it lacks goes down the ladder                             |
| the data model                            | `screen.data`                                                                                                                                                |

`parseA2uiMessage` and `parseA2uiStream` refuse what the v1.0 schemas refuse — and reserved keys, unknown `@` directives, `theme` (removed in v1.0), values past the size limits — with the spec's error codes and a JSON Pointer. `A2uiSurfaces` applies messages by the spec's state rules. `a2uiBasicCatalog` and `a2uiBasicManifest` are the basic catalog as a catalog and as a renderer.

### Prerendering

Projection is a pure function of immutable inputs, and a release serves a finite set of manifests, so every variant can be computed when a screen is published:

```bash
sdui a2ui prerender --catalog catalog.json --screen screens/trip.json \
  --manifest manifests/web-3.0.json --manifest manifests/web-1.9.json \
  --context summer-sale=contexts/summer-sale.json --out prerendered/
```

Each variant is written as the A2UI stream that renderer receives (`.jsonl`) and as the HTML a browser shows before any script runs (`.html`), content-addressed, with `index.json` mapping each catalog id to its variant. `selectPrerendered(index, slug, supportedCatalogIds)` picks one per request. `prerenderA2ui` is the same as a function, and takes a renderer's registry so host components prerender too.

### The renderer: `@braidlabs/sdui/web`

```ts
import { defineA2uiSurface, h } from '@braidlabs/sdui/web';

defineA2uiSurface({
  registry: {
    Card: { element: 'acme-panel' }, // the host's own custom element
    FlightCard: { fragment: { name: 'flight-card', entry: 'https://flights.example/card.js' }, events: { select: 'select' } }, // another team's Braid fragment
    Fare: (c) => h('div', { class: 'fare' }, c.text('label')), // a view, drawn the same on a server
  },
});
```

```html
<a2ui-surface src="/agent/stream" action-url="/agent/actions" catalog-ids="https://acme.example/a2ui/catalog.json?caps=cv_9f2c…"></a2ui-surface>
```

- **Light DOM.** Components are semantic HTML with classes (`a2ui-Button`) and data attributes (`data-variant="primary"`) and no styles of their own: the host's stylesheet is what they look like. `A2UI_DEFAULT_CSS` is a starting point at zero specificity.
- **Braided components.** A component type can be the host's own custom element (props as its `a2ui` property and scalar attributes; children slotted by prop name) or a Braid fragment in contract mode (props as its `props`; a `braid:event` becomes the A2UI action named in `events`, with its detail in the context).
- **Patching, not replacing.** An agent's update never replaces an input under the cursor: focus, caret and selection survive. Prerendered HTML (from `renderA2uiHtml`, or the prerender command) carries `data-a2ui-key`s and the messages that built it, and is adopted in place.
- **Closed and checked.** Bindings, `@checks` and the basic catalog's functions are evaluated by a closed interpreter; a `formatString` template is interpolated only where it was written as one, never from data. Regular expressions are parsed in the A2UI dialect, refused when the spec's rules say they could backtrack or when they would compile to more than 20,000 instructions (nested lookaheads and counted repeats included), and matched by a linear-time NFA. Markdown is the spec's subset — no HTML, images or links; a link is its words.
- **URLs pass a policy** (`urlPolicy`). `javascript:` and `data:text` URLs are never written, and a URL padded with whitespace the URL parser keeps is refused. Links (which need a click) may go to any http(s) host unless `hosts` narrows them. **Media load by themselves**, so a URL built from bound data would send what someone types to whoever it names: absolute media URLs are refused unless their host is in `mediaHosts`.
- **A draw has a budget.** `DRAW_LIMITS` charges each draw for function calls, text (labels, titles, values, check messages, paragraphs — priced by what laying it out costs a browser, `layoutCost`: 1 a character of the letters and punctuation every text font has (Latin-1 and Extended-A, the Romanian and Vietnamese letters, basic Greek and Cyrillic, dashes, quotes and the like); 8 for the scripts measured to cost a few times that (Hebrew, Arabic, Devanagari, Chinese, Japanese, Korean, emoji, combining marks) and for symbols, each 128 code points of which count as a script of their own, since a browser draws them from fonts of their own; 50 for a script broken into lines by dictionary, for every script not measured, and for the letters and punctuation a font may lack (IPA, archaic Latin, polytonic Greek, old Cyrillic, rare punctuation and currency signs, each 32 code points a group); and 1,000 for each change of script, group or direction, and for each control character, unassigned code point, emoji presentation selector and invisible break (a soft hyphen, a zero-width space, a line separator), and 50 for each bracket in right-to-left text, since a browser shapes each run, and may pick a font for it, on its own — so 20,000 characters alternating Latin and Hebrew cost what 20 million plain ones do. A text costs the dearest of itself upper-cased and lower-cased, since CSS may change its case. A draw's text is at most 500,000 of these: layout depends on where text is as well as what, and a flex row measuring every line break of 2,000,000 plain characters of short words took over half a second. An element that sees a draw's layout run long anyway draws less text next time, and lets the limit back slowly), Braid fragments (32 a draw; each is a realm of its own), components and repeated parts drawn (template items, tabs, options — 5,000, a video or audio player counting as 25 and a date input as 4, and fewer after a slow layout), regex steps, and work: every value read — bound or literal, a scalar too — costs what it holds, one unit per value and one per 16 characters of its strings and keys, every time it is read. So whatever a draw does with a value afterwards (walk it, stringify it, hand it to a host element) is paid for before it is done, and a function over a large binding costs as much as the binding is large. Each check, each prop handed to a host element, each date-format letter and each pattern compiled is charged too. The budget is shared by every surface on an element and every renderer function call between draws; in a browser a draw also ends after `DRAW_LIMITS.ms` (100 ms), whatever its units say. Past a limit one placeholder marks where the draw stopped, the rest is not drawn, and the agent is told. A host element is never handed a prop larger than 16,000 characters; a surface that fails to draw is reported (`RENDER_ERROR`) without taking its neighbours with it. Components an agent draws carry opaque ids and names, sit outside any host form (`form="a2ui-detached"`), and a host element is given attributes only for the scalar props its catalog schema declares.
- **What is measured not to freeze or fill the page.** One message carries at most 50,000 values (`A2UI_LIMITS`), which bounds the longest a page spends applying one, and a draw puts at most 5,000 components, repeated parts and markup elements in the page, and one placeholder past them. Messages — from a stream, an action's answer or `push()` — are applied a few milliseconds at a time (a `push()` of one JSON array as text is parsed in one go first, and checked a message at a time; no line may be longer than one message) with the page let run in between, and drawn in a task of their own once a batch is applied — never half of one — with as long between draws as the last one took — so `push()` returns before the page shows what it pushed: `await element.settled()` (or wait for `a2ui:render`), not a microtask. (Prerendered markup is still adopted synchronously, when the element connects.) An update costs what it changes: the data model is written in place, not copied. What a renderer holds is counted in characters as well as values — `DATA_MODEL_LIMITS` (200,000 values and 2,000,000 characters a surface), `SURFACES_LIMITS` (64 surfaces, 2,000,000 characters of components each, 8,000,000 characters in all) — and an update past them is refused. Renderer functions an agent calls are limited too, `CALL_LIMITS` (20 at once, then five a second), since each answer is a request to the agent and its reply may ask for more. The agent hears a bounded amount, `ERROR_LIMITS`: a burst of 20 errors then two a second, each cut to 1,000 characters, and a stream that has had 100 messages refused is hung up on. `e2e/a2ui-exhaustion.e2e.ts` runs, in Chromium, every stream eight rounds of review used to freeze or crash the renderer, and text of each kind the budget prices at the most the budget allows, and holds each to under 300 ms of main-thread time at once. That is evidence, not proof: the renderer runs on the page's thread, layout is the browser's, and pricing it is measurement, so a kind of content nobody has measured may still cost more than it is charged. The renderer prices the text it hands a host's own components as its own, but cannot see their CSS: a host view that sets text in a font of its own should bound what it shows (the example's Fare badge shows 32 characters). For agents you do not trust at all, put `<a2ui-surface>` in a frame of its own origin, where a browser that isolates sites gives it a thread of its own.
- **Not a confidentiality boundary.** `sendDataModel` says whether the data model rides along with messages to the agent; an agent can read any value anyway, by binding it into an action's context. Keep secrets out of a surface's data model.
- **Messages out** are dispatched as a cancelable `a2ui:message` event and POSTed to `action-url` as `{ message, metadata }`, with `a2uiRendererCapabilities` and, for an action on a surface created with `sendDataModel`, `a2uiRendererDataModel`. Errors and renderer functions' answers carry no data model: they happen when the agent says, and writing a large model out for each would be work the agent could ask for without end. A response of more messages is applied. Over MCP they go to tools instead: see [A2UI over MCP](#a2ui-over-mcp).
- **Functions the agent runs.** A gesture whose own call is to a function the renderer does not have sends `callAgentFunction`, its arguments evaluated, instead of failing; it is settled by the agent's `agentFunctionResponse`, value or error, and an answer to a call the element never made is dropped. Only the gesture's own call: a missing function nested in its arguments, or in a binding, still fails, since a value must be there now. `AGENT_CALL_LIMITS` bound it: 100,000 characters of arguments, a burst of 10 then 2 a second (so an agent function wired to every keystroke is refused after the burst), and 64 waiting (past that the oldest is forgotten, and a late answer to it dropped). A call that could not be sent, or that an `a2ui_call_function` result answers without its response, is reported as an `error` naming its `functionCallId`. Over `action-url` a call stays open after the POST, since the answer may come on the stream; one a listener cancels is the listener's to settle; with nowhere to send it, the gesture is reported as an `EXPRESSION_ERROR`; deleting a surface drops its calls.

### A2UI over MCP

The A2UI v1.0 MCP extension (`org.a2ui/ui`): an MCP tool returns A2UI as an `application/a2ui+json` resource beside a text summary, and what the surface does goes back as calls to four app-only tools. Both halves are pure functions in `@braidlabs/sdui/a2ui`, with no MCP SDK imported: the shapes are plain JSON, for the official SDKs or anything else.

**On the server**, a tool answers for the renderer that called it:

```ts
import { A2UI_RESERVED_TOOLS, a2uiMessageFromToolCall, projectA2uiToolResult } from '@braidlabs/sdui/a2ui';

server.setRequestHandler('tools/call', async ({ params }, ctx) => {
  const request = { envelope: ctx.mcpReq.envelope }; // see below
  if (params.name === 'show_trip') return projectA2uiToolResult({ params, request, catalog, manifests, messages, text: 'Your trip: seat 4A.' }).result;
  const call = a2uiMessageFromToolCall(params, request); // a2ui_action, a2ui_error, a2ui_call_function, a2ui_function_response
  if (call && !call.ok) throw new ProtocolError(call.error.code, call.error.message, call.error.data);
  // call.message is the renderer's message — projector.fromRenderer(call.message) — and call.dataModels its synchronized data
});
```

- `mcpRendererCapabilities(params, { initialize, envelope })` reads what the caller can draw in the extension's order: the 2026-07-28 `_meta` client capabilities, legacy per-call `_meta.a2ui`, then the session's `initialize`. An empty `"org.a2ui/ui": {}` is opting in with no catalogs named. Pass the result to `resolveRendererCapabilities` to learn the manifest.
- `projectA2uiToolResult` projects the agent's messages to that manifest, the same version skew every other transport here gets, and returns a `CallToolResult`: `TextContent` first, then the messages in an `EmbeddedResource` for the user only (`audience: ["user"]`), or in `_meta["org.a2ui/ui"].messages` with `carry: 'meta'`, which keeps the JSON out of a model's context even in hosts that ignore `audience`. A caller that declared nothing, named no catalog this server knows, or draws a different catalog gets the text (and `structuredContent`) alone. Each call is projected on its own, as MCP calls are stateless; a server keeping state can run its own projector and wrap what it sends with `a2uiToolResult`.
- `A2UI_RESERVED_TOOLS` are the four tools, as `tools/list` gives them: `visibility: ["app"]`, so no model is offered them, with the fields the extension requires. `a2uiMessageFromToolCall` refuses a call that does not declare A2UI (`-32021` on 2026-07-28, `-32602` before it), since a host that renders neither A2UI nor MCP Apps does not keep app-only tools from its model.
- **The official server SDK moves the reserved `io.modelcontextprotocol/*` keys out of `params._meta`** into `ctx.mcpReq.envelope`. Pass it as `envelope`, or a 2026-07-28 request's capabilities and version are not seen.

**In the browser**, `<a2ui-surface>` talks to one server through the host's MCP client:

```ts
import { a2uiClientCapabilities } from '@braidlabs/sdui/a2ui';

const client = new Client(info, { capabilities: a2uiClientCapabilities(surface.capabilities, own) });
surface.callTool = (params) => client.callTool(params);
const result = await client.callTool({ name: 'show_trip', arguments: {}, _meta: surface.requestMeta() });
await surface.pushToolResult(result);
```

- `pushToolResult` applies a result's A2UI in the extension's order: `_meta["org.a2ui/ui"].messages`, then each `application/a2ui+json` resource, then `structuredContent` as a root `updateDataModel` of the surface the result's `_meta["org.a2ui/ui"].structuredContentSurfaceId` names, or else the one the tool's own `_meta` names (pass the tool as `tools/list` gave it: `pushToolResult(result, tool)`), unless the call already set that surface's data. With no surface named nothing is bound: a guess could replace a model the agent never meant to touch. On the server, `a2uiToolResult` and `projectA2uiToolResult` write that name when given `structuredContentSurfaceId`. A failed call (`isError`) or one not complete (`input_required`) applies nothing; a resource that is not JSON is reported and none of it applied; one for the model only (`audience` without `"user"`) is not drawn. The A2UI media type is matched as MIME types are, ignoring case and parameters. A result is read up to eight messages' worth of resource text (the rest is reported, not read), and reading stops after 100 refused blocks. `a2uiMessagesFromToolResult` is the same, as a pure function.
- With `callTool` set, what the element sends goes to the reserved tools instead of `action-url`, and what the call returns is applied. Each call carries the renderer's capabilities and the data models of the `sendDataModel` surfaces that tool results created (the extension asks for them on every call; a surface the host pushed itself is not the server's). They are sized from the surfaces' own counts before anything is copied: characters of strings and keys plus 24 for every value, up to 4,000,000 a call, past which the largest models are left off first. Each is copied once per change.
- **Nothing an `a2ui_error` call returns is reported back**: neither its refusals nor what it draws wrong, until the agent changes that surface some other way or a person acts on it. One error answering another would not end. That holds for errors only: an answer may still carry `callRendererFunction`, whose response goes back as `a2ui_function_response`, so an agent can keep a renderer busy at `CALL_LIMITS` (five a second), as it can over any transport.
- **Declare A2UI when the client is made.** `a2uiClientCapabilities(surface.capabilities, own)` is the client's own capabilities with the A2UI extension added, its other `extensions` kept (spreading one `extensions` object over another would drop MCP Apps, say). An SDK client sends it in every 2026-07-28 request. `surface.requestMeta()`, or `a2uiRequestMeta({ capabilities, dataModels })`, is the per-call `_meta` for the host's own calls: legacy `_meta.a2ui` and `org.a2ui/rendererDataModel`. It writes `io.modelcontextprotocol/clientCapabilities` only when given the client's own as `clientCapabilities`, because an SDK client merges `_meta` one level deep, and a partial value would replace elicitation, sampling and everything else the client declared.
- **The host keeps the reserved tools from its model.** They are app-only: a host that lists them to a model lets the model act as the user.
- **One element per server, and per conversation.** The extension scopes surfaces to a (UI session, MCP server) pair; the element has one transport, so a host with several servers, or several conversations on one connection, gives each its own element.

Not covered yet: `a2ui://` layout templates (`_meta["org.a2ui/ui"].resourceUri`, `resources/read` and its cache) and `resource_link` items; the MCP catalog's functions (`callMcpTool` and the rest); retrying an `input_required` call. `e2e/a2ui-mcp.e2e.ts` runs it in Chromium against the official SDK client and server, on 2026-07-28 and 2025-11-25.

### MCP Apps inside a surface: `McpApp`

A2UI's MCP catalog has one component, `McpApp`: an MCP App drawn as part of a surface. The element draws it when it is given somewhere to run the app:

```ts
import { defineMcpAppElement } from '@braidlabs/core/mcp-app';
import { defineA2uiSurface } from '@braidlabs/sdui/web';

defineMcpAppElement();
defineA2uiSurface({ mcpApp: { proxy: 'https://sandbox.example.com/__braid/sandbox' } });
```

The element then declares the MCP catalog (`a2uiMcpCatalog`, `A2UI_MCP_CATALOG_ID`) beside the basic one. Each `McpApp` is hosted in core's `<mcp-app>`, on the sandbox origin `proxy` serves. The agent chooses the app; the host chooses what it may reach. Of the origins its `csp` declares, it gets only those listed in `mcpApp.allowedDomains`, matched exactly (none by default). Of the browser features in its `permissions`, it gets only those in `mcpApp.grantedPermissions` (none by default). `sdui` does not import core: the host defines the element, and names its tag in `mcpApp.element` if it is not `mcp-app`.

| The app does                                | The surface                                                                                                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| calls a tool in `allowedTools`              | calls it through `callTool` when that is set, returning the result to the app; otherwise sends an action named after the tool, with the arguments as its context |
| calls any other tool                        | refuses it, as it does A2UI's reserved tools and `a2ui.` names whatever `allowedTools` says                                                                      |
| sends `ui/message`                          | sends an `a2ui.mcpAppMessage` action                                                                                                                             |
| opens a link                                | opens http(s) links only, in a new tab without an opener                                                                                                         |
| changes a bound value (`data-model-change`) | writes it at that key's `data.paths` location, `subpath` included                                                                                                |
| updates its model context                   | writes it at the `modelContext` location, and each `structuredContent` key at the bound key of that name, as the reference renderer does                         |
| calls a function (`function-call`)          | refuses it: this renderer runs none of the MCP catalog's functions                                                                                               |

Each `data.paths` value goes to the app as `ui/notifications/data-model-update` once it is initialized, and again whenever it changes. Nothing is sent before that: what it gets then is what stands. A change the app made itself is not sent back, unless the model holds it otherwise: a `null` that removes a key, or an append at `/-`, comes back once as what now stands. A bound value reaches the app live, including what a person has typed into a field under that path and not yet submitted. Bind only what the app needs, and allow it only the origins it needs. A tool call through `callTool` goes straight to the app's server, with no `a2ui:message` event, carrying the same `_meta` as the host's own calls there. Actions the app raises and the values it writes need no click, so they are rate limited (`MCP_APP_LIMITS.actions`, `.changes`); past the rate they are refused or dropped. `toolInput` and `toolResult` also go as the protocol's own tool input and result, each again whenever it changes, so an app written against `@modelcontextprotocol/ext-apps` hears them in `ontoolinput` and `ontoolresult`. It is not a full MCP host: with nothing bound the app gets no tool input, a tool call with no `callTool` returns empty content, and `resources/read` is not offered. With no `toolInput` bound, the input is the bound keys other than `toolResult` and `modelContext`, sent once any has a value. A write never goes through `__proto__`, `constructor` or `prototype`, and stays within `MCP_APP_LIMITS`. A literal `htmlContent` may run to 1.9M characters as sent (`url_encoded:` and all, so less once decoded), past the usual string limit: an app is one document, often a bundle, and it runs in the sandbox, not the page. Changing the HTML, `csp`, `permissions` or `allowedTools` starts the app again, as does moving it in the page, since its frame goes with it. If the app closes itself or fails, it stays closed until one of those changes, and `mcp-app:error` bubbles from the surface. `e2e/a2ui-mcp-app.e2e.ts` runs this in Chromium, around an app built with the official SDK.

[`examples/helpdesk`](https://github.com/braidjs/braid/tree/main/examples/helpdesk) is a whole app around it: a vendor's MCP server through the gateway, its A2UI in the app's own styles, and an MCP App from the same server whose tool call updates the surface.

`examples/concierge` puts it together: a CMS-authored screen prerendered per renderer, an agent's surface through the projector, `Card` drawn by the host's element and `FlightCard` by a Braid fragment.

---

## Also exported

|                                                                                                                                                                                                                                                                                                                                                |                                                                                                       |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| `contentAddress`, `sha256Hex`, `hash32`                                                                                                                                                                                                                                                                                                        | The content addressing behind `scr_`, `cat_` and `cm_` ids: a synchronous SHA-256 over canonical JSON |
| `changedPaths`                                                                                                                                                                                                                                                                                                                                 | Dot-paths at which two values differ                                                                  |
| `compareVersions`, `parseVersion`                                                                                                                                                                                                                                                                                                              | Dotted-number versions; `null` for anything that is not one                                           |
| `evaluateCondition`, `hiddenByFlagsAlone`, `flagsIn`                                                                                                                                                                                                                                                                                           | The condition language, outside `applyVisibility`                                                     |
| `bucketOf`, `inPercent`, `rolloutPercent`                                                                                                                                                                                                                                                                                                      | The pieces of `assignRollout`                                                                         |
| `contractName`                                                                                                                                                                                                                                                                                                                                 | `sdui.component.<type>`, the name a catalog entry's contract must carry                               |
| `SCREEN_LIMITS`, `CATALOG_LIMITS`, `MANIFEST_LIMITS`, `MIGRATED_DEPTH_LIMIT`, `MIGRATED_VALUE_LIMIT`, `MIGRATED_CHARACTER_LIMIT`, `MIGRATED_PATH_LIMIT`, `MIGRATION_ALLOWANCE`, `TRACE_BUDGET`, `BUCKETS`, `PLACEHOLDER_TYPE`, `SDUI_PROTOCOL_VERSION`, `HANDSHAKE_STATUSES`, `CLOCK_SKEW_LIMIT_MS`, the `*_ID_PREFIX` constants, `SDUI_USAGE` | Constants                                                                                             |

---

## Conformance vectors

The package ships its specification as data in `conformance/`: projection results, state resolutions, handshake outcomes, the sequence rule, buckets, flags, conditions and diffs. A client in another language is correct when it gives the same answers. A device needs only the four state resolvers and `decidePointer`.
