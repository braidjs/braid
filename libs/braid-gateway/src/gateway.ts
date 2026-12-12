import {
  BRAID_ADAPTER_META,
  BRAID_ADAPTER_OPTIONS_META,
  BRAID_FRAGMENT_ID_HEADER,
  BRAID_MAX_HOPS,
  BRAID_PROTOCOL_META,
  BRAID_PROTOCOL_VERSION,
  BRAID_REDIRECT_LOCATION_HEADER,
  BRAID_RETURN_URL_HEADER,
  braidFragmentUrl,
  parseBraidPathname,
  BRAID_SERVICE_WORKER_PATH,
  BRAID_SPECULATION_RULES_PATH,
  BRAID_VITALS_BEACON_PATH,
  BRAID_VITALS_SCRIPT_PATH,
  BRAID_VIA_HEADER,
} from './protocol.js';
import {
  canFetch,
  canList,
  hasAccessRules,
  isOriginSource,
  Principal,
  Registry,
  RegistryRefresh,
  RegistrySource,
  FragmentManifest,
  ResolvedFragmentManifest,
} from './registry.js';
import { createDiscoveryHandler, DiscoveryOptions } from './discovery.js';
import { createPreferencesHandler, type PreferencesOptions } from './preferences.js';
import { speculationRulesFor } from './speculation.js';
import { createSandbox, type SandboxOptions } from './sandbox.js';
import { createBreaker, type BreakerOptions } from './breaker.js';
import { createSingleFlight, singleFlightKey } from './single-flight.js';
import { scopeRequestCookies, scopeResponseCookies, scopeSetCookie, storagePartitionOf, withoutScopedCookies } from './cookie-scope.js';
import { fragmentBaggage, type BaggageOptions } from './baggage.js';
import {
  parseOriginRules,
  resolveRedirectTarget,
  resolveReturnUrl,
  rewriteReturnUrls,
} from './redirect.js';
import {
  parseVitalsBeacon,
  vitalsCollectorScript,
  type FragmentFetchEvent,
  type FragmentFetchHooks,
  type FragmentFetchStart,
  type TelemetryEvent,
  type TelemetryOptions,
} from './telemetry.js';
import {
  cspNonceOf,
  PendingPierceTarget,
  pierceShellHtml,
  PierceTarget,
  prepareFragmentHtml,
  ScriptHint,
  scriptPrefetchHints,
} from './rewriter/transforms.js';

/**
 * Gateway core: fetch-native, platform-neutral origin-front middleware.
 *
 * Two responsibilities:
 *
 * 1. **Namespace routing**: requests under `/__braid/frag/:id/*` address a fragment by id,
 *    exactly — realm stubs, assets, and data. No pattern matching, no request sniffing.
 * 2. **Piercing**: for document requests whose page URL a fragment declares in its
 *    `pierce` patterns, the fragment's server-rendered HTML is interleaved into the shell's
 *    response stream, so fragments paint with the shell's first response.
 *
 * Everything else passes through to the shell untouched.
 */

/** The statuses a fragment answers with when it wants the request to go somewhere else. 304 is not one. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Rewrites a response before the gateway sends it — the shape of `createContractInterpreter()`
 * from `@braidlabs/sdui/interpret`. Typed here so the gateway depends on no interpreter.
 */
export interface ContractInterpreter {
  /**
   * @param upstream the URL the response came from, when `response.url` cannot say: the gateway
   *                 rebuilds a fragment's response, and passes its endpoint URL here.
   */
  interpret(request: Request, response: Response, upstream?: string): Promise<Response>;
}

export interface GatewayOptions {
  /** The fragment registry: inline manifests, a JSON URL, or an async loader. */
  registry: RegistrySource;
  /**
   * Interprets contract payloads on their way to the client, so a client built against an older
   * contract version needs no interpreter of its own. A fragment's responses go past it, and the
   * app's when `toFetchHandler` or `toWebMiddleware` passes a request through to it.
   *
   * ```ts
   * import { createContractInterpreter } from '@braidlabs/sdui/interpret';
   *
   * const gateway = createGateway({ registry, contracts: createContractInterpreter() });
   * ```
   *
   * A request that sends `skew-accept-contract: portfolio-fund; v=1` and reaches a JSON response
   * carrying `skew-contract: …; v=2` receives the v1 payload, with `skew-downgraded-from` and the
   * lost and guessed paths in `skew-lossy-paths` and `skew-derived-paths`. Off by default.
   *
   * `toNodeMiddleware` hands requests the gateway does not own to the next middleware without
   * reading its response, so there only fragment traffic is interpreted.
   */
  contracts?: ContractInterpreter;
  /**
   * Reload the registry source every this many milliseconds, and serve what it returns from then
   * on — a re-pin goes live without a restart.
   *
   * Off by default, which keeps the snapshot model's "a re-pin is a deploy". With a source that
   * follows a moving pointer (`snapshotRegistry` without `pinned`, a URL), this is hot re-pin; with
   * a pinned source it is a cheap no-op. Each reload is all-or-nothing, and one that fails leaves
   * the current registry serving and is reported as a `registry` telemetry event.
   *
   * Instances poll independently, so a fleet converges within one interval rather than at one
   * instant. Not allowed with inline manifests, which cannot change.
   */
  registryRefreshMs?: number;
  /**
   * Supplies the page itself for a document request, in place of the shell app behind the gateway:
   * return HTML, or null to let `next` (the app) answer as usual.
   *
   * Fragments are pierced into what this returns exactly as into an app's response, and a page it
   * answers is served even when no fragment pierces it. This is how a shell defined as data — see
   * `shellDocuments` in `@braidlabs/registry` — is served with no app and no rebuild. Consulted only
   * for document requests (GET, `Sec-Fetch-Dest: document` or an HTML `Accept`).
   */
  documents?: (request: Request, context: DocumentsContext) => Response | null | Promise<Response | null>;
  /**
   * Defaults to 'production'.
   *
   * 'development' is for a gateway on your own machine: it **skips every `access` rule**, lists
   * every fragment with its endpoint in discovery, sends verbose error bodies, and rewrites
   * `Origin` to the endpoint's own. Never set it on a gateway other people can reach.
   */
  mode?: 'production' | 'development';
  /**
   * Additional headers set on every request forwarded to a fragment endpoint.
   *
   * A function is called once per fragment request with the *incoming* request, for headers that
   * describe the current caller — a signed identity assertion, a trace id, a tenant id. A plain
   * object is read once at construction, so anything per-request has to be the function form.
   */
  additionalHeaders?: Record<string, string> | ((request: Request) => Record<string, string>);
  /**
   * Forward the caller's `Cookie` and `Authorization` headers to fragment endpoints.
   *
   * **Off by default, deliberately.** A fragment endpoint is a URL from the registry — frequently
   * a different team, often a different company, sometimes a different network. `Cookie` and
   * `Authorization` authenticate the caller to *the shell's* origin, so forwarding them hands
   * every fragment backend the ability to act as that user against it. That is the whole trust
   * boundary between a host and the fragments it composes.
   *
   * A fragment that needs to identify the caller should be given something scoped to it: an
   * assertion minted per request via {@link GatewayOptions.additionalHeaders}, or a token
   * exchanged for the fragment's own audience. Turn this on only when every endpoint in the
   * registry is inside the same trust boundary as the shell.
   *
   * Or decide per fragment, when only some of them are — the usual case once a gateway composes
   * other teams' gateways:
   *
   * ```ts
   * forwardCredentials: (fragment) => typeof fragment.endpoint === 'string' &&
   *   fragment.endpoint.startsWith('https://orders.internal/'),
   * ```
   *
   * The function is the host's, never the manifest's: a fragment that could declare its own
   * entitlement to the user's cookies would not be behind a boundary at all. A function that
   * throws forwards nothing. The same decision applies to websocket upgrades.
   */
  forwardCredentials?: boolean | ((fragment: FragmentManifest) => boolean);
  /**
   * W3C `baggage` for fragment requests. By default a fragment receives none: the browser's header
   * is dropped rather than copied into every backend. Allowlist the inbound keys to keep, with an
   * optional pattern for their values, and add members of the gateway's own. Only fragments that
   * `forwardCredentials` allows receive any. See `baggage.ts`.
   */
  baggage?: BaggageOptions;
  /**
   * More request headers that carry the caller's identity, stripped alongside `cookie`,
   * `authorization` and `proxy-authorization` whenever {@link GatewayOptions.forwardCredentials}
   * does not allow a fragment.
   *
   * An auth proxy in front of the shell often adds its own: `x-auth-request-access-token`
   * (oauth2-proxy), `cf-access-jwt-assertion` (Cloudflare Access), `x-amzn-oidc-data` (an ALB).
   * The gateway cannot know them, and each one is the user's identity handed to every fragment
   * endpoint unless it is listed here.
   */
  credentialHeaders?: readonly string[];
  /**
   * Publishes a paginated listing of the fragments this gateway serves, for shells that build
   * their UI from the registry instead of hard-coding slot names.
   *
   * Off unless configured: a registry describes internal topology, so exposing it is a choice.
   * See {@link DiscoveryOptions}.
   */
  discovery?: DiscoveryOptions;
  /**
   * Serves each signed-in user's preferences at `/__braid/preferences/*`, for the workspace's
   * `serverStore` (`@braidlabs/console/workspace`): preferences, app settings and saved layouts. Entries are keyed by
   * the `subject` your `principal` resolver returns; a request without one is refused with 401.
   * Off unless configured. See {@link PreferencesOptions}.
   */
  preferences?: PreferencesOptions;
  /**
   * Resolves who is asking, for manifests that declare `access` rules.
   *
   * Wire it to whatever your app already uses for sessions. It is only called for fragments that
   * actually restrict something, so fully public registries never pay for it — and a fragment
   * with `access` rules but no resolver treats every caller as anonymous.
   */
  principal?: (request: Request) => Principal | undefined | Promise<Principal | undefined>;
  /**
   * Whether to pass an incoming `x-forwarded-proto` / `x-forwarded-host` through to fragment
   * endpoints instead of overwriting them from the request's own URL. Defaults to false.
   *
   * Leave it off unless a proxy you control is the only way requests reach this gateway.
   * Otherwise a client can name any host it likes, and a fragment that builds absolute URLs
   * from those headers (reset links, cache keys, redirects) will build them for the attacker's
   * host.
   */
  trustForwardedHeaders?: boolean;
  /**
   * What to do with `Cache-Control` on a page URL some fragment declares in `pierce`.
   *
   * - `'private'` (default) — keep it out of shared caches: `public` and `s-maxage` are dropped
   *   and `private` is added. The browser may still cache it.
   * - `'preserve'` — leave the shell's own headers untouched.
   *
   * The default exists because such a URL has two representations (composed for a navigation,
   * plain for a soft-navigation fetch) and `Vary: sec-fetch-dest` is not enough to protect them:
   * most CDNs, Cloudflare among them, honor `Vary` only for `Accept-Encoding`. A shared cache
   * that ignores it will store one representation and serve it as the other — the fragment
   * silently vanishes from the page, or appears in a payload a router is trying to parse as JSON.
   * Composed pages are also usually personalized, and caching one freezes the fragment's HTML at
   * the shell's TTL, so a fragment deploy stays invisible until the page expires.
   *
   * Choose `'preserve'` only when the pages are genuinely anonymous **and** you have put
   * `sec-fetch-dest` into the edge's cache key. See `docs/braid-cdn.md`.
   */
  pierceCacheControl?: 'private' | 'preserve';
  /**
   * Whether a fragment's `capabilities.network` is turned into a policy on its realm.
   *
   * By default the grant is advisory on the trusted tier: it documents intent and feeds the
   * registry's analysis. With this set, the realm stub of every compat or custom-element fragment
   * that declares one carries `connect-src 'self' <its origins>`:
   *
   * - `'report'` — as `Content-Security-Policy-Report-Only`. Nothing is blocked; the client logs
   *   each request that would have been, under the fragment's name. Start here.
   * - `'enforce'` — as `Content-Security-Policy`. The browser blocks the realm's own `fetch`, XHR,
   *   WebSocket and EventSource requests to any other origin (and JSON module imports, which CSP
   *   counts as connections).
   *
   * It governs what the fragment's realm does, not what the host document does: markup the
   * fragment puts in the page is under the host's policy, and so is anything the realm calls on the
   * host's behalf — `navigator.sendBeacon` (a compat realm's `navigator` is the host's), and any
   * `sharedGlobals` client. Code that deliberately reaches into the host realm gets around it too. It is a tripwire for accidents and naive supply-chain
   * exfiltration, not a security boundary — the trusted tier has none. Fragments that declare no
   * `network` are untouched.
   */
  realmPolicy?: 'report' | 'enforce';
  /**
   * Called for every document request that reaches the shell, with which fragments composed into
   * it. This is what makes traffic-informed impact analysis possible: "after this change, 43 of
   * the 412 page URLs we actually serve stop composing billing".
   *
   * **On the request path, so it must be cheap.** It is called synchronously and never awaited;
   * a sink that does real work should buffer and flush elsewhere. It is also called *outside* any
   * try/catch — a throwing observer will fail the request, which is the honest behavior for a
   * broken observer rather than one that silently records nothing.
   *
   * Off unless configured. Recording the paths a site serves is a data-retention decision, not a
   * default: paths carry identifiers, and sometimes personal ones.
   */
  observe?: (event: RoutingEvent) => void;
  /**
   * Report what the gateway did, and optionally what the browser experienced — per fragment.
   *
   * Distinct from {@link GatewayOptions.observe}, which records *which* fragments composed where
   * so a registry change can be analysed offline. This one records how they *behaved*: fetch
   * outcomes and durations on the server, and web vitals in the browser attributed to the fragment
   * whose subtree they happened in.
   *
   * Off unless configured. Unlike `observe`, the hook is wrapped — a throwing telemetry sink is
   * reported once and then ignored, because a feature meant to be left on in production must not
   * be able to take the site down with it.
   */
  telemetry?: TelemetryOptions;
  /**
   * Stop paying a broken fragment's timeout on every request.
   *
   * A fragment endpoint that is down already costs its full `timeoutMs`; without a breaker it
   * costs that *again* on the next request, and the one after. This converts a slow repeated
   * failure into a fast one — the fallback the manifest already declares is served immediately
   * instead of after the budget expires.
   *
   * `true` takes the defaults (3 consecutive failures, 10s cooldown). Off unless configured,
   * because shedding load is a behaviour change and a deployment should opt into it knowingly.
   */
  breaker?: boolean | Partial<BreakerOptions>;
  /**
   * Collapse concurrent identical fragment fetches into one.
   *
   * A CDN in front of this gateway caches the composed document and does nothing for the origin
   * fetches a cache *miss* still costs. An unbound widget pierced into every page is fetched once
   * per render; fifty concurrent renders are fifty identical fetches. This makes them one.
   *
   * Not a cache: nothing outlives the request that started it, so there is no TTL, no
   * invalidation, and no dependence on which instance a request lands on — which is what makes it
   * safe on ECS or any horizontally scaled deployment.
   *
   * Requests only share a fetch when their `cookie`, `authorization`, `user-agent`, and
   * negotiation headers match exactly, so personalized fragments are never shared between users,
   * and a fragment declaring `access` rules is never shared at all.
   *
   * **On by default**, because it changes how many times an identical fetch is made and nothing
   * else: no response is stored, reused later, or shared across identities. A fragment whose
   * endpoint varies on something the gateway cannot see sets `coalesce: false` on its manifest;
   * set this to `false` to turn the whole mechanism off.
   */
  coalesceFragmentFetches?: boolean;
  /**
   * Serve Braid's service worker from `/__braid/sw.js`. Off by default.
   *
   * Worth doing here for a reason that is not convenience. **A worker's scope is capped by the path
   * it is served from**, so a script at `/__braid/sw.js` defaults to controlling `/__braid/` — which
   * would intercept fragment assets but not the shell's own, making it useless for the chunk-failure
   * case that matters most. Widening it needs a `Service-Worker-Allowed` header on the script
   * response, and the gateway is the one component already sitting in front of the origin that can
   * send it without additional infrastructure configuration.
   *
   * The default scope is `/`. That sounds broad and costs nothing: scope precedence is
   * longest-match, so a worker registered at `/legacy/` still controls clients under `/legacy/`
   * whatever Braid claims — the root is a fallback, not an exclusion, and the handler ignores
   * everything outside the namespace anyway. The override exists for a gateway mounted under a path
   * on an origin it does not own.
   */
  serviceWorker?: boolean | ServiceWorkerOptions;
  /**
   * Tell the browser which links it may fetch or render ahead of a click (Speculation Rules,
   * Chromium), from the fragments whose manifest sets `speculate`.
   *
   * Every HTML document the gateway serves or passes through then carries
   * `Speculation-Rules: "/__braid/speculation-rules.json"`. The header is the same for everyone,
   * so a cached page stays shareable. The rules it points to are built per request from the
   * registry: a fragment the caller may not fetch is left out, and when any fragment has access
   * rules the response is private to the caller. Off by default.
   */
  speculationRules?: boolean;
  /**
   * The path this gateway is mounted under, for a host that shares its domain and does not own the
   * root (`/manage`). The reserved namespaces move under it — `/manage/__braid/frag/…` — and the
   * gateway stops answering them at the root. Pass the same value to `initBraid({ basePath })` in
   * the host page.
   *
   * Only the namespaces move. Page URLs are untouched: `pierce` patterns still match the full
   * pathname, and bound fragments are still fetched at it.
   *
   * Not yet supported together with `serviceWorker`, `discovery`, or `telemetry.webVitals`, which
   * would otherwise keep serving at the root; combining them throws.
   */
  basePath?: string;
  /**
   * A second origin this gateway answers on, for sandboxing MCP App views
   * (`@braidlabs/core/mcp-app`): on it the gateway serves the sandbox proxy at `/__braid/sandbox`
   * and nothing else. See {@link SandboxOptions}.
   */
  sandbox?: SandboxOptions;
  /**
   * Origins a fragment with `redirect: 'navigate'` may send the page to, beyond the host's own
   * origin and the fragment's own endpoint path — typically an identity provider.
   *
   * Exact origins (`https://login.example.com`) or a subdomain wildcard (`https://*.example.com`,
   * which matches `a.example.com` and `a.b.example.com` but not `example.com` itself). A redirect to
   * anywhere else is refused with a 502 rather than followed: it ends up as a top-level navigation,
   * and the fragment's endpoint should not be able to choose where the whole page goes.
   */
  redirectOrigins?: string[];
}

export interface ServiceWorkerOptions {
  /** The scope to claim, sent as `Service-Worker-Allowed`. Defaults to `/`. */
  scope?: string;
  /**
   * The module the generated worker imports `setupBraidWorker` from.
   *
   * A URL your origin serves — the worker runs in its own realm and cannot resolve a bare specifier.
   * Defaults to `/braid-sw.js`, which is where a build that copies `@braidlabs/sw` normally
   * lands it.
   */
  module?: string;
  /** Fragment ids whose realm stubs the worker precaches at install. */
  precache?: readonly string[];
  /** Stamped into the worker so it can report disagreement with the page it is serving. */
  buildId?: string;
}

/**
 * One document request, and what composed into it.
 *
 * Emitted for *every* document request the shell handles, not only pierce-matched ones. A path
 * that composes nothing today is exactly the path that a widened pattern would start composing
 * tomorrow, and analysis needs both sides to report a gain.
 */
export interface RoutingEvent {
  /** Page pathname. Search is excluded — it never affects pierce matching. */
  pathname: string;
  /** Fragment ids that composed into this response, in registration order. */
  fragmentIds: string[];
  at: number;
}

/** Where a fragment websocket upgrade goes, and what may travel with it. See `resolveUpgrade`. */
export interface UpgradeTarget {
  fragmentId: string;
  target: URL;
  forwardCredentials: boolean;
  /** Headers that carry the caller's identity: stripped unless `forwardCredentials`. */
  credentialHeaders: readonly string[];
  /** The `x-braid-via` value for the upstream request, this gateway's hop included. */
  via: string;
  /**
   * When present, the `Cookie` header the upgrade carries *instead of* the caller's (after the
   * credential strip), or `null` for none: a partitioned fragment's own scoped cookies, or the
   * caller's minus every partitioned fragment's (see cookie-scope.ts). A binding must apply it, or
   * it forwards cookies that belong to other fragments.
   */
  cookie?: string | null;
  /**
   * For a partitioned fragment, rewrites a `Set-Cookie` line from the upstream's handshake response
   * into the fragment's scope; an empty result means drop it. A binding must apply it to every
   * `Set-Cookie` it relays to the browser.
   */
  setCookie?: (line: string) => string;
  /**
   * The `baggage` header the upgrade carries instead of the caller's, or `null` for none (see
   * `GatewayOptions.baggage`). A binding must apply it: the caller's own is never forwarded as is.
   */
  baggage?: string | null;
}

/** What the gateway tells a `documents` hook about the registry it is serving right now. */
export interface DocumentsContext {
  /**
   * The manifests the gateway is serving — exactly the array its registry source last returned and
   * it accepted. A hook that renders from the same snapshot (`shellDocuments`) keys on this, so a
   * page's shell can never come from a snapshot the gateway refused to load.
   */
  manifests: readonly FragmentManifest[];
}

export interface BraidGateway {
  /**
   * Handles a request if it belongs to Braid: a fragment-namespace request, or a document
   * request that pierces one or more fragments. Returns null for everything else — the caller
   * passes those through to the shell.
   *
   * @param next fetches the shell application's response. Required for piercing; without it,
   *             document requests are passed through and fragments boot client-side instead.
   */
  handle(request: Request, next?: () => Promise<Response>): Promise<Response | null>;

  /**
   * Headers a binding adds to a page it passes to the app when `handle` returned null — the
   * pointer to the speculation rules, when `speculationRules` is on — or null for none. Set on the
   * way out rather than by reading the app's response, so a passed-through page streams exactly as
   * it would without the gateway. Browsers ignore them on anything but HTML.
   */
  pageHeaders(request: Request): Record<string, string> | null;

  /**
   * The app's response to a request `handle` left to it, as the gateway sends it on: through
   * {@link GatewayOptions.contracts} when that is set, otherwise unchanged. A binding that reads
   * the app's response calls it on every response it passes through.
   */
  interpretContract?(request: Request, response: Response): Promise<Response>;

  /**
   * Resolves a websocket upgrade addressed to a fragment.
   *
   * Dev servers push reloads over websockets, and live apps use them for real work. Both are
   * addressed through the fragment namespace, so the gateway has to say where they go — the
   * socket plumbing itself belongs to the platform binding.
   *
   * A binding other than `toNodeUpgradeHandler` **must** remove `credentialHeaders` from the
   * upstream request when `forwardCredentials` is false, and set `x-braid-via` to `via` — the
   * socket otherwise carries the user's identity past the boundary every fetch respects. It must
   * also replace `cookie` with `cookie` when the target carries one, and pass every `Set-Cookie`
   * of the handshake response through `setCookie` when the target carries that.
   *
   * @returns the endpoint URL to dial, whether the caller's credentials may go with it (the same
   *          {@link GatewayOptions.forwardCredentials} rule as a fetch) and which headers carry
   *          them, and the hop header to send — or null when the request is not a fragment
   *          upgrade, the fragment is unknown, the caller may not load it, or it has already
   *          crossed too many gateways.
   */
  resolveUpgrade(request: Request): Promise<UpgradeTarget | null>;

  /**
   * Whether an upgrade must be refused outright rather than passed to the next handler: one that
   * reached the gateway on its `sandbox` origin, which serves no socket of any kind.
   */
  refusesUpgrade(request: Request): boolean;

  /**
   * Reloads the registry source now and swaps in what it returns. Resolves once the new registry
   * is serving; rejects, leaving the current one serving, when the source fails.
   */
  refreshRegistry(): Promise<RegistryRefresh>;

  /** Stops the `registryRefreshMs` timer. Nothing else holds resources between requests. */
  close(): void;
}

export function createGateway(options: GatewayOptions): BraidGateway {
  const registry = new Registry(options.registry);
  if (options.registryRefreshMs !== undefined) {
    if (!registry.refreshable) {
      throw new Error('braid-gateway: registryRefreshMs needs a registry that can change — a URL or a loader function, not inline manifests');
    }
    if (!(options.registryRefreshMs > 0)) {
      throw new Error(`braid-gateway: registryRefreshMs must be a positive number of milliseconds, got ${options.registryRefreshMs}`);
    }
  }
  // Production unless asked: development skips access rules, so it must never be what a
  // deployment gets for forgetting an option.
  const mode = options.mode ?? 'production';
  const contracts = options.contracts;
  const pierceCacheControl = options.pierceCacheControl ?? 'private';
  const realmPolicy = options.realmPolicy;
  if (realmPolicy !== undefined && realmPolicy !== 'report' && realmPolicy !== 'enforce') {
    throw new Error(`braid-gateway: realmPolicy must be "report" or "enforce", not "${String(realmPolicy)}"`);
  }
  const additionalHeaders = options.additionalHeaders ?? {};
  const resolveAdditionalHeaders = typeof additionalHeaders === 'function'
    ? additionalHeaders
    : () => additionalHeaders;
  const credentialHeaders = [
    ...new Set(['cookie', 'authorization', 'proxy-authorization', ...(options.credentialHeaders ?? [])].map((name) => name.toLowerCase())),
  ];

  /** Whether the caller's `cookie` and `authorization` may go to this fragment's endpoint. */
  const forwardsCredentialsTo = (fragment: FragmentManifest): boolean => {
    const rule = options.forwardCredentials ?? false;
    if (typeof rule !== 'function') return rule;
    try {
      return rule(fragment) === true;
    } catch {
      return false;
    }
  };
  const trustForwardedHeaders = options.trustForwardedHeaders ?? false;
  const serviceWorker = options.serviceWorker
    ? (options.serviceWorker === true ? {} : options.serviceWorker)
    : null;
  const isDevelopment = mode === 'development';
  const telemetry = options.telemetry ?? null;
  const singleFlight = options.coalesceFragmentFetches === false ? null : createSingleFlight();
  const breaker = options.breaker
    ? createBreaker(options.breaker === true ? {} : options.breaker, (transition) =>
        // Routed through the same hook as everything else: a circuit opening is the single most
        // useful thing this gateway can tell an operator, and it should not need its own sink.
        emit({
          kind: 'breaker',
          fragmentId: transition.fragmentId,
          from: transition.from,
          to: transition.to,
          failures: transition.failures,
          at: Date.now(),
        }),
      )
    : null;
  const allowedRedirectOrigins = parseOriginRules(options.redirectOrigins ?? []);
  const warnedNoIdentity = new Set<string>();

  /**
   * Reloads the registry and resets what belonged to the old one: a circuit that opened against a
   * fragment's previous endpoint says nothing about its new one, and a removed fragment's circuit
   * is just memory.
   */
  async function refreshRegistry(): Promise<RegistryRefresh> {
    let result: RegistryRefresh;
    try {
      result = await registry.refresh();
    } catch (error) {
      emit({ kind: 'registry', outcome: 'failed', error: error instanceof Error ? error.message : String(error), at: Date.now() });
      throw error;
    }
    // A request still in flight to an old endpoint may report its outcome after this, against the
    // fresh circuit. One stray result against a threshold of several is not worth a generation
    // counter per circuit.
    for (const id of [...result.removed, ...result.endpointChanged]) breaker?.forget(id);
    if (result.changed) {
      emit({ kind: 'registry', outcome: 'refreshed', fragmentCount: result.fragmentCount, at: Date.now() });
    }
    return result;
  }

  // Sequential, not setInterval: the next reload is scheduled only once this one has finished, so
  // a slow store can never stack reloads on top of each other. Unref'd, so it never keeps a
  // process alive that would otherwise exit.
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const scheduleRefresh = (): void => {
    if (closed || options.registryRefreshMs === undefined) return;
    refreshTimer = setTimeout(() => {
      refreshRegistry()
        .catch(() => undefined) // reported as telemetry; the current registry keeps serving
        .finally(scheduleRefresh);
    }, options.registryRefreshMs);
    (refreshTimer as { unref?: () => void }).unref?.();
  };
  scheduleRefresh();

  /**
   * A fragment that redirects when it cannot tell who the user is will redirect again after the
   * login sends them back, unless something carries their identity to it. Credentials are stripped
   * by default, so say so up front rather than let the first user find out.
   */
  function warnIfNoIdentity(manifest: FragmentManifest): void {
    if (manifest.redirect !== 'navigate' || forwardsCredentialsTo(manifest) || options.additionalHeaders) return;
    // a partitioned fragment always gets back the cookies its own login set
    if (storagePartitionOf(manifest) !== null) return;
    if (warnedNoIdentity.has(manifest.id)) return;
    warnedNoIdentity.add(manifest.id);
    console.warn(
      `braid-gateway: fragment "${manifest.id}" declares redirect: "navigate" but nothing forwards the ` +
        `user's identity to it (forwardCredentials or additionalHeaders). A fragment that redirects ` +
        `because it cannot see who the user is will redirect again after login; the client stops after ` +
        `one round trip and reports an error.`,
    );
  }
  if (Array.isArray(options.registry)) options.registry.forEach(warnIfNoIdentity);

  const vitalsEnabled = telemetry?.webVitals === true;
  const basePath = normalizeBasePath(options.basePath);
  if (basePath) {
    const unsupported = [
      serviceWorker && 'serviceWorker',
      options.discovery && 'discovery',
      options.preferences && 'preferences',
      vitalsEnabled && 'telemetry.webVitals',
      options.speculationRules && 'speculationRules',
    ].filter(Boolean);
    if (unsupported.length) {
      throw new Error(
        `braid-gateway: basePath "${basePath}" is not supported together with ${unsupported.join(', ')} yet — ` +
          `they would still be served at the root of the origin`,
      );
    }
  }
  let telemetryBroken = false;
  const sandbox = createSandbox(options.sandbox, basePath, trustForwardedHeaders);

  /** The namespace route of a request under this gateway's mount, or null when it is not one. */
  function braidRoute(pathname: string) {
    if (!basePath) return parseBraidPathname(pathname);
    return pathname.startsWith(`${basePath}/`) ? parseBraidPathname(pathname.slice(basePath.length)) : null;
  }

  /**
   * Emits a telemetry event, and survives a sink that throws.
   *
   * `observe` deliberately does not do this — a broken analysis hook should fail loudly, because
   * its data is used to make decisions and silently recording nothing is worse than an error. This
   * hook has the opposite risk profile: it is meant to be left on in production, in front of every
   * request, so a bad sink taking the site down would make the safe choice "leave telemetry off".
   * Reported once, then muted, so a sink failing per-request cannot flood the log either.
   */
  function emit(event: TelemetryEvent): void {
    if (!telemetry || telemetryBroken) return;
    try {
      telemetry.on?.(event);
    } catch (error) {
      muteTelemetry(error);
    }
  }

  function muteTelemetry(error: unknown): void {
    telemetryBroken = true;
    console.error('[braid-gateway] telemetry hook threw; telemetry disabled for this process', error);
  }

  /** Opens a fragment fetch's telemetry hooks, muted like `emit` if they throw. */
  function startFetchTelemetry(start: FragmentFetchStart): FragmentFetchHooks | undefined {
    if (!telemetry?.onFragmentFetch || telemetryBroken) return undefined;
    try {
      return telemetry.onFragmentFetch(start) ?? undefined;
    } catch (error) {
      muteTelemetry(error);
      return undefined;
    }
  }

  /**
   * Emits a fragment fetch's outcome, and ends its hooks — even once telemetry is muted, because a
   * span opened before the mute would otherwise never close.
   */
  function emitFetch(hooks: FragmentFetchHooks | undefined, event: FragmentFetchEvent, error?: unknown): void {
    emit(event);
    if (!hooks?.end) return;
    try {
      hooks.end(event, error);
    } catch (thrown) {
      if (!telemetryBroken) muteTelemetry(thrown);
    }
  }

  /** Applies a fragment fetch's hook headers to its request; a hook handing back bad ones is muted. */
  function applyFetchHeaders(hooks: FragmentFetchHooks | undefined, fragmentRequest: Request): void {
    if (!hooks?.headers) return;
    try {
      const headers = Object.entries(hooks.headers);
      // validated whole before any is applied, and matched case-insensitively
      const checked = new Headers(headers.map(([name, value]): [string, string] => [name, value ?? '']));
      // a tracestate belongs to the traceparent it came with
      if (checked.has('traceparent')) fragmentRequest.headers.delete('tracestate');
      for (const [name, value] of headers) {
        if (value === null) fragmentRequest.headers.delete(name);
        else fragmentRequest.headers.set(name, value);
      }
    } catch (error) {
      muteTelemetry(error);
    }
  }

  /** The endpoint fetch, inside the hooks' `run` when they have one, muted like `emit` if it throws. */
  function runFetch(hooks: FragmentFetchHooks | undefined, send: () => Promise<Response>): Promise<Response> {
    if (!hooks?.run || telemetryBroken) return send();
    let sent = false;
    try {
      return hooks.run(() => {
        sent = true;
        return send();
      });
    } catch (error) {
      // a throw from the fetch itself is the fetch's to report; only a hook that failed first is muted
      if (sent) throw error;
      muteTelemetry(error);
      return send();
    }
  }

  /**
   * Resolves the caller, but only when some manifest actually restricts something — a fully
   * public registry never pays for session lookup on every asset request.
   */
  const resolvePrincipal = async (request: Request): Promise<Principal | undefined> =>
    options.principal ? ((await options.principal(request)) ?? undefined) : undefined;

  const discovery = createDiscoveryHandler(registry, options.discovery, mode, resolvePrincipal);
  const preferences = createPreferencesHandler(options.preferences, resolvePrincipal);

  return {
    refreshRegistry,
    pageHeaders,

    interpretContract(request: Request, response: Response): Promise<Response> {
      return contracts ? contracts.interpret(request, response) : Promise.resolve(response);
    },

    close() {
      closed = true;
      clearTimeout(refreshTimer);
    },

    async handle(request: Request, next?: () => Promise<Response>): Promise<Response | null> {
      const requestUrl = new URL(request.url);

      // First: on the sandbox origin nothing else is served, and the path is nobody else's.
      const sandboxed = sandbox.handle(request, requestUrl);
      if (sandboxed) return sandboxed;

      // Only fragment traffic loops: everything else here is answered locally or passed to the shell.
      if (hopCount(request) >= BRAID_MAX_HOPS && braidRoute(requestUrl.pathname)) {
        return htmlResponse(
          `<!doctype html><title>Braid: loop detected</title><p>This request has already crossed ` +
            `${BRAID_MAX_HOPS} Braid gateways. A fragment endpoint probably points back at a gateway on its own path.</p>`,
          508,
          { 'cache-control': 'no-store' },
        );
      }

      if (discovery?.owns(requestUrl.pathname)) {
        return discovery.handle(request, requestUrl);
      }

      if (preferences?.owns(requestUrl.pathname)) {
        return preferences.handle(request, requestUrl);
      }

      if (serviceWorker && requestUrl.pathname === BRAID_SERVICE_WORKER_PATH) {
        return serviceWorkerResponse(serviceWorker);
      }

      if (vitalsEnabled && requestUrl.pathname === BRAID_VITALS_SCRIPT_PATH) {
        return new Response(vitalsCollectorScript(BRAID_VITALS_BEACON_PATH, telemetry?.sampleRate ?? 1), {
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            // Immutable: the script is generated from this gateway's config and changes only when
            // that does, at which point the deployment restarts anyway.
            'cache-control': 'public, max-age=3600',
          },
        });
      }

      if (vitalsEnabled && requestUrl.pathname === BRAID_VITALS_BEACON_PATH) {
        return handleVitalsBeacon(request);
      }

      if (options.speculationRules && requestUrl.pathname === BRAID_SPECULATION_RULES_PATH) {
        return speculationRulesResponse(request);
      }

      const route = braidRoute(requestUrl.pathname);

      if (!route) {
        // A page the gateway leaves to the app comes back null, untouched: the binding adds the
        // page headers on its way through, without the gateway reading the app's response.
        return withPageHeaders(request, await pageResponse(request, requestUrl, next));
      }

      /**
       * Braid requests are routed to the addressed fragment exactly: an unknown fragment id is a
       * 404 (never the app shell, and never a header-based fallback — removed by design).
       */
      const fragment = await registry.getFragment(route.fragmentId);

      if (!fragment) {
        // no protocol meta on purpose: the client's stub verification fails loudly with a named
        // error instead of silently reframing this error document
        return htmlResponse(
          `<!doctype html><title>Braid: unknown fragment</title>` +
            (mode === 'development'
              ? `<p>braid-gateway: no fragment with id "${escapeHtml(route.fragmentId)}" is registered.<br>` +
                `Register a manifest for it in the gateway registry, and ensure @braidlabs/core and @braidlabs/gateway versions match.</p>`
              : '<p>Unknown fragment</p>'),
          404,
        );
      }

      // a fragment may declare who is allowed to load it at all (public unless it says otherwise)
      const denied = await authorizeFetch(request, fragment);
      if (denied) return denied;

      // an MCP server is reached through its namespace and nothing else: no realm, no document
      if (fragment.kind === 'mcp' && route.kind !== 'fragment') {
        return htmlResponse('<!doctype html><title>Braid: not found</title><p>Not found</p>', 404, {
          [BRAID_FRAGMENT_ID_HEADER]: fragment.id,
        });
      }

      switch (route.kind) {
        /**
         * The realm stub: the document the fragment's hidden iframe boots from. It exists so the
         * realm has a real same-origin URL, which is what lets the client `replaceState` it to
         * the fragment's route and make `location`/`history` truthful.
         *
         * Its `<base>` points into the *fragment* namespace, so relative subresource requests
         * made from the fragment's JS context resolve to the fragment's own assets even after
         * the route-url illusion is restored.
         */
        case 'realm': {
          const stub =
            `<!doctype html><title>Braid realm</title>` +
            `<meta name="${BRAID_PROTOCOL_META}" content="${BRAID_PROTOCOL_VERSION}">` +
            `<meta name="${BRAID_ADAPTER_META}" content="${escapeHtml(fragment.adapter)}">` +
            adapterOptionsMeta(fragment, basePath) +
            `<base href="${escapeHtml(braidFragmentUrl(fragment.id, route.pathname, '', basePath))}">`;
          // The stub is generated from the manifest, so it changes when a re-pin changes the
          // fragment's adapter, entry or capabilities. Fresh for five minutes in the browser and one
          // at the edge, so a re-pin propagates quickly; stale-while-revalidate for a day, so a
          // returning visitor's fragment boot never waits on it — the cost is that the first boot
          // after a re-pin may use the previous stub once, while the new one is fetched.
          const network = fragment.capabilities?.network;
          // The realm's own document, so this governs the realm's requests and nothing of the host's.
          // Only plain origins reach the header (the registry warned about the rest), and an empty
          // list is the strictest declaration there is: the host origin only.
          const origins = Array.isArray(network) ? network.filter(isOriginSource) : [];
          const policy: Record<string, string> =
            realmPolicy && Array.isArray(network)
              ? {
                  [realmPolicy === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only']:
                    ["connect-src 'self'", ...origins].join(' '),
                }
              : {};
          // The policy is part of the representation: a browser revalidating a stub cached with an
          // old policy must get a 200 with the new one (or none), not a 304 that leaves it in place.
          const etag = await stubEtag(Object.keys(policy).length ? `${stub}\n${JSON.stringify(policy)}` : stub);
          const cacheHeaders: Record<string, string> = {
            [BRAID_FRAGMENT_ID_HEADER]: fragment.id,
            ETag: etag,
            'Cache-Control': 'public, max-age=300, s-maxage=60, stale-while-revalidate=86400, stale-if-error=86400',
            ...policy,
          };
          if (etagMatches(request.headers.get('if-none-match'), etag)) {
            return new Response(null, { status: 304, headers: cacheHeaders });
          }
          return htmlResponse(stub, 200, cacheHeaders);
        }

        /**
         * The fragment's document, prepared for the host page's DOM: singletons renamed, scripts
         * neutralized, subresource URLs re-rooted into the fragment namespace. Exactly what
         * piercing injects, for the client-boot path.
         */
        case 'document':
          /**
           * A fragment built from an entry module has no document to give: its adapter creates
           * the UI itself. Answering "nothing here" is the truthful response, and keeps a widget
           * that ships only a script from logging a 404 on every boot.
           */
          if (fragment.entry) {
            return new Response(null, {
              status: 204,
              headers: { [BRAID_FRAGMENT_ID_HEADER]: fragment.id },
            });
          }

          return forwardToFragment(
            request,
            requestUrl,
            // an unbound slot already asks for its `src` here, which wins exactly as it does in piercing
            (fragment.bound !== false && fragment.documentPath) || `${route.pathname}${requestUrl.search}`,
            fragment,
            { prepare: true },
          );

        /**
         * The fragment's own endpoint — assets, data, anything it serves — forwarded with the
         * prefix stripped so the endpoint sees the paths it would serve standalone.
         */
        case 'fragment':
          return forwardToFragment(request, requestUrl, `${route.pathname}${requestUrl.search}`, fragment);
      }
    },

    refusesUpgrade(request: Request): boolean {
      return sandbox.serves(request, new URL(request.url));
    },

    async resolveUpgrade(request: Request): Promise<UpgradeTarget | null> {
      const requestUrl = new URL(request.url);

      // a socket loops as easily as a fetch, and has no timeout to end it
      if (hopCount(request) >= BRAID_MAX_HOPS) return null;
      // the sandbox origin serves its proxy page and nothing else, sockets included
      if (sandbox.serves(request, requestUrl)) return null;
      const route = braidRoute(requestUrl.pathname);

      // only the fragment namespace carries live sockets; stubs and documents are plain GETs
      if (!route || route.kind !== 'fragment') return null;

      const fragment = await registry.getFragment(route.fragmentId);
      if (!fragment) return null;

      // a socket is a load like any other, so the same access rule applies
      if (await authorizeFetch(request, fragment)) return null;

      // a fetcher-function endpoint has no origin to dial
      if (typeof fragment.endpoint !== 'string') return null;
      // Streamable HTTP has no sockets, and an MCP server is held to its HTTP surface
      if (fragment.kind === 'mcp') return null;

      const strippedUrl = new URL(requestUrl);
      strippedUrl.pathname = route.pathname;

      try {
        const forwardCredentials = forwardsCredentialsTo(fragment);
        const partition = storagePartitionOf(fragment);
        const cookie = fragmentCookieHeader(request, fragment, forwardCredentials);
        return {
          fragmentId: fragment.id,
          target: resolveEndpointUrl(fragment.endpoint, strippedUrl, fragment.id),
          forwardCredentials,
          credentialHeaders,
          via: appendHop(request),
          ...(cookie === undefined ? {} : { cookie }),
          baggage: forwardCredentials ? fragmentBaggage(request, options.baggage, fragment.id) : null,
          ...(partition === null ? {} : { setCookie: (line: string) => scopeSetCookie(line, partition) }),
        };
      } catch {
        return null;
      }
    },
  };

  /**
   * Applies a fragment's `access.fetch` rule, if it declares one.
   *
   * A caller who may not even *list* the fragment gets a 404: to them it does not exist, and
   * saying otherwise would turn the namespace into an inventory of what they cannot reach. A
   * caller who may list it but not load it gets an honest 403.
   *
   * Both rules are public by default, so a registry that declares no `access` never lands here.
   */
  async function authorizeFetch(
    request: Request,
    fragment: ResolvedFragmentManifest,
  ): Promise<Response | null> {
    if (isDevelopment || !hasAccessRules(fragment)) return null;

    const principal = await resolvePrincipal(request);
    if (canFetch(fragment, principal)) return null;

    if (!canList(fragment, principal)) {
      return htmlResponse(
        `<!doctype html><title>Braid: unknown fragment</title><p>Unknown fragment</p>`,
        404,
      );
    }

    return htmlResponse(
      `<!doctype html><title>Braid: forbidden</title><p>You do not have access to this fragment.</p>`,
      403,
      { [BRAID_FRAGMENT_ID_HEADER]: fragment.id },
    );
  }

  async function forwardToFragment(
    request: Request,
    requestUrl: URL,
    /** The path on the fragment's own endpoint, query included. */
    path: string,
    fragment: ResolvedFragmentManifest,
    options: { prepare?: boolean } = {},
  ): Promise<Response> {
    const result = await fetchFragment(request, requestUrl, path, fragment, 'namespace', !options.prepare);

    if (!result.ok && result.outOfScope) {
      console.warn(String(result.error));
      return htmlResponse(
        mode === 'development'
          ? `<p>braid-gateway: that path is outside the endpoint declared by fragment "${escapeHtml(fragment.id)}", or hides a path separator or dot segment.</p>`
          : '<p>Not found</p>',
        404,
        { [BRAID_FRAGMENT_ID_HEADER]: fragment.id },
      );
    }

    if (!result.ok) {
      return htmlResponse(
        mode === 'development'
          ? `<p>braid-gateway: ${describeFragmentFailure(fragment, result)}.<br>` +
              `Endpoint: ${escapeHtml(describeEndpoint(fragment))}<br>` +
              `Error: ${escapeHtml(String(result.error))}</p>`
          : '<p>There was a problem fulfilling your request.</p>',
        result.timedOut ? 504 : 502,
        { [BRAID_FRAGMENT_ID_HEADER]: fragment.id },
      );
    }

    /**
     * A fragment that opted in with `redirect: 'navigate'` and answered its document request with a
     * redirect. The browser cannot be handed that redirect — a fetch told not to follow it hides
     * where it was going, and one that follows it dies as a CORS error — so the target travels in
     * a header on a 409 the client can read.
     *
     * 409 and not a 3xx, which the browser would turn straight back into an opaque redirect, and
     * not a 2xx, which an older client would render as an empty fragment without a word.
     */
    if (options.prepare && fragment.redirect === 'navigate' && REDIRECT_STATUSES.has(result.response.status)) {
      return navigateResponse(request, requestUrl, fragment, result);
    }

    /**
     * A fragment *document* gets exactly the preparation pierced content gets. Without it the
     * same fragment would behave differently depending on whether it was server-rendered into
     * the page or fetched by the slot — its relative asset URLs would resolve against the host
     * page, and its scripts would arrive live in the host realm.
     *
     * Whatever the endpoint says the body is. The client parses a document response as html no
     * matter its label, so a body skipped for being "not html" — `text/plain`, or no content-type
     * at all — would reach the host page's DOM with its `onerror` handlers live. Preparing it
     * makes it html, and the label says so: the rewriter emits utf-8.
     */
    const isNullBody =
      result.response.status === 204 ||
      result.response.status === 205 ||
      result.response.status === 304 ||
      (result.response.status >= 100 && result.response.status < 200);

    const upstreamBody = isNullBody ? null : result.response.body;
    const prepare = Boolean(options.prepare && upstreamBody);

    const body =
      prepare && upstreamBody ? prepareFragmentHtml(upstreamBody, { fragmentId: fragment.id, basePath }) : upstreamBody;

    const forwarded = new Response(body, result.response);
    // this header means "the gateway verified this target"; a fragment does not get to send it
    forwarded.headers.delete(BRAID_REDIRECT_LOCATION_HEADER);
    if (fragment.kind === 'mcp') hardenMcpResponse(forwarded.headers);
    // a partitioned fragment's cookies land in its own scope (see cookie-scope.ts)
    const partition = storagePartitionOf(fragment);
    if (partition !== null) scopeResponseCookies(forwarded.headers, partition);
    // set, not append: an endpoint that is itself a gateway has already named the fragment
    forwarded.headers.set(BRAID_FRAGMENT_ID_HEADER, fragment.id);
    if (prepare) {
      // the body was transformed, so any length/encoding the endpoint declared no longer describes it
      forwarded.headers.delete('content-length');
      forwarded.headers.delete('content-encoding');
      forwarded.headers.set('content-type', 'text/html; charset=utf-8');
      return forwarded;
    }
    // A fragment's API answers in its own contract versions; the client may be built for others.
    // A string endpoint's URL goes along, because the rebuilt response no longer carries it. A
    // function endpoint's request URL is the gateway's own, built from the client's Host header,
    // so it vouches for nothing: the interpreter's `documentOrigin` decides, or nothing does.
    if (!contracts) return forwarded;
    return contracts.interpret(request, forwarded, typeof fragment.endpoint === 'string' ? result.fragmentRequestUrl.href : undefined);
  }

  /**
   * The `Cookie` header a fragment's endpoint receives, or `undefined` to leave the request as the
   * credential rule left it.
   *
   * A partitioned fragment gets its own cookies — the ones its endpoint set, scoped by the gateway
   * on the way out — whatever `forwardCredentials` says, since nothing of the shell's is in them;
   * the host's own only when `forwardCredentials` allows. Any fragment forwarded the caller's cookies
   * gets them without the partitioned fragments' scoped ones, which belong to those fragments alone.
   * `null` means send none.
   */
  function fragmentCookieHeader(request: Request, fragment: FragmentManifest, forwardCredentials: boolean): string | null | undefined {
    const partition = storagePartitionOf(fragment);
    if (partition !== null) return scopeRequestCookies(request.headers.get('cookie'), partition, forwardCredentials);
    if (forwardCredentials) return withoutScopedCookies(request.headers.get('cookie'));
    return undefined;
  }

  /**
   * Releases a response nobody is going to read, without waiting for it.
   *
   * Not awaited: a coalesced response is one branch of a tee, and a tee branch's `cancel()` settles
   * only when its sibling is cancelled or finishes — a sibling that never reads would stall this
   * request for good.
   */
  function discardBody(response: Response): void {
    response.body?.cancel().catch(() => undefined);
  }

  /**
   * The 409 the client turns into a navigation, or a 502 when the target is not one the host allows.
   */
  async function navigateResponse(
    request: Request,
    requestUrl: URL,
    fragment: ResolvedFragmentManifest,
    result: Extract<FragmentFetchResult, { ok: true }>,
  ): Promise<Response> {
    const upstream = result.response;
    const location = upstream.headers.get('location');
    warnIfNoIdentity(fragment);

    const resolution = location
      ? resolveRedirectTarget({
          location,
          fragmentRequestUrl: result.fragmentRequestUrl,
          endpoint: typeof fragment.endpoint === 'string' ? fragment.endpoint : undefined,
          requestUrl,
          allowedOrigins: allowedRedirectOrigins,
        })
      : ({ ok: false, reason: 'it sent a redirect with no Location' } as const);

    if (!resolution.ok) {
      discardBody(upstream);
      // origin and path only, in the log and the body: the query is where a login keeps its tokens
      console.warn(`braid-gateway: refused a redirect from fragment "${fragment.id}": ${resolution.reason}`);
      return htmlResponse(
        mode === 'development'
          ? `<p>braid-gateway: refused a redirect from fragment "${escapeHtml(fragment.id)}": ${escapeHtml(resolution.reason)}.<br>` +
              `Add the origin to the gateway's redirectOrigins to allow it.</p>`
          : '<p>There was a problem fulfilling your request.</p>',
        502,
        { [BRAID_FRAGMENT_ID_HEADER]: fragment.id },
      );
    }

    const returnUrl = resolveReturnUrl(
      requestUrl,
      request.headers.get(BRAID_RETURN_URL_HEADER),
      request.headers.get('referer'),
    );
    const target = rewriteReturnUrls(resolution.target, returnUrl, {
      fragmentRequestUrl: result.fragmentRequestUrl,
      strippedUrl: result.strippedUrl,
      requestUrl,
    });

    // A fresh set of headers, not the upstream's: its etag, content-type and the rest describe a
    // redirect the browser never sees. Cookies are the exception — a login that sets state before
    // redirecting (an OIDC nonce) breaks if the browser never receives it.
    const headers = new Headers({
      [BRAID_REDIRECT_LOCATION_HEADER]: target,
      [BRAID_FRAGMENT_ID_HEADER]: fragment.id,
      'cache-control': 'no-store',
    });
    const partition = storagePartitionOf(fragment);
    for (const cookie of upstream.headers.getSetCookie()) {
      const line = partition === null ? cookie : scopeSetCookie(cookie, partition);
      if (line) headers.append('set-cookie', line);
    }

    discardBody(upstream);
    return new Response(null, { status: 409, headers });
  }

  type FragmentFetchResult =
    | {
        ok: true;
        response: Response;
        /** What the endpoint was asked for — what a relative `Location` in its answer is relative to. */
        fragmentRequestUrl: URL;
        /** The namespace-stripped URL: the path the fragment sees, on the host's origin. */
        strippedUrl: URL;
      }
    | { ok: false; error: unknown; timedOut: boolean; outOfScope?: boolean };

  /**
   * Fetches from a fragment's endpoint. The namespace prefix is already stripped, so the
   * endpoint sees the same path it would serve standalone.
   */
  async function fetchFragment(
    request: Request,
    requestUrl: URL,
    /** The path on the fragment's own endpoint, query included. */
    path: string,
    fragment: ResolvedFragmentManifest,
    /** What this fetch is for. Only used to label telemetry. */
    phase: 'pierce' | 'namespace' = 'namespace',
    /**
     * The endpoint's response reaches the browser untouched, so the browser's validators describe
     * it and a 304 can pass straight through. Only a namespace asset qualifies.
     */
    passthrough = false,
  ): Promise<FragmentFetchResult> {
    const { endpoint } = fragment;

    // The caller composes the whole path, query included. Whether the page's query belongs on this
    // request is a question only the caller can answer — a namespace request forwards it, a bound
    // fragment renders it, and to a widget the host's `?tab=` means nothing at all.
    // Assigned, never parsed against the request: as a string, a path starting `//` names another
    // host, and a function endpoint would be handed a request for it.
    const queryAt = path.indexOf('?');
    const strippedUrl = new URL(requestUrl.origin);
    strippedUrl.pathname = queryAt === -1 ? path : path.slice(0, queryAt);
    strippedUrl.search = queryAt === -1 ? '' : path.slice(queryAt);

    // every endpoint, a function too: it has no path to stay inside, and may still proxy or serve files
    try {
      assertForwardablePath(strippedUrl.pathname, fragment.id);
    } catch (error) {
      return { ok: false, error, timedOut: false, outOfScope: error instanceof EndpointScopeError };
    }

    let fragmentRequestUrl: URL;
    let fragmentFetch: typeof fetch;

    if (typeof endpoint === 'function') {
      fragmentRequestUrl = strippedUrl;
      fragmentFetch = endpoint;
    } else {
      try {
        fragmentRequestUrl = resolveEndpointUrl(endpoint, strippedUrl, fragment.id);
      } catch (error) {
        return { ok: false, error, timedOut: false, outOfScope: error instanceof EndpointScopeError };
      }
      fragmentFetch = globalThis.fetch;
    }

    const fragmentRequest = new Request(fragmentRequestUrl, request);

    // `new Request(url, request)` copies every header, including the caller's credentials.
    // Those authenticate the caller to the *shell's* origin, and a fragment endpoint is a
    // different origin by construction — so they are removed unless the host has said its whole
    // registry is inside one trust boundary. See `forwardCredentials`.
    // once per request: a function-form rule need not answer the same way twice
    const forwardCredentials = forwardsCredentialsTo(fragment);
    if (!forwardCredentials) {
      for (const name of credentialHeaders) fragmentRequest.headers.delete(name);
    }

    // Cookies, before the single-flight key below is taken, so two sessions never share a fetch.
    // See `fragmentCookieHeader`.
    const cookie = fragmentCookieHeader(request, fragment, forwardCredentials);
    if (cookie !== undefined) {
      if (cookie) fragmentRequest.headers.set('cookie', cookie);
      else fragmentRequest.headers.delete('cookie');
    }

    // Baggage only as the deployment allows, and only inside its trust boundary (see baggage.ts).
    fragmentRequest.headers.delete('baggage');
    const baggage = forwardCredentials ? fragmentBaggage(request, options.baggage, fragment.id) : null;
    if (baggage) fragmentRequest.headers.set('baggage', baggage);

    // Count this gateway as a hop. The inbound value came along with the copied headers, so a chain
    // of gateways accumulates one entry each — see BRAID_MAX_HOPS.
    fragmentRequest.headers.set(BRAID_VIA_HEADER, appendHop(request));

    // Tell the fragment endpoint the protocol and host the *user* reached us on.
    //
    // These are overwritten, not forwarded: an incoming x-forwarded-host is client-controlled,
    // and fragments routinely build absolute URLs from it. Set `trustForwardedHeaders` only
    // when a proxy you control is the sole path to this gateway.
    fragmentRequest.headers.set(
      'x-forwarded-proto',
      (trustForwardedHeaders && request.headers.get('x-forwarded-proto')) || requestUrl.protocol.slice(0, -1),
    );
    fragmentRequest.headers.set(
      'x-forwarded-host',
      (trustForwardedHeaders && request.headers.get('x-forwarded-host')) || requestUrl.host,
    );

    // After the credential strip, so a host can deliberately supply its own `authorization` for
    // a fragment; before the protocol headers below, which are the gateway's to state.
    // Captured, because these names go into the coalescing key below: a function-form
    // `additionalHeaders` varies per caller, and a key blind to it would share one caller's
    // fragment render with another.
    const extraHeaderNames: string[] = [];
    for (const [name, value] of Object.entries(resolveAdditionalHeaders(request))) {
      fragmentRequest.headers.set(name, value);
      extraHeaderNames.push(name);
    }

    // the endpoint serves an embedded fragment, not a full document
    fragmentRequest.headers.set('sec-fetch-dest', 'empty');
    // only codings every platform fetch decodes, so the coding of what comes back is known: a
    // browser's `zstd` would come back decoded by some runtimes and not others (see `forwardable`)
    if (fragmentFetch === globalThis.fetch) fragmentRequest.headers.set('accept-encoding', [...FETCH_DECODED_CODINGS].join(', '));
    // A browser (the gateway in a service worker) forbids the header and drops it without a word:
    // the browser then picks the codings itself and decodes every one it picked.
    const codingsPinned = fragmentRequest.headers.has('accept-encoding');
    fragmentRequest.headers.set('x-braid-fragment-mode', 'embedded');

    /**
     * In development, present the request as coming from the endpoint's own origin.
     *
     * Module scripts are fetched in CORS mode, so the browser attaches the *host page's* origin
     * to every one of a fragment's script requests. Dev servers (Vite, and anything else with
     * cross-origin request protection) reject those with a 403, which shows up as a fragment
     * that boots but renders nothing. The gateway is the origin-front here, so rewriting the
     * header is truthful: from the endpoint's perspective the request did come from its origin.
     *
     * Not done in production, where an endpoint may legitimately want the real origin.
     */
    if (isDevelopment && typeof endpoint === 'string' && fragment.kind !== 'mcp') {
      fragmentRequest.headers.set('origin', new URL(endpoint).origin);
      fragmentRequest.headers.delete('referer');
    }

    // An MCP server validates `Origin` against DNS rebinding (the spec requires it), so it sees the
    // browser's own, even in development — the rewrite above would vouch for any page. Nor does it
    // need the page the user is on: someone else's server learns the host's routes and queries from it.
    if (fragment.kind === 'mcp') fragmentRequest.headers.delete('referer');

    // The page the user is on is for the gateway's redirect handling alone. It can carry a URL hash —
    // an OAuth fragment, a token — and a fragment endpoint is not inside the user's trust boundary.
    fragmentRequest.headers.delete(BRAID_RETURN_URL_HEADER);

    // Anything else is a transformation of the endpoint's body — a prepared document, or a page
    // whose validators are the *shell's* — and the endpoint's 304 would vouch for bytes the
    // browser never received.
    if (!passthrough) {
      fragmentRequest.headers.delete('if-none-match');
      fragmentRequest.headers.delete('if-modified-since');
    }

    // per-fragment timeout budget from the manifest: the whole response, or for a streaming
    // namespace route the time to its headers (see `FragmentManifest.streaming`)
    const streaming = passthrough && fragment.streaming === true;
    const budget = streaming ? headersBudget(fragment.timeoutMs, request.signal) : null;
    const timeoutSignal = budget ? budget.signal : AbortSignal.timeout(fragment.timeoutMs);

    // A tracing hook opens its span here and propagates it: after every other header, so its trace
    // context is the one the endpoint sees, whatever the caller sent.
    const fetchTelemetry = startFetchTelemetry({ fragmentId: fragment.id, phase, method: fragmentRequest.method });
    applyFetchHeaders(fetchTelemetry, fragmentRequest);

    // Refuse before spending the budget. The caller's fallback handling is identical either way —
    // this only changes how long it waits to get there.
    if (breaker && !breaker.allows(fragment.id)) {
      emitFetch(fetchTelemetry, {
        kind: 'fragment-fetch',
        fragmentId: fragment.id,
        phase,
        outcome: 'shed',
        durationMs: 0,
        at: Date.now(),
      });
      return { ok: false, error: new BreakerOpenError(fragment.id), timedOut: false };
    }

    // Measured around the fetch only. The header work above is this process's own time, and
    // attributing it to the fragment's endpoint would make every fragment look slower than it is.
    const startedAt = performance.now();
    // Whether this caller's fetch joined one already in flight: then its trace context never
    // reached the endpoint, and its telemetry says so.
    let key: string | null = null;
    let sent = false;
    const coalesced = () => (key !== null && !sent ? { coalesced: true } : {});

    try {
      // don't follow redirects: they are sent all the way to the client, which can then decide
      // to follow them or not (this keeps window.location correct in the fragment's realm)
      // Coalesced only when the manifest declares no access rules. A gated fragment's response
      // depends on an authorization decision this layer has already made per-request, and sharing
      // one across two callers would share that decision with it.
      // Never a stream: one caller going away would end it for every caller sharing it.
      const requestKey =
        singleFlight && !streaming && fragment.coalesce !== false && !hasAccessRules(fragment) && fragment.redirect !== 'navigate'
          ? singleFlightKey(fragmentRequest, fragmentRequestUrl.href, extraHeaderNames)
          : null;
      // keyed by fragment too: two fragments' fetcher-function endpoints are asked for the same URL
      // (the path alone) and must never be handed each other's response
      key = requestKey === null ? null : `${fragment.id}\u0000${requestKey}`;

      const send = () => {
        sent = true;
        return runFetch(fetchTelemetry, () => fragmentFetch(fragmentRequest, { redirect: 'manual', signal: timeoutSignal }));
      };
      const sentResponse = key ? await singleFlight!.run(key, send) : await send();
      // headers are in: from here a streaming body runs until it ends or the client goes away
      budget?.settle();
      // a function endpoint hands over its own bytes; only the platform fetch decodes them
      const response = forwardable(sentResponse, fragmentFetch === globalThis.fetch, codingsPinned);

      // A 5xx is a reachable endpoint, but it is not a working one — a fragment returning 500 on
      // every request would otherwise hold the circuit closed forever and keep paying for it.
      if (response.status >= 500) breaker?.failed(fragment.id);
      else breaker?.succeeded(fragment.id);

      emitFetch(fetchTelemetry, {
        kind: 'fragment-fetch',
        fragmentId: fragment.id,
        phase,
        // A 5xx is a response, not a failed fetch. Reported as `ok` with its status rather than as
        // an error, because the distinction the operator needs is "did we reach it" — and folding
        // a reachable-but-broken endpoint into the same bucket as an unreachable one loses it.
        outcome: 'ok',
        status: response.status,
        ...coalesced(),
        durationMs: performance.now() - startedAt,
        at: Date.now(),
      });
      return { ok: true, response, fragmentRequestUrl, strippedUrl };
    } catch (error) {
      budget?.settle();
      // the budget's own record: a streaming request's signal also ends when the client leaves
      const timedOut = budget ? budget.timedOut : timeoutSignal.aborted;
      // a caller who hung up says nothing about the endpoint
      if (!budget?.callerLeft) breaker?.failed(fragment.id);
      emitFetch(
        fetchTelemetry,
        {
          kind: 'fragment-fetch',
          fragmentId: fragment.id,
          phase,
          outcome: timedOut ? 'timeout' : 'error',
          ...coalesced(),
          durationMs: performance.now() - startedAt,
          at: Date.now(),
        },
        error,
      );
      return { ok: false, error, timedOut };
    }
  }

  /** A request outside the Braid namespace: a page, composed or passed to the shell. */
  async function pageResponse(
    request: Request,
    requestUrl: URL,
    next: (() => Promise<Response>) | undefined,
  ): Promise<Response | null> {
    // HEAD gets the same answer without the body, so a monitor or link checker in front of a
    // gateway with no app behind it sees the page a browser would.
    if (options.documents && request.method === 'HEAD') {
      const asGet = new Request(request.url, { method: 'GET', headers: request.headers });
      const document = await options.documents(asGet, { manifests: await registry.current() });
      if (document) {
        const headers = new Headers(document.headers);
        headers.append('vary', 'sec-fetch-dest');
        applyPierceCacheControl(headers);
        await document.body?.cancel();
        return new Response(null, { status: document.status, headers });
      }
    }

    const document =
      options.documents && isDocumentRequest(request)
        ? await options.documents(request, { manifests: await registry.current() })
        : null;
    if (document) {
      // The defined document is the shell: pierced like an app's response when fragments match,
      // and served as it is when none do.
      const composed = await handleShellRequest(request, requestUrl, async () => document);
      if (composed) return composed;
      const served = new Response(document.body, document);
      served.headers.append('vary', 'sec-fetch-dest');
      applyPierceCacheControl(served.headers);
      return served;
    }
    return next ? handleShellRequest(request, requestUrl, next) : null;
  }

  /**
   * The headers a page carries because of this gateway, for a browser navigation: today, the
   * pointer to the speculation rules.
   *
   * Every page, not only composed ones: the page that *links* to a fragment's route is the one the
   * browser speculates from, and it is usually not that route. The value is the same for every
   * caller, so it never makes a page private, and a browser ignores it on anything but HTML.
   */
  function pageHeaders(request: Request): Record<string, string> | null {
    if (!options.speculationRules || !isNavigation(request)) return null;
    return { 'speculation-rules': `"${BRAID_SPECULATION_RULES_PATH}"` };
  }

  /** A page the gateway produced, with {@link pageHeaders} on it. */
  function withPageHeaders(request: Request, page: Response | null): Response | null {
    const headers = page && !isOpaque(page) ? pageHeaders(request) : null;
    return headers ? withHeaders(page!, headers) : page;
  }

  /**
   * The rules themselves: the pierce patterns of every fragment that asks for speculation, less
   * those the caller may not list or fetch — as discovery and the namespace keep them out of sight.
   *
   * Private whenever the gateway can tell callers apart (a `principal` resolver) or any fragment
   * has access rules: decided from configuration, so a shared cache never holds a list that a
   * registry refresh has since made personal. Never stored in development, where nothing is filtered.
   */
  async function speculationRulesResponse(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    }
    const manifests = await registry.listFragments();
    const personal = !isDevelopment && (options.principal !== undefined || manifests.some(hasAccessRules));
    const principal = personal ? await resolvePrincipal(request) : undefined;
    const visible = manifests.filter(
      (manifest) => isDevelopment || !hasAccessRules(manifest) || (canList(manifest, principal) && canFetch(manifest, principal)),
    );
    return new Response(request.method === 'HEAD' ? null : JSON.stringify(speculationRulesFor(visible)), {
      headers: {
        'content-type': 'application/speculationrules+json',
        ...(isDevelopment
          ? { 'cache-control': 'no-store' }
          : personal
            ? { 'cache-control': 'private, no-store', vary: 'cookie, authorization' }
            : // short: the registry it comes from refreshes on its own schedule
              { 'cache-control': 'public, max-age=60' }),
      },
    });
  }

  /**
   * Handles a request bound for the shell application.
   *
   * A document navigation to a URL some fragment declares in `pierce` is composed. Any *other*
   * request to such a URL is passed through — but still gets `vary: sec-fetch-dest`, because
   * the same URL now has two representations. Without it a shared cache can store the
   * unpierced shell from a soft-navigation fetch and later serve it to a real navigation,
   * silently dropping the fragment from the page.
   *
   * The unpierced representation is marked shared-cache-unsafe for the same reason the composed
   * one is: it is the *other* half of the pair a cache could confuse. See
   * {@link GatewayOptions.pierceCacheControl}.
   */
  async function handleShellRequest(
    request: Request,
    requestUrl: URL,
    next: () => Promise<Response>,
  ): Promise<Response | null> {
    if (request.method !== 'GET') return null;

    const matches = await registry.matchPierceRoutes(requestUrl.pathname);
    const isDocument = isDocumentRequest(request);

    // Observed before the early return below, so paths that compose *nothing* are recorded too.
    // Only document requests: they are the population that could ever compose, and a soft
    // navigation fetching the same URL is not a second page view.
    if (options.observe && isDocument) {
      options.observe({
        pathname: requestUrl.pathname,
        fragmentIds: matches.map((manifest) => manifest.id),
        at: Date.now(),
      });
    }

    if (matches.length === 0) return null;

    if (isDocument) {
      // a fragment the caller may not load is simply not composed into their page; the slot is
      // left for the client, which will get the same 403/404 and can render it as it sees fit
      const permitted: ResolvedFragmentManifest[] = [];
      for (const fragment of matches) {
        if (!(await authorizeFetch(request, fragment))) permitted.push(fragment);
      }

      if (permitted.length > 0) {
        return pierceDocument(request, requestUrl, next, permitted);
      }
    }

    const shell = await next();
    if (isOpaque(shell)) return shell;
    const isNullBody =
      shell.status === 204 ||
      shell.status === 205 ||
      shell.status === 304 ||
      (shell.status >= 100 && shell.status < 200);
    const passthrough = new Response(isNullBody ? null : shell.body, shell);
    passthrough.headers.append('vary', 'sec-fetch-dest');
    applyPierceCacheControl(passthrough.headers);
    return passthrough;
  }

  /**
   * Composes a document response: the shell, with every fragment that declares this page URL
   * pierced into the slot that names it.
   *
   * The shell and all matching fragments are fetched concurrently, and the fragments' HTML is
   * interleaved into the shell's stream as it arrives — so a fragment never serializes behind
   * the shell, and the page paints with fragments already present.
   *
   * Nor does the shell serialize behind a fragment: the response starts as soon as the *shell*
   * answers, and each fragment is waited for only when the stream reaches its slot. The shell's
   * `<head>` — its stylesheets and scripts — never waits on the slowest fragment's endpoint.
   */
  async function pierceDocument(
    request: Request,
    requestUrl: URL,
    next: () => Promise<Response>,
    matches: ResolvedFragmentManifest[],
  ): Promise<Response | null> {
    const pagePath = `${requestUrl.pathname}${requestUrl.search}`;
    // Started before the shell is awaited, so every fetch is in flight at once. Never rejects: a
    // failure is a result, handled at the slot. (`fetchFragment` can still throw before its own
    // error handling — a header hook that throws, say — and nothing may await these until much
    // later, so that is caught here rather than left as an unhandled rejection.)
    const fragmentResults: Promise<FragmentFetchResult>[] = matches.map((fragment) =>
      // A bound fragment renders the page's own route, so the endpoint gets the page path. An
      // unbound one is chrome: its content lives at one fixed path, and asking a notifications
      // endpoint for `/billing/invoices` is a question it has no answer to.
      fetchFragment(request, requestUrl, fragmentPath(fragment, requestUrl), fragment, 'pierce').catch(
        (error: unknown) => ({ ok: false, error, timedOut: false }),
      ),
    );
    const cancelFragmentBodies = () => {
      for (const pending of fragmentResults) {
        void pending.then((result) => (result.ok ? result.response.body?.cancel() : undefined)).catch(() => undefined);
      }
    };

    let shellResponse: Response;
    try {
      shellResponse = await next();
    } catch (error) {
      cancelFragmentBodies();
      throw error;
    }
    if (isOpaque(shellResponse)) {
      cancelFragmentBodies();
      return shellResponse;
    }

    const isShellNullBody =
      shellResponse.status === 204 ||
      shellResponse.status === 205 ||
      shellResponse.status === 304 ||
      (shellResponse.status >= 100 && shellResponse.status < 200);
    const shell = new Response(isShellNullBody ? null : shellResponse.body, shellResponse);
    shell.headers.append('vary', 'sec-fetch-dest');
    applyPierceCacheControl(shell.headers);

    const isHtml = shell.headers.get('content-type')?.toLowerCase().includes('text/html');

    if (!shell.ok || !isHtml || !shell.body) {
      // nothing to pierce into: hand the shell back untouched, and cancel the fragment bodies as
      // they arrive rather than making the shell wait for them
      cancelFragmentBodies();
      return shell;
    }

    const targets: PendingPierceTarget[] = matches.map((fragment, index) => ({
      fragmentId: fragment.id,
      ...(fragment.src === undefined ? {} : { src: fragment.src }),
      bound: fragment.bound !== false,
      ...(fragment.stream === 'out-of-order' ? { outOfOrder: true } : {}),
      settled: fragmentResults[index].then((result) => pierceContent(fragment, result)),
    }));

    /** What a fragment's fetch puts into its slot: its prepared content, or its fallback. */
    function pierceContent(
      fragment: ResolvedFragmentManifest,
      result: FragmentFetchResult,
    ): Pick<PierceTarget, 'content' | 'fallbackReason' | 'after'> {
      const failed = !result.ok || !result.response.ok || !result.response.body;

      if (!failed) {
        const scripts: ScriptHint[] = [];
        return {
          content: prepareFragmentHtml(result.response.body!, {
            fragmentId: fragment.id,
            basePath,
            onScript: (script) => scripts.push(script),
          }),
          after: () => scriptPrefetchHints(scripts),
        };
      }

      const detail = !result.ok
        ? describeFragmentFailure(fragment, result)
        : `fragment "${fragment.id}" responded with HTTP ${result.response.status}`;
      console.warn(`braid-gateway: not piercing ${pagePath} — ${detail}`);

      if (result.ok) void result.response.body?.cancel();

      // `error-html` is the only fallback that renders something; `omit` and `placeholder`
      // leave the slot empty, and the client runtime fetches the fragment itself — a failed
      // pierce degrades to the client-side boot path rather than to a broken page
      if (fragment.fallback === 'error-html') {
        return {
          content: stringStream(
            mode === 'development'
              ? `<braid-html><braid-body><p>braid-gateway: ${escapeHtml(detail)}</p></braid-body></braid-html>`
              : '<braid-html><braid-body><p>This section is temporarily unavailable.</p></braid-body></braid-html>',
          ),
        };
      }

      return {
        content: null,
        ...(fragment.fallback === 'placeholder' ? { fallbackReason: 'placeholder' } : {}),
      };
    }

    const pierced = new Response(
      pierceShellHtml({
        shell: shell.body,
        fragments: targets,
        // From the shell's own policy — see `cspNonceOf`. Without this, a strict CSP drops the
        // slot layout rule and the collector silently, leaving a page that renders wrong with
        // nothing in any server log to explain it.
        nonce: cspNonceOf(shell.headers),
        // `defer` rather than `async`: the collector registers buffered observers, so it does not
        // race the paint it measures, and deferring keeps it off the parser's critical path.
        ...(vitalsEnabled ? { headScript: `<script src="${BRAID_VITALS_SCRIPT_PATH}" defer></script>` } : {}),
      }),
      shell,
    );
    // the body is transformed, so any length/encoding the shell declared no longer describes it
    pierced.headers.delete('content-length');
    pierced.headers.delete('content-encoding');
    for (const target of targets) {
      pierced.headers.append(BRAID_FRAGMENT_ID_HEADER, target.fragmentId);
    }
    return pierced;
  }

  /**
   * The path this fragment's content is fetched from for a given page.
   *
   * The whole difference between a screen and a widget, in one expression.
   */
  function fragmentPath(fragment: ResolvedFragmentManifest, requestUrl: URL): string {
    // `src` verbatim, query and all: an unbound fragment's content lives at one address, and
    // appending the page's query would give the widget a different cache key on every page it
    // appears on while changing nothing about what it renders.
    if (fragment.bound === false && fragment.src) return fragment.src;
    // verbatim for the same reason: a static origin has one document whatever the route
    if (fragment.documentPath) return fragment.documentPath;
    return `${requestUrl.pathname}${requestUrl.search}`;
  }

  /**
   * The generated worker script.
   *
   * **Kept byte-stable across registry publishes**, deliberately. The tempting move is to bake the
   * pinned snapshot id and the fragment ids into it, since this gateway knows them — but then the
   * script changes on every publish, and every change is a worker update with its own waiting and
   * activation lifecycle. Configuration churn must not become worker churn, so anything that varies
   * with the registry is fetched by the worker at runtime instead.
   */
  function serviceWorkerResponse(config: ServiceWorkerOptions): Response {
    const module = config.module ?? '/braid-sw.js';
    const setup = {
      ...(config.buildId === undefined ? {} : { buildId: config.buildId }),
      ...(config.precache === undefined ? {} : { precache: [...config.precache] }),
    };

    const script =
      `// Generated by @braidlabs/gateway. Serves the Braid namespace only.\n` +
      `import { setupBraidWorker } from ${JSON.stringify(module)};\n` +
      `setupBraidWorker(${JSON.stringify(setup)});\n`;

    return new Response(script, {
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        // The whole reason this lives on the gateway: without it the worker's scope is capped at
        // /__braid/, where it could serve fragment assets but not the shell's own.
        'service-worker-allowed': config.scope ?? '/',
        // A worker script must not be served stale — the browser's update check is the only thing
        // that ever replaces it.
        'cache-control': 'no-cache',
      },
    });
  }

  /**
   * Receives a vitals beacon.
   *
   * Always answers 204, including for a body it rejected. The browser cannot act on an error here
   * — `sendBeacon` fires as the page unloads and nothing is listening for the response — so a
   * status code would only be a signal to whoever is probing the endpoint about what it accepts.
   */
  async function handleVitalsBeacon(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 });

    try {
      const body: unknown = await request.json();
      const known = new Set((await registry.listFragments()).map((fragment) => fragment.id));
      for (const event of parseVitalsBeacon(body, known)) emit(event);
    } catch {
      // A malformed beacon is not worth a log line: it is either a truncated unload or someone
      // poking the endpoint, and neither is actionable.
    }

    return new Response(null, { status: 204 });
  }

  function describeFragmentFailure(
    fragment: ResolvedFragmentManifest,
    result: { timedOut: boolean },
  ): string {
    if (result.timedOut) return `fragment "${fragment.id}" exceeded its ${fragment.timeoutMs}ms timeout budget`;
    if (breaker?.stateOf(fragment.id) === 'open') {
      return `fragment "${fragment.id}" has an open circuit after repeated failures; serving its fallback without attempting a fetch`;
    }
    return `fetching fragment "${fragment.id}" failed`;
  }

  function describeEndpoint(fragment: ResolvedFragmentManifest): string {
    return typeof fragment.endpoint === 'function' ? '[fetcher function]' : String(fragment.endpoint);
  }

  /**
   * Keeps a pierce-matched page URL out of shared caches, unless the app opted out.
   *
   * Rewrites rather than replaces: an app's own `max-age`, `no-store`, or
   * `stale-while-revalidate` is its business — only the *shared*-cacheability directives are
   * touched, because those are the ones that can hand one representation of this URL to a
   * request that asked for the other.
   */
  function applyPierceCacheControl(headers: Headers): void {
    if (pierceCacheControl === 'preserve') return;

    const directives = (headers.get('cache-control') ?? '')
      .split(',')
      .map((directive) => directive.trim())
      .filter((directive) => directive && !/^(public|s-maxage=.*|proxy-revalidate)$/i.test(directive));

    if (!directives.some((directive) => /^(private|no-store)$/i.test(directive))) {
      directives.unshift('private');
    }

    headers.set('cache-control', directives.join(', '));
  }

  /**
   * A gateway-authored response inside a braid namespace.
   *
   * No `Vary` here: since realm stubs and prepared documents have their own paths, every braid
   * URL has exactly one representation and caches on URL alone.
   */
  function htmlResponse(body: string, status: number, headers: Record<string, string> = {}): Response {
    return new Response(body, {
      status,
      headers: {
        'Content-Type': 'text/html;charset=UTF-8',
        ...headers,
      },
    });
  }
}

/**
 * Wraps a gateway as web middleware: braid requests are handled — including document requests
 * that pierce fragments into the shell — and everything else goes to the shell via `next()`.
 *
 * `next` is memoized, so the shell application runs at most once per request no matter how the
 * gateway and the caller interleave.
 */
export function toWebMiddleware(
  gateway: BraidGateway,
): (request: Request, next: () => Promise<Response>) => Promise<Response> {
  return async (request, next) => {
    const shellOnce = once(next);
    return (await gateway.handle(request, shellOnce)) ?? passThrough(gateway, request, await shellOnce());
  };
}

/**
 * Wraps a fetch handler — the shell application as `(Request) => Response` — with the gateway.
 *
 * This is the binding for every web-standard runtime: Cloudflare Workers, Deno, Bun, and
 * h3/Nitro (via `toWebHandler(app)`). It is also the only in-process way to pierce on those
 * runtimes, because piercing needs to *read* the shell's response, which a middleware chain
 * with no return value cannot give it.
 *
 * ```ts
 * // h3 / Nitro
 * import { toWebHandler } from 'h3';
 * export default toFetchHandler(gateway, toWebHandler(app));
 * ```
 */
export function toFetchHandler(
  gateway: BraidGateway,
  appHandler: (request: Request) => Response | Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const shellOnce = once(() => Promise.resolve(appHandler(request)));
    return (await gateway.handle(request, shellOnce)) ?? passThrough(gateway, request, await shellOnce());
  };
}

/**
 * The app's own response to a request the gateway passed to it, with the gateway's page headers,
 * past the contract interpreter when there is one.
 */
async function passThrough(gateway: BraidGateway, request: Request, response: Response): Promise<Response> {
  const interpreted = gateway.interpretContract ? await gateway.interpretContract(request, response) : response;
  const headers = isOpaque(interpreted) ? null : gateway.pageHeaders(request);
  return headers ? withHeaders(interpreted, headers) : interpreted;
}

/** Memoizes an async thunk so the wrapped work happens at most once. */
function once(fn: () => Promise<Response>): () => Promise<Response> {
  let pending: Promise<Response> | undefined;
  return () => (pending ??= fn());
}

/**
 * Whether a request is a top-level document navigation, which is what piercing composes.
 *
 * `sec-fetch-dest` is the reliable signal in browsers; the `accept` heuristic covers clients
 * that don't send fetch metadata (curl, some proxies, tests).
 */
function isDocumentRequest(request: Request): boolean {
  if (request.method !== 'GET') return false;

  const destination = request.headers.get('sec-fetch-dest');
  if (destination) return destination === 'document';

  return request.headers.get('accept')?.includes('text/html') ?? false;
}

/**
 * `basePath` as the URL builders want it: empty, or `/a/b` with no trailing slash. Anything that
 * is not a plain absolute path throws, because the mistake would otherwise show up as a gateway
 * that silently answers nothing. That includes a path the URL parser would rewrite (`/café`, a dot
 * segment): request pathnames arrive parsed, so it could never match one.
 *
 * Kept in sync with the client's copy in `@braidlabs/core`'s config.
 */
function normalizeBasePath(basePath: string | undefined): string {
  const trimmed = (basePath ?? '').replace(/\/+$/, '');
  if (trimmed && (!/^(\/[^/?#\s]+)+$/.test(trimmed) || new URL(trimmed, 'http://braid.invalid').pathname !== trimmed)) {
    throw new Error(`braid-gateway: basePath "${basePath}" must be an absolute path such as "/manage"`);
  }
  return trimmed;
}

/**
 * Resolves a namespace-stripped request against a fragment's endpoint, **within the endpoint's
 * own path**.
 *
 * `new URL('/admin', 'https://internal/apps/billing/')` yields `https://internal/admin`: an
 * absolute path replaces the endpoint's path entirely. Left alone, that turns the gateway into
 * a proxy for the endpoint host's whole origin rather than the subtree the manifest declared.
 * So the endpoint's path is treated as a prefix.
 *
 * The containment check afterwards is belt-and-braces: dot segments, including percent-encoded
 * ones (`%2e%2e`), are already normalized when the incoming request URL is parsed, which takes
 * such a request out of the fragment namespace entirely before it ever reaches here. The check
 * costs nothing and does not assume every runtime normalizes identically.
 *
 * What URL parsing does not normalize is a separator or dot segment hidden inside a segment;
 * see {@link assertForwardablePath}, which runs first.
 */
export function resolveEndpointUrl(endpoint: string, strippedUrl: URL, fragmentId: string): URL {
  assertForwardablePath(strippedUrl.pathname, fragmentId);

  const endpointUrl = new URL(endpoint);
  const basePath = endpointUrl.pathname.endsWith('/') ? endpointUrl.pathname.slice(0, -1) : endpointUrl.pathname;

  // Assigned, never parsed: as a string, a path starting `//` is a protocol-relative URL naming
  // another host, and a pathless endpoint would put nothing in front of it.
  const resolved = new URL(endpointUrl.origin);
  resolved.pathname = `${basePath}${strippedUrl.pathname}`;
  resolved.search = strippedUrl.search;

  if (basePath && resolved.pathname !== basePath && !resolved.pathname.startsWith(`${basePath}/`)) {
    throw new EndpointScopeError(
      `braid-gateway: a request for fragment "${fragmentId}" resolved to "${resolved.pathname}", outside its ` +
        `endpoint path "${basePath}/" — refusing to forward it`,
    );
  }

  return resolved;
}

/** Thrown when a namespace request would reach outside its fragment endpoint's declared path. */
class EndpointScopeError extends Error {}

/** How many layers of percent-encoding are looked through. An upstream chain rarely decodes more than twice. */
const MAX_DECODE_PASSES = 3;

/**
 * Refuses a path that could mean something else to an upstream than it does as a string: one with
 * a segment that — once decoded, as far as it decodes — is a dot segment, or holds a path
 * separator or a NUL. Applied to every fragment request, whatever kind of endpoint serves it.
 *
 * - `..%2f..%2fadmin` is one segment to a URL parser, and `../../admin` to an upstream that
 *   decodes `%2F` before resolving.
 * - `..;/` is not a dot segment to a URL parser, and is one to a servlet container, which drops
 *   `;parameters` before resolving. So the part before the first `;` is what is tested.
 * - Compatibility forms are folded (NFKC) before testing: `．．` and `／` are `..` and `/` to a
 *   file system that best-fits them.
 *
 * A segment that is not valid percent-encoding (a bare `%`) is refused too, rather than guessed at.
 */
function assertForwardablePath(pathname: string, fragmentId: string): void {
  const refuse = (why: string): never => {
    throw new EndpointScopeError(
      `braid-gateway: a request for fragment "${fragmentId}" has ${why}, which could resolve outside the fragment's ` +
        `endpoint upstream — refusing to forward it`,
    );
  };
  for (const segment of pathname.split('/')) {
    let decoded = segment;
    for (let pass = 0; pass < MAX_DECODE_PASSES && decoded.includes('%'); pass++) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        // the segment as sent must decode; a later layer that does not is just text
        if (pass === 0) refuse('a path segment that is not valid percent-encoding');
        break;
      }
      if (next === decoded) break;
      decoded = next;
    }
    const folded = decoded.normalize('NFKC');
    const bare = folded.split(';', 1)[0].replace(/[ \t]+$/, '');
    if (bare === '.' || bare === '..') refuse('a dot segment hidden by encoding or path parameters');
    if (/[/\\\0]/.test(folded)) refuse('an encoded path separator');
  }
}

/**
 * The breaker refused a request without making it.
 *
 * A distinct type so the failure description can say the circuit is open rather than blame the
 * endpoint for a request it never received — an operator reading "fetching fragment X failed"
 * about a fetch that never happened would go and check the wrong system.
 */
class BreakerOpenError extends Error {
  constructor(fragmentId: string) {
    super(`fragment "${fragmentId}" has an open circuit; not attempting a fetch`);
    this.name = 'BreakerOpenError';
  }
}

function stringStream(content: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(content));
      controller.close();
    },
  });
}

/**
 * The manifest fields an adapter needs, serialized onto the realm stub.
 *
 * Only fields that mean something to *some* adapter travel here — the runtime itself never reads
 * them. Emitted only when there is something to say, so a compat fragment's stub is unchanged.
 */
function adapterOptionsMeta(fragment: ResolvedFragmentManifest, basePath: string): string {
  const options: Record<string, unknown> = {};

  // `entry` is a path on the fragment's *own* origin, so it is re-rooted into the fragment's
  // namespace exactly as the subresource URLs in its HTML are — a manifest never has to know
  // the gateway's URL layout. URLs with a scheme are somebody else's origin; left alone.
  if (fragment.entry) {
    options['entry'] = /^[a-z][a-z0-9+.-]*:|^\/\//i.test(fragment.entry)
      ? fragment.entry
      : braidFragmentUrl(
          fragment.id,
          fragment.entry.startsWith('/') ? fragment.entry : `/${fragment.entry}`,
          '',
          basePath,
        );
  }
  if (fragment.element) options['element'] = fragment.element;
  if (fragment.events) options['events'] = Object.keys(fragment.events);
  // Capabilities ride the same stub as the adapter options: the client needs them before it opens
  // the boundary, and the stub is the one thing it reads before anything else crosses.
  if (fragment.capabilities) options['capabilities'] = fragment.capabilities;
  if (fragment.requires?.length) options['requires'] = fragment.requires;

  if (Object.keys(options).length === 0) return '';

  return `<meta name="${BRAID_ADAPTER_OPTIONS_META}" content="${escapeHtml(JSON.stringify(options))}">`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** The `x-braid-via` value for an upstream request: the inbound hops plus this gateway's. */
function appendHop(request: Request): string {
  return [request.headers.get(BRAID_VIA_HEADER), 'braid'].filter(Boolean).join(', ');
}

/**
 * A response with nothing to compose or annotate: a browser's opaque redirect (status 0), which is
 * what a navigation's own `fetch` returns when the shell redirects, or a network error. Neither can
 * be copied into a new `Response`, and both are for the browser to act on as they are.
 */
function isOpaque(response: Response): boolean {
  return response.status === 0;
}

/** A top-level browser navigation: the request a page's own headers are for. */
function isNavigation(request: Request): boolean {
  return request.method === 'GET' && request.headers.get('sec-fetch-dest') === 'document';
}

/**
 * The response with these headers set. A response's headers are often immutable (one `fetch`
 * returned), so it is copied then — the body streams through the copy untouched.
 */
function withHeaders(response: Response, headers: Record<string, string>): Response {
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  } catch {
    const copy = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
    return copy;
  }
}

/** How many Braid gateways a request has already crossed, from its `x-braid-via` entries. */
function hopCount(request: Request): number {
  const via = request.headers.get(BRAID_VIA_HEADER);
  return via ? via.split(',').filter((entry) => entry.trim()).length : 0;
}

/** The content codings every platform `fetch` decodes before handing over the body. */
const FETCH_DECODED_CODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br']);

/**
 * Headers that describe one connection, not the response (RFC 9110 §7.6.1). The gateway's
 * connection to the client is its own; forwarding the endpoint's would let the endpoint frame it —
 * a `transfer-encoding: identity` with the length removed leaves the body unframed on a keep-alive
 * connection, and a proxy in front may read the rest as its next response.
 */
const HOP_BY_HOP_HEADERS = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization'];

/**
 * The abort signal of a streaming namespace fetch: it fires when the endpoint has not sent its
 * headers within `timeoutMs`, or when the caller goes away — before the headers or after, since a
 * stream nobody reads would otherwise run as long as the endpoint keeps writing.
 */
function headersBudget(timeoutMs: number, callerSignal: AbortSignal | undefined) {
  const controller = new AbortController();
  let timedOut = false;
  let callerLeft = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(`no response headers within ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  const onCallerAbort = () => {
    callerLeft = true;
    clearTimeout(timer);
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal?.aborted) onCallerAbort();
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    get callerLeft() {
      return callerLeft;
    },
    /** Headers are in, or the fetch failed: the time limit no longer applies. */
    settle() {
      clearTimeout(timer);
    },
  };
}

/**
 * Response headers that act on the origin they arrive on — the host's, through the namespace. A
 * fragment is the host's own team; an MCP server is often a vendor's, and none of these is any part
 * of Streamable HTTP: the session travels in `Mcp-Session-Id`, and the browser's client is same-origin.
 */
const MCP_DROPPED_RESPONSE_HEADERS = [
  'set-cookie',
  'clear-site-data',
  'service-worker-allowed',
  'strict-transport-security',
  'refresh',
  'link',
];

/**
 * Holds an MCP server's response to what Streamable HTTP needs: no header that acts on the host's
 * origin, and nothing it sends can run there — a link to an HTML response from it opens as an inert,
 * sandboxed document, not a page of the host's.
 */
function hardenMcpResponse(headers: Headers): void {
  for (const name of MCP_DROPPED_RESPONSE_HEADERS) headers.delete(name);
  for (const name of [...headers.keys()]) if (name.startsWith('access-control-')) headers.delete(name);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', "sandbox; default-src 'none'");
}

/**
 * An endpoint's response with headers that describe what the gateway will actually send.
 *
 * Hop-by-hop headers always go, with any the endpoint's `connection` names. And when the platform
 * `fetch` produced the response (`decodedByFetch`), the body was decoded but `content-encoding` and
 * `content-length` still describe the bytes on the wire. Forwarded as they are, the client gets a
 * body it cannot decode and — worse, on Node, which writes whatever bytes it is given — more bytes
 * than the declared length on a keep-alive connection. The surplus is read as the start of the
 * *next* response on that socket, so a different request fails. So for a coding `fetch` decodes,
 * both go and the server frames the body itself; any other coding is refused (below). An identity
 * response keeps its length. (The Node binding also refuses to write past a declared length,
 * whatever produced it.)
 *
 * Only what the platform `fetch` returned: a function endpoint hands over its own bytes and is
 * trusted to describe them — one that wraps `fetch` must drop these headers itself. On Workers,
 * which would re-encode a passed-through body, this costs the compression of that one hop.
 *
 * Where the codings could not be pinned (`codingsPinned` false: a browser, which forbids setting
 * `accept-encoding`), the browser asked for them and decodes all it asked for, so none is refused.
 */
function forwardable(response: Response, decodedByFetch: boolean, codingsPinned = true): Response {
  const encoding = response.headers.get('content-encoding');
  const connection = response.headers.get('connection');
  const reframe = decodedByFetch && encoding !== null;
  // A coding the gateway did not ask for (it asks for exactly FETCH_DECODED_CODINGS): whether this
  // runtime's fetch decoded it varies — Node's decodes zstd — so neither the length nor the coding
  // can be said to describe the body. Refused, the same on every runtime, rather than guessed at.
  const codings = encoding?.split(',').map((coding) => coding.trim().toLowerCase()).filter(Boolean) ?? [];
  if (reframe && codingsPinned && codings.some((coding) => coding !== 'identity' && !FETCH_DECODED_CODINGS.has(coding))) {
    void response.body?.cancel();
    return new Response(`braid-gateway: the endpoint answered in content-encoding "${encoding}", which was not requested`, {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  if (!reframe && !HOP_BY_HOP_HEADERS.some((name) => response.headers.has(name))) return response;

  const headers = new Headers(response.headers);
  for (const name of connection?.split(',') ?? []) if (name.trim()) headers.delete(name.trim());
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  if (reframe) {
    headers.delete('content-length');
    headers.delete('content-encoding');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Realm stub ETags by stub content, so a hot path does not hash the same few hundred bytes twice. */
const stubEtags = new Map<string, string>();

/** A strong ETag over a realm stub's content. */
async function stubEtag(stub: string): Promise<string> {
  const cached = stubEtags.get(stub);
  if (cached) return cached;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stub));
  const etag = `"${btoa(String.fromCharCode(...new Uint8Array(digest).slice(0, 12)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')}"`;
  // Bounded by the registry's size times its realm paths; cleared wholesale if something unusual
  // (a fragment generating endless distinct stubs) ever grows it.
  if (stubEtags.size > 10_000) stubEtags.clear();
  stubEtags.set(stub, etag);
  return etag;
}

/**
 * If-None-Match, compared weakly as RFC 9110 requires: a CDN that compresses at the edge turns a
 * strong `"x"` into `W/"x"`, and the header may list several tags or be `*`.
 */
function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag);
}
