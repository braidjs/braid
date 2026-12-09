import type { McpToolCallParams } from '../a2ui/mcp.js';
import { isRecord } from '../lib/internal.js';
import type { ComponentRenderer, RenderContext } from './render.js';
import type { ViewElement } from './view.js';

/**
 * `McpApp`, from A2UI's MCP catalog: an MCP App drawn inside a surface.
 *
 * The surface draws the component as a small bridge element, and the bridge hosts the app in the
 * host's own MCP App element — `<mcp-app>` from `@braidlabs/core/mcp-app` — so the app runs in a
 * sandboxed frame on another origin, under the policy its `csp` declares, with the browser
 * features its `permissions` ask for and the host grants, and no others. This package does not
 * depend on core: the host defines the element, and names its tag if it is not `mcp-app`.
 *
 * What the app may do, and where it goes:
 *
 * | from the app                       | here                                                          |
 * | ---------------------------------- | ------------------------------------------------------------- |
 * | `tools/call`, a tool in `allowedTools` | the surface's `callTool` when it has one, the result returned to the app; otherwise an action named after the tool, with its arguments as context |
 * | `tools/call`, any other tool       | refused                                                       |
 * | `ui/message`                       | an `a2ui.mcpAppMessage` action                                |
 * | `ui/open-link`                     | http(s) only, in a new tab without an opener                  |
 * | `ui/notifications/data-model-change` | written to the `data.paths` location of its key, `subpath` included |
 * | `ui/update-model-context`          | written to the `modelContext` location                        |
 * | `ui/requests/function-call`        | refused: this renderer runs none of the MCP catalog's functions |
 *
 * Each bound location's value goes to the app as `ui/notifications/data-model-update` when the
 * app starts and whenever it changes — not when the change was the app's own. `toolInput` and
 * `toolResult` also go as the protocol's own tool input and result, so a view written against
 * `@modelcontextprotocol/ext-apps` works unchanged.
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
});

const DATA_MODEL_UPDATE = 'ui/notifications/data-model-update';
const DATA_MODEL_CHANGE = 'ui/notifications/data-model-change';
const MESSAGE_ACTION = 'a2ui.mcpAppMessage';
const URL_ENCODED = 'url_encoded:';
const RESERVED = new Set(['toolInput', 'toolResult', 'modelContext']);
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const KEY = /^[A-Za-z_$][\w$.-]{0,63}$/;
const CHANGE_EVENT = 'a2ui-mcp-app:change';
const ACTION_EVENT = 'a2ui-mcp-app:action';

/** What the bridge is handed on each draw: plain data, because a view's props are copied. */
interface McpAppConfig {
  readonly html: string;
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

function decodeHtml(text: string): string {
  if (!text.startsWith(URL_ENCODED)) return text;
  try {
    return decodeURIComponent(text.slice(URL_ENCODED.length));
  } catch {
    return '';
  }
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

/** A location under a bound path: `path` and a change's `subpath` joined. */
function under(path: string, subpath: string): string {
  if (path === '' || path === '.') return subpath.slice(1);
  return `${path.replace(/\/+$/, '')}${subpath}`;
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
                name.length <= 128,
            ),
          ),
        ].slice(0, MCP_APP_LIMITS.tools)
      : [];
    const csp = context.value('csp');
    const permissions = context.value('permissions');
    const paths = pathsOf(context.raw('data'));
    const data: Record<string, unknown> = {};
    for (const [key, path] of paths) data[key] = context.at(path).value;
    const config: McpAppConfig = {
      // a literal is read as sent: it is a document for the sandbox, not text for this page's budget
      html: decodeHtml(
        typeof context.raw('htmlContent') === 'string'
          ? (context.raw('htmlContent') as string)
          : context.text('htmlContent'),
      ),
      allowedTools,
      ...(isRecord(csp) ? { csp } : {}),
      ...(isRecord(permissions) ? { permissions } : {}),
      data,
    };
    return {
      tag: bridge,
      attrs: { role: 'region', 'aria-label': title || 'MCP App' },
      props: { mcpApp: config },
      on: {
        [CHANGE_EVENT]: (event) => {
          const { key, subpath, value } = (event as CustomEvent<Change>).detail;
          const path = paths.get(key);
          if (path !== undefined)
            context.at(subpath ? under(path, subpath) : path).write(value);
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
  readonly subpath?: string;
  readonly value: unknown;
}
interface Raised {
  readonly name: string;
  readonly context: Record<string, unknown>;
}

/** A JSON copy of `value` within the size limit, with no key that could reach a prototype. */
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
  const clean = (node: unknown): boolean =>
    !node || typeof node !== 'object'
      ? true
      : Object.keys(node).every(
          (key) =>
            !FORBIDDEN.has(key) &&
            clean((node as Record<string, unknown>)[key]),
        );
  return clean(copy) ? { value: copy } : null;
}

/** A change's subpath, as segments; `null` when it is not a pointer this host writes. */
function segmentsOf(subpath: unknown): string[] | null {
  if (subpath === undefined || subpath === '' || subpath === '/') return [];
  if (
    typeof subpath !== 'string' ||
    !subpath.startsWith('/') ||
    subpath.length > 1_024
  )
    return null;
  const segments = subpath
    .slice(1)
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
 * The tool input an app starts with: the `toolInput` location's value; else every bound key but
 * the result and the model context; else, with only a result bound, nothing — `{}`. `null` while
 * there is none yet.
 */
function toolInputOf(
  data: Record<string, unknown>,
): Record<string, unknown> | null {
  if ('toolInput' in data) {
    const value = data['toolInput'];
    if (value === undefined) return null;
    return isRecord(value) ? { ...value } : { value };
  }
  const keys = Object.keys(data).filter(
    (key) => key !== 'toolResult' && key !== 'modelContext',
  );
  if (keys.length)
    return Object.fromEntries(keys.map((key) => [key, data[key]]));
  return 'toolResult' in data ? {} : null;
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
    #config: McpAppConfig | null = null;
    #app: McpAppHost | null = null;
    /** What the app was started with: a change to any of it starts it again. */
    #shape = '';
    /** Each key's value as the app last saw it, sent or its own, as JSON: what is not news to it. */
    readonly #seen = new Map<string, string>();
    /** Each key's value as it stands, the app's writes included before the next draw shows them. */
    readonly #values = new Map<string, unknown>();
    #inputSent = false;

    set mcpApp(config: McpAppConfig) {
      this.#config = config;
      if (this.isConnected) this.#apply();
    }

    connectedCallback(): void {
      if (!this.style.display) this.style.display = 'block';
      if (this.#config) this.#apply();
    }

    disconnectedCallback(): void {
      // the frame's document is gone with it: a reconnected bridge starts the app again
      this.#app?.remove();
      this.#app = null;
      this.#shape = '';
    }

    #apply(): void {
      const config = this.#config!;
      const shape = JSON.stringify([
        config.html,
        config.allowedTools,
        config.csp ?? null,
        config.permissions ?? null,
      ]);
      if (shape !== this.#shape || !this.#app) {
        this.#shape = shape;
        this.#start(config);
      } else this.#sync(config.data);
    }

    #start(config: McpAppConfig): void {
      this.#app?.remove();
      this.#app = null;
      this.#seen.clear();
      this.#values.clear();
      this.#inputSent = false;
      const tag = options.element ?? 'mcp-app';
      const app = document.createElement(tag) as McpAppHost;
      if (typeof app.notify !== 'function') {
        this.dispatchEvent(
          new CustomEvent('mcp-app:error', {
            bubbles: true,
            detail: new Error(
              `<${tag}> is not defined: define it with defineMcpAppElement() from @braidlabs/core/mcp-app`,
            ),
          }),
        );
        return;
      }
      app.proxy = options.proxy;
      app.resource = {
        html: config.html,
        meta: {
          ...(config.csp ? { csp: config.csp } : {}),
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
        message: (params: { role: string; content: unknown }) =>
          this.#raise(MESSAGE_ACTION, {
            role: params.role,
            content: params.content,
          }),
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
      this.#app = app;
      this.#sync(config.data);
      // in a shadow root: the surface draws the bridge's light DOM, and would remove the app from it
      (this.shadowRoot ?? this.attachShadow({ mode: 'open' })).replaceChildren(
        app,
      );
    }

    /** Tells the app what changed since it last saw it. Queued by the app element until it is ready. */
    #sync(data: Record<string, unknown>): void {
      const app = this.#app;
      if (!app) return;
      for (const [key, value] of Object.entries(data)) {
        this.#values.set(key, value);
        const json = JSON.stringify(value) ?? 'undefined';
        if (this.#seen.get(key) === json) continue;
        this.#seen.set(key, json);
        app.notify(DATA_MODEL_UPDATE, { key, value });
        if (key === 'toolResult' && value !== undefined)
          app.toolResult = toCallToolResult(value);
      }
      if (!this.#inputSent) {
        const input = toolInputOf(data);
        if (input) {
          this.#inputSent = true;
          app.toolInput = input;
        }
      }
    }

    #change(params: unknown): void {
      if (!isRecord(params) || typeof params['key'] !== 'string') return;
      const key = params['key'];
      if (!this.#values.has(key)) return; // not bound
      const segments = segmentsOf(params['subpath']);
      const copy = copyOf(params['value']);
      if (!segments || !copy) return;
      const next = withAt(this.#values.get(key), segments, copy.value);
      this.#values.set(key, next);
      // the app knows: the draw this write causes does not send it back
      this.#seen.set(key, JSON.stringify(next) ?? 'undefined');
      const subpath = segments.length
        ? (params['subpath'] as string)
        : undefined;
      this.dispatchEvent(
        new CustomEvent<Change>(CHANGE_EVENT, {
          detail: { key, ...(subpath ? { subpath } : {}), value: copy.value },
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
      this.#raise(params.name, args.value as Record<string, unknown>);
      return { content: [] };
    }

    #raise(name: string, context: Record<string, unknown>): void {
      this.dispatchEvent(
        new CustomEvent<Raised>(ACTION_EVENT, { detail: { name, context } }),
      );
    }
  }

  customElements.define(tag, Bridge);
}
