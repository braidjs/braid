/**
 * The host side of one MCP App view, over the port its sandbox proxy relays (MCP Apps 2026-01-26).
 *
 * A small JSON-RPC peer, written here rather than taken from `@modelcontextprotocol/ext-apps`, so
 * that core keeps no dependencies. It speaks the subset a host embedding a view inline needs, and
 * answers everything else with "method not found":
 *
 * | from the view                 | here                                                               |
 * | ----------------------------- | ------------------------------------------------------------------ |
 * | `ui/initialize`               | host info, capabilities and a minimal host context                 |
 * | `ui/notifications/initialized`| releases what the host queued for the view, in order               |
 * | `tools/call`                  | the host's handler, for a tool the server listed as visible to apps |
 * | `resources/read`              | the host's handler, for a URI the host allowed                     |
 * | `ui/open-link`                | http(s) only; the host's handler, or a new tab without an opener   |
 * | `ui/message`                  | the host's handler, or refused                                     |
 * | `ui/update-model-context`     | the host's handler, or refused                                     |
 * | `ui/notifications/size-changed` | the frame's height                                               |
 * | `ui/request-display-mode`     | `inline`, the only mode this host draws                            |
 *
 * Nothing reaches the view before it says it is initialized, and the tool's input always reaches it
 * before the tool's result.
 *
 * A notification outside that table — an extension's, such as A2UI's
 * `ui/notifications/data-model-change` — goes to the handler's `extension.notification` when it has
 * one, and is dropped when it does not. A host sends an extension's notifications with `notify()`.
 */

/** The protocol version this host speaks. */
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

/** An MCP tool as a server lists it, as far as this host reads one. */
export interface McpAppTool {
  name: string;
  _meta?: { ui?: { visibility?: readonly ('model' | 'app')[]; [key: string]: unknown }; [key: string]: unknown };
  [key: string]: unknown;
}

/** What the host does for a view. Every member is the host's own code, never the view's. */
export interface McpAppHandler {
  /** Calls a tool on the view's MCP server and returns the `CallToolResult`. */
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>;
  /** Reads a resource from the view's MCP server and returns the `ReadResourceResult`. */
  readResource?(params: { uri: string }): Promise<unknown>;
  /** Opens an http(s) link. Without it the link opens in a new tab, with no opener and no referrer. */
  openLink?(url: string): void | Promise<void>;
  /** Takes a message the view wants to add to the conversation. Without it `ui/message` is refused. */
  message?(params: { role: 'user'; content: readonly unknown[] }): void | Promise<void>;
  /** Takes the view's log messages (`notifications/message`). */
  log?(params: unknown): void;
  /**
   * Takes context the view wants the model to have on later turns (`ui/update-model-context`).
   * Without it the request is refused.
   */
  updateModelContext?(params: { content?: readonly unknown[]; structuredContent?: Record<string, unknown> }): void | Promise<void>;
  /**
   * Notifications under `ui/` this host does not read itself: an extension's, such as A2UI's
   * `ui/notifications/data-model-change`. Without it they are dropped. A request this host does not
   * implement is refused as "method not found" either way.
   */
  extension?: {
    notification?(method: string, params: unknown): void;
  };
}

export interface McpAppHostContext {
  theme?: 'light' | 'dark';
  locale?: string;
  timeZone?: string;
  containerDimensions?: { width: number; maxHeight?: number } | { width: number; height: number };
  displayMode?: 'inline';
  availableDisplayModes?: ['inline'];
  toolInfo?: { tool: McpAppTool };
}

export interface McpAppSessionInit {
  port: MessagePort;
  handler: McpAppHandler;
  /** The resource to frame, sent when the proxy says it is ready. */
  resource: { html: string; policy: string; allow: string };
  /** The tools the view's server listed. A tool the view calls must be here and visible to apps. */
  tools: readonly McpAppTool[];
  /** Narrows `tools` further, by name. */
  allowedTools?: readonly string[];
  /** The resource URIs the view may read. None unless listed. */
  allowedResources?: readonly string[];
  hostContext: () => McpAppHostContext;
  hostInfo?: { name: string; version: string };
  onInitialized?(): void;
  onSize?(size: { width?: number; height?: number }): void;
  /** The inner frame left the resource for another document, and the proxy removed it. */
  onNavigated?(): void;
  /** The view asked the host to tear it down. */
  onRequestTeardown?(): void;
}

type JsonRpcId = string | number;
interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const INVALID_REQUEST = -32600;
const TOO_MANY_REQUESTS = -32000;

/** Requests from one view the host works on at once. More are refused, not queued. */
export const MCP_APP_MAX_IN_FLIGHT = 16;

/**
 * Extension notifications held for a view that has not said it is initialized. Past this `notify()`
 * throws: a view that never initializes cannot make the host keep everything it would have sent.
 */
export const MCP_APP_MAX_QUEUED = 256;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Notifications a host sends through this session's own methods, never through `notify()`. */
const RESERVED_NOTIFICATIONS = new Set([
  'ui/notifications/tool-input',
  'ui/notifications/tool-input-partial',
  'ui/notifications/tool-result',
  'ui/notifications/tool-cancelled',
  'ui/notifications/host-context-changed',
  'ui/notifications/sandbox-resource-ready',
  'ui/resource-teardown',
  // the view's own, to the host
  'ui/notifications/initialized',
  'ui/notifications/size-changed',
  'ui/notifications/request-teardown',
  'ui/notifications/sandbox-proxy-ready',
  'ui/notifications/sandbox-navigated',
]);

/** Whether a host may send `method` with `notify()`: an extension's, under `ui/`. */
export const isExtensionNotification = (method: string): boolean =>
  method.startsWith('ui/') && !RESERVED_NOTIFICATIONS.has(method);

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isId = (value: unknown): value is JsonRpcId =>
  (typeof value === 'string' && value.length <= 256) || (typeof value === 'number' && Number.isFinite(value));

/** Whether a tool's `_meta.ui.visibility` lets an app call it. Absent means model and app. */
export function visibleToApp(tool: McpAppTool): boolean {
  const visibility = tool._meta?.ui?.visibility;
  return visibility === undefined || (Array.isArray(visibility) && visibility.includes('app'));
}

export class McpAppSession {
  #init: McpAppSessionInit;
  #answeredInitialize = false;
  #initialized = false;
  #closed = false;
  #inFlight = 0;
  #queue: JsonRpcMessage[] = [];
  #queuedExtension = 0;
  #toolInputSent = false;
  #pendingResult: unknown;
  #hasPendingResult = false;
  #nextId = 1;
  #pending = new Map<JsonRpcId, (message: JsonRpcMessage) => void>();

  constructor(init: McpAppSessionInit) {
    this.#init = init;
    init.port.onmessage = (event) => void this.#receive(event.data);
  }

  get initialized(): boolean {
    return this.#initialized;
  }

  /**
   * The complete arguments the tool was called with, always before any result. A host whose
   * arguments change — an A2UI surface's bound input — sends them again.
   */
  toolInput(args: Record<string, unknown> | undefined): void {
    if (this.#toolInputSent) {
      this.#notify('ui/notifications/tool-input', { arguments: args ?? {} });
      return;
    }
    this.#toolInputSent = true;
    this.#notify('ui/notifications/tool-input', { arguments: args ?? {} });
    if (this.#hasPendingResult) {
      this.#hasPendingResult = false;
      this.#notify('ui/notifications/tool-result', this.#pendingResult);
    }
  }

  /** The tool's `CallToolResult`. Held until the input has been sent. */
  toolResult(result: unknown): void {
    if (!this.#toolInputSent) {
      this.#pendingResult = result;
      this.#hasPendingResult = true;
      return;
    }
    this.#notify('ui/notifications/tool-result', result);
  }

  toolCancelled(reason?: string): void {
    this.#notify('ui/notifications/tool-cancelled', reason === undefined ? {} : { reason });
  }

  /**
   * Sends the view an extension's notification — A2UI's `ui/notifications/data-model-update`, say —
   * once it is initialized, in order with everything else. The protocol's own notifications have
   * methods of their own here, and are refused.
   */
  notify(method: string, params: unknown): void {
    if (!isExtensionNotification(method))
      throw new Error(`"${method}" is not an extension notification`);
    if (!this.#initialized && !this.#closed) {
      if (this.#queuedExtension >= MCP_APP_MAX_QUEUED)
        throw new Error(`more than ${MCP_APP_MAX_QUEUED} notifications are waiting for the view to initialize`);
      this.#queuedExtension += 1;
    }
    this.#notify(method, params);
  }

  /** Tells the view what changed in its host context. */
  hostContextChanged(changed: McpAppHostContext): void {
    if (Object.keys(changed).length) this.#notify('ui/notifications/host-context-changed', changed);
  }

  /**
   * Asks the view to tear down, and waits for its answer up to `timeoutMs`. A view that never
   * initialized has nothing to save and is not asked.
   */
  async teardown(timeoutMs: number): Promise<void> {
    if (this.#closed || !this.#initialized) return;
    const id = `braid-teardown-${this.#nextId++}`;
    const answered = new Promise<void>((resolve) => this.#pending.set(id, () => resolve()));
    this.#post({ jsonrpc: '2.0', id, method: 'ui/resource-teardown', params: {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([answered, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
    this.#pending.delete(id);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue = [];
    this.#pending.clear();
    this.#init.port.onmessage = null;
    this.#init.port.close();
  }

  #post(message: JsonRpcMessage): void {
    if (!this.#closed) this.#init.port.postMessage(message);
  }

  #notify(method: string, params: unknown): void {
    const message: JsonRpcMessage = { jsonrpc: '2.0', method, params };
    if (this.#initialized) this.#post(message);
    else this.#queue.push(message);
  }

  async #receive(data: unknown): Promise<void> {
    if (this.#closed || !isObject(data) || data['jsonrpc'] !== '2.0') return;
    const message = data as unknown as JsonRpcMessage;
    const { method, id } = message;

    if (typeof method !== 'string') {
      // a response to one of ours
      if (isId(id)) this.#pending.get(id)?.(message);
      return;
    }

    if (id === undefined) {
      this.#notification(method, message.params);
      return;
    }
    if (!isId(id)) return;

    // A view cannot make the host hold an unbounded number of calls to its server or handlers.
    if (this.#inFlight >= MCP_APP_MAX_IN_FLIGHT) {
      this.#post({ jsonrpc: '2.0', id, error: { code: TOO_MANY_REQUESTS, message: 'too many requests in flight' } });
      return;
    }
    this.#inFlight += 1;
    try {
      const result = await this.#request(method, message.params);
      this.#post({ jsonrpc: '2.0', id, result });
    } catch (error) {
      // The host's own failures stay the host's: their messages can name internal URLs and systems,
      // and the view is untrusted. Only this session's refusals are worded for the view.
      const refusal = error instanceof RpcError;
      const reply = refusal
        ? { code: error.code, message: error.message }
        : { code: INTERNAL_ERROR, message: `the host could not complete "${method}"` };
      this.#post({ jsonrpc: '2.0', id, error: reply });
    } finally {
      this.#inFlight -= 1;
    }
  }

  #notification(method: string, params: unknown): void {
    switch (method) {
      case 'ui/notifications/sandbox-proxy-ready':
        this.#post({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: this.#init.resource });
        return;
      case 'ui/notifications/sandbox-navigated':
        this.#init.onNavigated?.();
        return;
      case 'ui/notifications/initialized': {
        if (this.#initialized || !this.#answeredInitialize) return;
        this.#initialized = true;
        const queued = this.#queue;
        this.#queue = [];
        for (const message of queued) this.#post(message);
        this.#init.onInitialized?.();
        return;
      }
      case 'ui/notifications/size-changed': {
        if (!isObject(params)) return;
        const size: { width?: number; height?: number } = {};
        for (const key of ['width', 'height'] as const) {
          const value = params[key];
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) size[key] = value;
        }
        this.#init.onSize?.(size);
        return;
      }
      case 'ui/notifications/request-teardown':
        this.#init.onRequestTeardown?.();
        return;
      case 'notifications/message':
        this.#init.handler.log?.(params);
        return;
      default:
        if (isExtensionNotification(method)) this.#init.handler.extension?.notification?.(method, params);
    }
  }

  async #request(method: string, params: unknown): Promise<unknown> {
    if (method === 'ping') return {};
    if (method === 'ui/initialize') return this.#initialize(params);
    if (!this.#answeredInitialize) throw new RpcError(INVALID_REQUEST, `"${method}" before ui/initialize`);

    switch (method) {
      case 'tools/call':
        return this.#callTool(params);
      case 'resources/read':
        return this.#readResource(params);
      case 'ui/open-link':
        return this.#openLink(params);
      case 'ui/message':
        return this.#message(params);
      case 'ui/request-display-mode':
        return { mode: 'inline' };
      case 'ui/update-model-context':
        return this.#updateModelContext(params);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `this host does not support "${method}"`);
    }
  }

  #initialize(params: unknown): unknown {
    if (!isObject(params) || typeof params['protocolVersion'] !== 'string') {
      throw new RpcError(INVALID_PARAMS, 'ui/initialize needs a protocolVersion');
    }
    this.#answeredInitialize = true;
    const { handler } = this.#init;
    return {
      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
      hostInfo: this.#init.hostInfo ?? { name: 'braid', version: '0' },
      hostCapabilities: {
        openLinks: {},
        serverTools: {},
        ...(handler.readResource && this.#init.allowedResources?.length ? { serverResources: {} } : {}),
        ...(handler.log ? { logging: {} } : {}),
        ...(handler.message ? { message: { text: {} } } : {}),
        ...(handler.updateModelContext ? { updateModelContext: { text: {} } } : {}),
      },
      hostContext: this.#init.hostContext(),
    };
  }

  async #callTool(params: unknown): Promise<unknown> {
    if (!isObject(params) || typeof params['name'] !== 'string') {
      throw new RpcError(INVALID_PARAMS, 'tools/call needs a tool name');
    }
    const name = params['name'];
    const args = params['arguments'];
    if (args !== undefined && !isObject(args)) throw new RpcError(INVALID_PARAMS, 'tools/call arguments must be an object');
    const tool = this.#init.tools.find((candidate) => candidate.name === name);
    const allowed =
      tool !== undefined && visibleToApp(tool) && (this.#init.allowedTools === undefined || this.#init.allowedTools.includes(name));
    if (!allowed) throw new RpcError(INVALID_PARAMS, `the tool "${name}" is not available to this app`);
    return this.#init.handler.callTool(args === undefined ? { name } : { name, arguments: args });
  }

  async #readResource(params: unknown): Promise<unknown> {
    if (!isObject(params) || typeof params['uri'] !== 'string') {
      throw new RpcError(INVALID_PARAMS, 'resources/read needs a uri');
    }
    const uri = params['uri'];
    const { handler, allowedResources } = this.#init;
    if (!handler.readResource || !allowedResources?.includes(uri)) {
      throw new RpcError(INVALID_PARAMS, `the resource "${uri}" is not available to this app`);
    }
    return handler.readResource({ uri });
  }

  async #openLink(params: unknown): Promise<unknown> {
    const raw = isObject(params) ? params['url'] : undefined;
    let url: URL;
    try {
      url = new URL(String(raw));
    } catch {
      return { isError: true };
    }
    if (typeof raw !== 'string' || (url.protocol !== 'https:' && url.protocol !== 'http:')) return { isError: true };
    const { openLink } = this.#init.handler;
    if (openLink) await openLink(url.href);
    else window.open(url.href, '_blank', 'noopener,noreferrer');
    return {};
  }

  async #updateModelContext(params: unknown): Promise<unknown> {
    const { updateModelContext } = this.#init.handler;
    if (!updateModelContext) throw new RpcError(METHOD_NOT_FOUND, 'this host does not take model context');
    if (!isObject(params)) throw new RpcError(INVALID_PARAMS, 'ui/update-model-context needs params');
    const { content, structuredContent } = params;
    if (content !== undefined && !Array.isArray(content))
      throw new RpcError(INVALID_PARAMS, 'ui/update-model-context content must be an array');
    if (structuredContent !== undefined && !isObject(structuredContent))
      throw new RpcError(INVALID_PARAMS, 'ui/update-model-context structuredContent must be an object');
    await updateModelContext({
      ...(content !== undefined ? { content } : {}),
      ...(structuredContent !== undefined ? { structuredContent } : {}),
    });
    return {};
  }

  async #message(params: unknown): Promise<unknown> {
    const { message } = this.#init.handler;
    if (!message || !isObject(params) || params['role'] !== 'user' || !Array.isArray(params['content'])) {
      return { isError: true };
    }
    await message({ role: 'user', content: params['content'] });
    return {};
  }
}
