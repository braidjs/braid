import { A2UI_RESERVED_TOOLS, type McpToolCallParams } from '../a2ui/mcp.js';
import { A2UI_LIMITS } from '../a2ui/messages.js';
import { formatPointer, resolvePointer } from '../a2ui/surfaces.js';
import { isRecord } from '../lib/internal.js';
import { Bucket } from './bucket.js';
import type { ComponentRenderer, RenderContext } from './render.js';
import type { ViewElement } from './view.js';

/**
 * `McpApp`, from A2UI's MCP catalog: an MCP App drawn inside a surface.
 *
 * The surface draws the component as a small bridge element, and the bridge hosts the app in the
 * host's own MCP App element — `<mcp-app>` from `@braidlabs/core/mcp-app` — in its shadow root, so
 * the app runs in a sandboxed frame on another origin, with the network its `csp` declares and the
 * host allows, and the browser features its `permissions` ask for and the host grants. This package
 * does not depend on core: the host defines the element, and names its tag if it is not `mcp-app`.
 *
 * What the app may do, and where it goes:
 *
 * | from the app                       | here                                                          |
 * | ---------------------------------- | ------------------------------------------------------------- |
 * | `tools/call`, a tool in `allowedTools` | the surface's `callTool` when it has one, the result returned to the app; otherwise an action named after the tool, with its arguments as context |
 * | `tools/call`, any other tool       | refused, as are A2UI's own tools and `a2ui.` names whatever the list says |
 * | `ui/message`                       | an `a2ui.mcpAppMessage` action                                |
 * | `ui/open-link`                     | http(s) only, in a new tab without an opener                  |
 * | `ui/notifications/data-model-change` | written to the `data.paths` location of its key, `subpath` included |
 * | `ui/update-model-context`          | written to the `modelContext` location, and each `structuredContent` key to the bound key of its name |
 * | `ui/requests/function-call`        | refused: this renderer runs none of the MCP catalog's functions |
 *
 * Actions an app raises, and the values it writes, are rate limited (`MCP_APP_LIMITS`): an app needs
 * no person's click to send them. Bound values go to the app as `ui/notifications/data-model-update`
 * once it is initialized and whenever they change — not when the change was its own, unless the
 * model holds it otherwise (a null that removes a key, an append at `/-`). `toolInput` and
 * `toolResult` also go as the protocol's own tool input and result, so a view written against
 * `@modelcontextprotocol/ext-apps` hears them in `ontoolinput` and `ontoolresult`.
 */

export interface McpAppOptions {
  /** The sandbox proxy, on an origin of its own: what `<mcp-app>` takes as `proxy`. */
  readonly proxy: string;
  /** The tag the host defined core's MCP App element under. `mcp-app` by default. */
  readonly element?: string;
  /**
   * The browser features an app may have when it asks for them — `camera`, `clipboardWrite` and
   * the rest of `_meta.ui.permissions`. None by default.
   */
  readonly grantedPermissions?: readonly string[];
  /**
   * The origins an app may reach when its `csp` declares them, written as the `csp` writes them
   * (`https://api.example.com`): the agent chooses the app, and the host chooses where it may send
   * what it is shown. An entry the host does not list is dropped. None by default.
   */
  readonly allowedDomains?: readonly string[];
}

/** What one app may bind, and send. */
export const MCP_APP_LIMITS = Object.freeze({
  /** Names in `allowedTools`; past it the rest are not allowed. */
  tools: 64,
  /** Keys in `data.paths`; past it the rest are not bound. */
  paths: 32,
  /** The characters of a value the app writes, or of a tool call's arguments. */
  valueChars: 64_000,
  /** The segments of a change's `subpath`. */
  subpathSegments: 32,
  /** Actions an app raises — messages, tool calls with no `callTool` — a burst, then a few a second. */
  actions: Object.freeze({ burst: 10, perSecond: 2 }),
  /** Values an app writes: a burst, then this many a second. Past it a write is dropped. */
  changes: Object.freeze({ burst: 50, perSecond: 25 }),
});

const DATA_MODEL_UPDATE = 'ui/notifications/data-model-update';
const DATA_MODEL_CHANGE = 'ui/notifications/data-model-change';
const MESSAGE_ACTION = 'a2ui.mcpAppMessage';
const URL_ENCODED = 'url_encoded:';
const RESERVED = new Set(['toolInput', 'toolResult', 'modelContext']);
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const RESERVED_TOOLS = new Set<string>(
  A2UI_RESERVED_TOOLS.map((tool) => tool.name),
);
const CSP_LISTS = [
  'connectDomains',
  'resourceDomains',
  'frameDomains',
  'baseUriDomains',
];
const KEY = /^[A-Za-z_$][\w$.-]{0,63}$/;
const CHANGE_EVENT = 'a2ui-mcp-app:change';
const ACTION_EVENT = 'a2ui-mcp-app:action';

/** What the bridge is handed on each draw besides the HTML: plain data, as a view's props are copied. */
interface McpAppConfig {
  readonly allowedTools: readonly string[];
  readonly csp?: Record<string, unknown>;
  readonly permissions?: Record<string, unknown>;
  /** Each bound key's current value. */
  readonly data: Record<string, unknown>;
}

/** Core's `<mcp-app>`, as far as the bridge uses it. */
interface McpAppHost extends HTMLElement {
  proxy: string;
  resource: { html: string; meta?: Record<string, unknown> };
  tools: readonly { name: string }[];
  allowedTools: readonly string[] | undefined;
  grantedPermissions: readonly string[];
  handler: unknown;
  toolInput: Record<string, unknown> | undefined;
  toolResult: unknown;
  notify(method: string, params: unknown): void;
}

/** The last few decoded documents: decoding a large one on every draw is work for nothing. */
const decoded = new Map<string, string>();
function decodeHtml(text: string): string {
  if (!text.startsWith(URL_ENCODED)) return text;
  let html = decoded.get(text);
  if (html === undefined) {
    try {
      html = decodeURIComponent(text.slice(URL_ENCODED.length));
    } catch {
      html = '';
    }
    if (decoded.size >= 8) decoded.delete(decoded.keys().next().value!);
    decoded.set(text, html);
  }
  return html;
}

/** `data.paths`, as far as it is well formed: key → pointer. */
function pathsOf(data: unknown): Map<string, string> {
  const paths = new Map<string, string>();
  const raw = isRecord(data) ? data['paths'] : undefined;
  if (!isRecord(raw)) return paths;
  for (const [key, path] of Object.entries(raw)) {
    if (paths.size >= MCP_APP_LIMITS.paths) break;
    if (KEY.test(key) && typeof path === 'string' && path.length <= 1_024)
      paths.set(key, path);
  }
  return paths;
}

/** The component, drawn as `bridge`: the tag the surface defined its bridge under. */
export function mcpAppComponent(bridge: string): ComponentRenderer {
  return (context: RenderContext): ViewElement => {
    const title = context.text('title');
    const tools = context.raw('allowedTools');
    const allowedTools = Array.isArray(tools)
      ? [
          ...new Set(
            tools.filter(
              (name): name is string =>
                typeof name === 'string' &&
                name.length > 0 &&
                name.length <= 128 &&
                // what the renderer itself sends, which an app is not to forge
                !RESERVED_TOOLS.has(name) &&
                !name.startsWith('a2ui.'),
            ),
          ),
        ].slice(0, MCP_APP_LIMITS.tools)
      : [];
    const csp = context.value('csp');
    const permissions = context.value('permissions');
    const paths = pathsOf(context.raw('data'));
    const data: Record<string, unknown> = {};
    for (const [key, path] of paths) data[key] = context.at(path).value;
    // A literal is read as sent: it is a document for the sandbox, not text for this page's budget.
    const raw = context.raw('htmlContent');
    const html = decodeHtml(
      typeof raw === 'string' ? raw : context.text('htmlContent'),
    );
    const config: McpAppConfig = {
      allowedTools,
      ...(isRecord(csp) ? { csp } : {}),
      ...(isRecord(permissions) ? { permissions } : {}),
      data,
    };
    return {
      tag: bridge,
      attrs: { role: 'region', 'aria-label': title || 'MCP App' },
      // the document as a string of its own: compared as it is, not copied, on every draw
      props: { mcpAppHtml: html, mcpApp: config },
      on: {
        [CHANGE_EVENT]: (event) => {
          const { key, segments, value } = (event as CustomEvent<Change>)
            .detail;
          const path = paths.get(key);
          if (path === undefined) return;
          try {
            // joined as segments, so the write stays under the bound location whatever its text
            context
              .at(
                formatPointer([
                  ...resolvePointer(path, context.scope.base),
                  ...segments,
                ]),
              )
              .write(value);
          } catch {
            // a location the data model refuses: the next draw tells the app what it holds
          }
        },
        [ACTION_EVENT]: (event) => {
          const { name, context: value } = (event as CustomEvent<Raised>)
            .detail;
          context.send(name, value);
        },
      },
    };
  };
}

interface Change {
  readonly key: string;
  readonly segments: readonly string[];
  readonly value: unknown;
}
interface Raised {
  readonly name: string;
  readonly context: Record<string, unknown>;
}

/**
 * A JSON copy of `value` within the size and nesting limits, with no key that could reach a
 * prototype; `null` otherwise.
 */
function copyOf(value: unknown): { value: unknown } | null {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return null; // a cycle, a BigInt
  }
  if (json === undefined || json.length > MCP_APP_LIMITS.valueChars)
    return null;
  const copy: unknown = JSON.parse(json);
  // walked with a stack: a deeply nested value is refused, not a stack overflow
  const stack: Array<[unknown, number]> = [[copy, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (!node || typeof node !== 'object') continue;
    if (depth >= A2UI_LIMITS.depth) return null;
    for (const key of Object.keys(node)) {
      if (FORBIDDEN.has(key)) return null;
      stack.push([(node as Record<string, unknown>)[key], depth + 1]);
    }
  }
  return { value: copy };
}

/** A change's subpath, as segments; `null` when it is not a pointer this host writes. */
function segmentsOf(subpath: unknown): string[] | null {
  if (subpath === undefined || subpath === '' || subpath === '/') return [];
  if (typeof subpath !== 'string' || subpath.length > 1_024) return null;
  // a key-based path (`aisle`, `seat/aisle`) is the pointer it names
  const segments = (subpath.startsWith('/') ? subpath.slice(1) : subpath)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (segments.length > MCP_APP_LIMITS.subpathSegments) return null;
  return segments.some((segment) => FORBIDDEN.has(segment)) ? null : segments;
}

/** `value` with `next` at `segments`, made as needed: what the data model will hold after the write. */
function withAt(
  value: unknown,
  segments: readonly string[],
  next: unknown,
): unknown {
  if (segments.length === 0) return next;
  const [head, ...rest] = segments as [string, ...string[]];
  const base: Record<string, unknown> | unknown[] = Array.isArray(value)
    ? [...value]
    : isRecord(value)
      ? { ...value }
      : {};
  (base as Record<string, unknown>)[head] = withAt(
    (base as Record<string, unknown>)[head],
    rest,
    next,
  );
  return base;
}

/** A bound `toolResult` as a `CallToolResult`, as the reference renderer sends it. */
function toCallToolResult(value: unknown): unknown {
  if (isRecord(value) && Array.isArray(value['content'])) return value;
  const text =
    typeof value === 'string'
      ? value
      : (JSON.stringify(value ?? null) ?? 'null');
  return {
    content: [{ type: 'text', text }],
    ...(isRecord(value) ? { structuredContent: value } : {}),
  };
}

/**
 * The tool input: the `toolInput` location's value; else every bound key but the result and the
 * model context, once any has a value; else, with only a result bound, `{}`. `null` while there is
 * none yet: it must not go before the data it is made of. Sent again whenever it changes, as the
 * reference renderer does.
 */
function toolInputOf(
  data: Record<string, unknown>,
): Record<string, unknown> | null {
  if ('toolInput' in data) {
    const value = data['toolInput'];
    if (value == null) return null;
    return isRecord(value) ? { ...value } : { value };
  }
  const keys = Object.keys(data).filter((key) => !RESERVED.has(key));
  if (keys.length)
    return keys.some((key) => data[key] != null)
      ? Object.fromEntries(keys.map((key) => [key, data[key]]))
      : null;
  return 'toolResult' in data ? {} : null;
}

/** The agent's `csp`, with only the origins the host allows. */
function narrowed(
  csp: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const list of CSP_LISTS) {
    const entries = csp[list];
    if (Array.isArray(entries))
      out[list] = entries.filter(
        (entry) => typeof entry === 'string' && allowed.includes(entry),
      );
  }
  return out;
}

/**
 * Defines the bridge element (once): `tag`, for surfaces defined under `surfaceTag`. The surface
 * calls this; a host does not.
 */
export function defineMcpAppBridge(
  tag: string,
  surfaceTag: string,
  options: McpAppOptions,
): void {
  if (customElements.get(tag)) return;

  class Bridge extends HTMLElement {
    #html = '';
    #config: McpAppConfig | null = null;
    #scheduled = false;
    #app: McpAppHost | null = null;
    /** What the app was started with, but its HTML: a change to any of it starts it again. */
    #shape = '';
    #startedHtml = '';
    /** The app closed, failed or could not be made: it is not started again until it changes. */
    #ended = false;
    /** The app said it is initialized: what it is sent now reaches it, and nothing waits. */
    #ready = false;
    /** Each key's value as the app last saw it, sent or its own, as JSON: what is not news to it. */
    readonly #seen = new Map<string, string>();
    /** Each key's value as it stands, the app's writes included before the next draw shows them. */
    readonly #values = new Map<string, unknown>();
    /** The tool input as last sent, as JSON: sent again when what it is made of changes. */
    #input = '';
    readonly #actions = new Bucket(
      MCP_APP_LIMITS.actions.burst,
      MCP_APP_LIMITS.actions.perSecond,
    );
    readonly #changes = new Bucket(
      MCP_APP_LIMITS.changes.burst,
      MCP_APP_LIMITS.changes.perSecond,
    );

    set mcpAppHtml(html: string) {
      this.#html = html;
      this.#schedule();
    }

    set mcpApp(config: McpAppConfig) {
      this.#config = config;
      this.#schedule();
    }

    connectedCallback(): void {
      if (!this.style.display) this.style.display = 'block';
      this.#schedule();
    }

    disconnectedCallback(): void {
      // The frame's document goes with it: a bridge moved or reconnected starts the app again.
      this.#stop();
      this.#shape = '';
      this.#ended = false;
    }

    /** Once both properties of a draw are set, not after each. */
    #schedule(): void {
      if (this.#scheduled) return;
      this.#scheduled = true;
      queueMicrotask(() => {
        this.#scheduled = false;
        if (this.isConnected && this.#config) this.#apply(this.#config);
      });
    }

    #apply(config: McpAppConfig): void {
      const shape = JSON.stringify([
        config.allowedTools,
        config.csp ?? null,
        config.permissions ?? null,
      ]);
      const changed = shape !== this.#shape || this.#html !== this.#startedHtml;
      if (changed || (!this.#app && !this.#ended)) {
        this.#shape = shape;
        this.#startedHtml = this.#html;
        this.#start(config);
      } else this.#sync(config.data);
    }

    #stop(): void {
      this.#app?.remove();
      this.#app = null;
      this.#ready = false;
    }

    #start(config: McpAppConfig): void {
      this.#stop();
      this.#ended = false;
      this.#seen.clear();
      this.#values.clear();
      this.#input = '';
      const tag = options.element ?? 'mcp-app';
      const app = document.createElement(tag) as McpAppHost;
      if (typeof app.notify !== 'function') {
        this.#ended = true; // reported once, not on every draw
        this.#error(
          new Error(
            `<${tag}> is not defined: define it with defineMcpAppElement() from @braidlabs/core/mcp-app`,
          ),
        );
        return;
      }
      const csp = config.csp
        ? narrowed(config.csp, options.allowedDomains ?? [])
        : undefined;
      app.proxy = options.proxy;
      app.resource = {
        html: this.#html,
        meta: {
          ...(csp ? { csp } : {}),
          ...(config.permissions ? { permissions: config.permissions } : {}),
        },
      };
      app.tools = config.allowedTools.map((name) => ({ name }));
      app.allowedTools = config.allowedTools;
      app.grantedPermissions = options.grantedPermissions ?? [];
      app.handler = {
        callTool: (params: {
          name: string;
          arguments?: Record<string, unknown>;
        }) => this.#callTool(params),
        message: (params: { role: string; content: unknown }) => {
          if (
            !this.#raise(MESSAGE_ACTION, {
              role: params.role,
              content: params.content,
            })
          )
            throw new Error('too many messages');
        },
        updateModelContext: (params: {
          content?: unknown;
          structuredContent?: Record<string, unknown>;
        }) => this.#modelContext(params),
        extension: {
          notification: (method: string, params: unknown) => {
            if (method === DATA_MODEL_CHANGE) this.#change(params);
          },
        },
      };
      app.addEventListener('mcp-app:initialized', () => {
        if (this.#app !== app) return;
        this.#ready = true;
        this.#sync(this.#config?.data ?? {});
      });
      // the app element's events stop at the shadow root: the host hears them from the bridge
      app.addEventListener('mcp-app:error', (event) => {
        if (this.#app === app) this.#error((event as CustomEvent).detail);
      });
      app.addEventListener('mcp-app:closed', () => {
        if (this.#app !== app) return;
        this.#app = null;
        this.#ready = false;
        this.#ended = true;
      });
      this.#app = app;
      this.#sync(config.data);
      // in a shadow root: the surface draws the bridge's light DOM, and would remove the app from it
      (this.shadowRoot ?? this.attachShadow({ mode: 'open' })).replaceChildren(
        app,
      );
    }

    #error(detail: unknown): void {
      this.dispatchEvent(
        new CustomEvent('mcp-app:error', { bubbles: true, detail }),
      );
    }

    /**
     * Notes the bound values, and tells an initialized app what changed since it last saw it. Until
     * it is initialized nothing is sent: what it is sent then is what stands at that moment.
     */
    #sync(data: Record<string, unknown>): void {
      for (const [key, value] of Object.entries(data))
        this.#values.set(key, value);
      const app = this.#app;
      if (!app || !this.#ready) return;
      for (const [key, value] of Object.entries(data)) {
        // nothing there yet — an unwritten path reads as null — until there has been
        if (value == null && !this.#seen.has(key)) continue;
        const json = JSON.stringify(value) ?? 'undefined';
        if (this.#seen.get(key) === json) continue;
        this.#seen.set(key, json);
        app.notify(DATA_MODEL_UPDATE, { key, value });
        if (key === 'toolResult') app.toolResult = toCallToolResult(value);
      }
      const input = toolInputOf(data);
      const json = input && JSON.stringify(input);
      if (input && json !== this.#input) {
        this.#input = json!;
        app.toolInput = input;
      }
    }

    #change(params: unknown): void {
      if (!isRecord(params) || typeof params['key'] !== 'string') return;
      const key = params['key'];
      if (!this.#values.has(key)) return; // not bound
      const segments = segmentsOf(params['subpath']);
      if (!segments || !this.#changes.take()) return;
      const copy = copyOf(params['value']);
      if (!copy) return;
      const next = withAt(this.#values.get(key), segments, copy.value);
      this.#values.set(key, next);
      // the app knows: the draw this write causes does not send it back, as a value or as input
      this.#seen.set(key, JSON.stringify(next) ?? 'undefined');
      const input = toolInputOf(Object.fromEntries(this.#values));
      if (input && this.#input) this.#input = JSON.stringify(input);
      this.dispatchEvent(
        new CustomEvent<Change>(CHANGE_EVENT, {
          detail: { key, segments, value: copy.value },
        }),
      );
    }

    #modelContext(params: {
      content?: unknown;
      structuredContent?: Record<string, unknown>;
    }): void {
      const { content, structuredContent } = params;
      if (content !== undefined || structuredContent !== undefined)
        this.#change({
          key: 'modelContext',
          value:
            content !== undefined && structuredContent !== undefined
              ? { content, structuredContent }
              : (structuredContent ?? content),
        });
      // as the reference renderer does: a structured key that names a bound key is written there
      for (const [key, value] of Object.entries(structuredContent ?? {}))
        if (!RESERVED.has(key)) this.#change({ key, value });
    }

    async #callTool(params: {
      name: string;
      arguments?: Record<string, unknown>;
    }): Promise<unknown> {
      const args = copyOf(params.arguments ?? {});
      if (!args)
        return {
          content: [{ type: 'text', text: 'the arguments were refused' }],
          isError: true,
        };
      const surface = this.closest(surfaceTag) as
        | (HTMLElement & {
            callTool?: ((call: McpToolCallParams) => Promise<unknown>) | null;
            requestMeta?: () => Record<string, unknown>;
          })
        | null;
      const callTool = surface?.callTool;
      if (callTool) {
        // Straight to the app's own server, as the reference renderer does: no `a2ui:message`, and
        // with the same `_meta` as the host's own calls there. Core bounds how many run at once.
        try {
          return await callTool({
            name: params.name,
            arguments: args.value as Record<string, unknown>,
            ...(surface.requestMeta ? { _meta: surface.requestMeta() } : {}),
          });
        } catch {
          // what failed, and where, is the host's: the app hears that it did
          return {
            content: [
              {
                type: 'text',
                text: `the tool "${params.name}" could not be called`,
              },
            ],
            isError: true,
          };
        }
      }
      if (!this.#raise(params.name, args.value as Record<string, unknown>))
        return {
          content: [{ type: 'text', text: 'too many calls' }],
          isError: true,
        };
      return { content: [] };
    }

    /** Sends an action from the app, if its rate allows; whether it did. */
    #raise(name: string, context: Record<string, unknown>): boolean {
      if (!this.#actions.take()) return false;
      this.dispatchEvent(
        new CustomEvent<Raised>(ACTION_EVENT, { detail: { name, context } }),
      );
      return true;
    }
  }

  customElements.define(tag, Bridge);
}
