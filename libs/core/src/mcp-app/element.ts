import { BraidError } from '../errors.js';
import { createSandboxRealm, type SandboxRealm } from '../realm/sandbox-realm.js';
import { mcpAppFeatures, mcpAppPolicy, type McpAppResourceCsp, type McpAppResourcePermissions } from './policy.js';
import { MCP_APP_MAX_QUEUED, McpAppSession, isExtensionNotification, type McpAppHandler, type McpAppHostContext, type McpAppTool } from './session.js';

/** An MCP App resource, as `resources/read` returns its contents. */
export interface McpAppResource {
  /** The `ui://` URI. Used to name the app in errors. */
  uri?: string;
  /** The `text/html;profile=mcp-app` document. */
  html: string;
  /** The resource's `_meta.ui`. */
  meta?: { csp?: McpAppResourceCsp; permissions?: McpAppResourcePermissions; [key: string]: unknown };
}

const isObject = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value);

const STYLES = ':host{display:block;position:relative;overflow:hidden}';
const DEFAULT_MAX_HEIGHT = 10_000;
const DEFAULT_TEARDOWN_MS = 500;
/** Under the proxy's 8,000,000-character message limit, leaving room for the policy around it. */
const MAX_HTML_CHARS = 7_900_000;

/**
 * `<mcp-app>`: an MCP App view, hosted inline.
 *
 * The view runs inside the sandbox proxy (`proxy`, an URL on an origin other than this page's: the
 * gateway's `/__braid/sandbox`, or `MCP_APP_PROXY_HTML` served from any static origin), framed
 * through core's untrusted tier, so the origin checks and the refused sandbox tokens are the same.
 * Inside the proxy the app's HTML runs in a second, opaque frame under the policy built from its
 * resource's `_meta.ui.csp`.
 *
 * Set `proxy`, `resource`, `tools` and `handler`, then connect it; set `toolInput` and `toolResult`
 * when the host has them. Sizing follows the view: its `size-changed` sets this element's height, up
 * to `maxHeight`. `close()` asks the view to tear down before removing it; removing the element
 * without it frees everything at once, because a removed frame's document is already gone.
 *
 * Events: `mcp-app:initialized` once the view is ready, `mcp-app:error` (detail: the error) when the
 * view cannot be hosted, and `mcp-app:closed` when it is gone.
 */
export class McpAppElement extends HTMLElement {
  static observedAttributes = ['theme', 'locale'];

  proxy = '';
  resource: McpAppResource | undefined;
  /** The tools the view's MCP server listed, so a call can be checked against its visibility. */
  tools: readonly McpAppTool[] = [];
  /** Narrows `tools` further, by name. */
  allowedTools: readonly string[] | undefined;
  /** The resource URIs the view may read through the host. None unless listed. */
  allowedResources: readonly string[] | undefined;
  /** The browser features the host will delegate when the resource asks for them. */
  grantedPermissions: readonly (keyof McpAppResourcePermissions)[] = [];
  handler: McpAppHandler | undefined;
  /** The tool whose call this view shows, as `hostContext.toolInfo`. */
  tool: McpAppTool | undefined;
  maxHeight = DEFAULT_MAX_HEIGHT;
  teardownTimeoutMs = DEFAULT_TEARDOWN_MS;

  #abort: AbortController | null = null;
  #realm: SandboxRealm | null = null;
  #session: McpAppSession | null = null;
  #resize: ResizeObserver | null = null;
  #width = 0;
  #toolInput: { value: Record<string, unknown> | undefined } | null = null;
  #toolResult: { value: unknown } | null = null;
  #notifications: { method: string; params: unknown }[] = [];
  /** Removed, or failed: nothing more goes to the view until it is connected again. */
  #disposed = false;
  #closing = false;

  set toolInput(value: Record<string, unknown> | undefined) {
    this.#toolInput = { value };
    this.#session?.toolInput(value);
  }

  set toolResult(value: unknown) {
    this.#toolResult = { value };
    this.#session?.toolResult(value);
  }

  /**
   * Sends the view an extension's notification (A2UI's `ui/notifications/data-model-update`, say),
   * once it is initialized, in order. The protocol's own notifications are refused: they have
   * properties of their own here.
   */
  notify(method: string, params: unknown): void {
    if (this.#session) return this.#session.notify(method, params);
    // checked now, not when the view connects, so a mistake throws where it was made
    if (!isExtensionNotification(method)) throw new Error(`"${method}" is not an extension notification`);
    if (this.#disposed) return; // there is no view to hear it
    if (this.#notifications.length >= MCP_APP_MAX_QUEUED)
      throw new Error(`more than ${MCP_APP_MAX_QUEUED} notifications are waiting for the view to initialize`);
    this.#notifications.push({ method, params });
  }

  connectedCallback(): void {
    if (this.#abort) return;
    // in a microtask, so properties set in the same synchronous run as `append` are seen
    queueMicrotask(() => {
      if (this.isConnected && !this.#abort) void this.#mount();
    });
  }

  disconnectedCallback(): void {
    this.#dispose();
  }

  attributeChangedCallback(name: string, previous: string | null, next: string | null): void {
    if (previous === next || !this.#session) return;
    if (name === 'theme') this.#session.hostContextChanged({ theme: this.#theme() });
    if (name === 'locale') this.#session.hostContextChanged({ locale: this.#locale() });
  }

  /** Asks the view to tear down — waiting up to `teardownTimeoutMs` — and then removes this element. */
  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    await this.#session?.teardown(this.teardownTimeoutMs);
    this.remove();
    this.#dispose();
  }

  async #mount(): Promise<void> {
    const { resource, handler } = this;
    const name = resource?.uri ?? 'mcp-app';
    const abort = new AbortController();
    this.#abort = abort;
    this.#disposed = false;
    this.#closing = false;

    try {
      if (!this.proxy || !resource || typeof resource.html !== 'string' || !handler) {
        throw new BraidError('<mcp-app> needs proxy, resource and handler before it is connected', {
          fragmentId: name,
          stage: 'slot-config',
          fixHint: 'set proxy (the sandbox URL), resource ({ html, meta }) and handler, then append the element',
        });
      }
      if (resource.html.length > MAX_HTML_CHARS) {
        throw new BraidError(`the MCP App resource is ${resource.html.length} characters, over the ${MAX_HTML_CHARS} the sandbox takes`, {
          fragmentId: name,
          stage: 'slot-config',
          fixHint: 'an MCP App is one document: load large assets from its declared resourceDomains instead of inlining them',
        });
      }
      const policy = mcpAppPolicy(resource.meta?.csp, name);
      const features = mcpAppFeatures(resource.meta?.permissions, this.grantedPermissions);

      const shadowRoot = this.shadowRoot ?? this.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = STYLES;
      shadowRoot.replaceChildren(style);

      const realm = await createSandboxRealm({
        fragmentId: name,
        src: this.proxy,
        container: shadowRoot,
        signal: abort.signal,
        permissions: features,
      });
      if (abort.signal.aborted) return;
      this.#realm = realm;
      realm.frame.title = 'MCP App';

      this.#width = this.clientWidth;
      this.#session = new McpAppSession({
        port: realm.port,
        handler,
        resource: { html: resource.html, policy, allow: features.join('; ') },
        tools: this.tools,
        ...(this.allowedTools === undefined ? {} : { allowedTools: this.allowedTools }),
        ...(this.allowedResources === undefined ? {} : { allowedResources: this.allowedResources }),
        hostContext: () => this.#hostContext(),
        onInitialized: () => this.dispatchEvent(new CustomEvent('mcp-app:initialized')),
        onSize: ({ height }) => {
          if (height !== undefined) this.style.height = `${Math.min(Math.ceil(height), this.maxHeight)}px`;
        },
        onNavigated: () =>
          this.#fail(
            new BraidError('the MCP App navigated away from its resource, and was removed', {
              fragmentId: name,
              stage: 'boundary',
              fixHint: 'an MCP App is one document: open other pages with ui/open-link',
            }),
          ),
        onRequestTeardown: () => void this.close(),
      });
      if (this.#toolInput) this.#session.toolInput(this.#toolInput.value);
      if (this.#toolResult) this.#session.toolResult(this.#toolResult.value);
      for (const { method, params } of this.#notifications.splice(0)) this.#session.notify(method, params);

      this.#resize = new ResizeObserver(() => {
        const width = this.clientWidth;
        if (width === this.#width || !this.#session) return;
        this.#width = width;
        this.#session.hostContextChanged({ containerDimensions: this.#dimensions() });
      });
      this.#resize.observe(this);
    } catch (error) {
      if (!abort.signal.aborted) this.#fail(error);
    }
  }

  /** `mcp-app:error`, then `mcp-app:closed`: a listener cleaning up on `closed` has seen why. */
  #fail(error: unknown): void {
    this.dispatchEvent(new CustomEvent('mcp-app:error', { detail: error }));
    this.#dispose();
  }

  #dispose(): void {
    if (!this.#abort) return;
    this.#abort.abort();
    this.#abort = null;
    this.#disposed = true;
    this.#notifications = [];
    this.#resize?.disconnect();
    this.#resize = null;
    this.#session?.close();
    this.#session = null;
    this.#realm?.dispose();
    this.#realm = null;
    this.dispatchEvent(new CustomEvent('mcp-app:closed'));
  }

  #theme(): 'light' | 'dark' {
    const attribute = this.getAttribute('theme');
    if (attribute === 'light' || attribute === 'dark') return attribute;
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  #locale(): string {
    return this.getAttribute('locale') || document.documentElement.lang || navigator.language;
  }

  #dimensions(): { width: number; maxHeight: number } {
    return { width: this.clientWidth, maxHeight: this.maxHeight };
  }

  /** What the view is told about its host: presentation only, nothing that identifies the user. */
  #hostContext(): McpAppHostContext {
    return {
      theme: this.#theme(),
      locale: this.#locale(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      containerDimensions: this.#dimensions(),
      displayMode: 'inline',
      availableDisplayModes: ['inline'],
      // only a tool as a server lists one: views validate it, and a malformed one fails their initialize
      ...(this.tool && typeof this.tool.name === 'string' && isObject(this.tool['inputSchema']) && (this.tool['inputSchema'] as { type?: unknown }).type === 'object'
        ? { toolInfo: { tool: this.tool } }
        : {}),
    };
  }
}

/** Defines `<mcp-app>` (or `tag`), once. */
export function defineMcpAppElement(tag = 'mcp-app'): void {
  if (!customElements.get(tag)) customElements.define(tag, class extends McpAppElement {});
}
