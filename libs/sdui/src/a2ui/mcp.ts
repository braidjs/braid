import type { SduiCatalog } from '../lib/catalog.js';
import type { ConditionContext } from '../lib/conditions.js';
import { isRecord } from '../lib/internal.js';
import type { ClientManifest } from '../lib/manifest.js';
import type { ProjectionOptions } from '../lib/projection.js';
import {
  type CapabilityResolution,
  resolveRendererCapabilities,
} from './capabilities.js';
import {
  A2UI_LIMITS,
  A2UI_MIME_TYPE,
  A2uiError,
  type A2uiRendererMessage,
} from './messages.js';
import { createA2uiProjector } from './projector.js';

/**
 * A2UI over MCP: the A2UI v1.0 MCP extension (`org.a2ui/ui`), as pure functions on both ends.
 *
 * An MCP server returns A2UI from a tool as an `application/a2ui+json` resource in the tool's
 * result, next to a text summary for hosts that cannot draw it. A host that can draw it says so
 * in each request's `_meta` (or once, in `initialize`), and sends what the surface does back as
 * calls to four reserved, app-only tools: `a2ui_action`, `a2ui_error`, `a2ui_call_function` and
 * `a2ui_function_response`.
 *
 * Both halves are here, and neither imports an MCP SDK: the shapes are plain JSON, typed
 * structurally, so they fit any client or server — the official SDKs, a gateway, a test.
 *
 * The server half resolves a caller's renderer capabilities and projects what the agent wrote to
 * that renderer's manifest, so an MCP tool gets the same version-skew handling every other A2UI
 * transport here does. The client half takes a tool result apart into messages for a renderer, and
 * puts a renderer's message into a `tools/call`.
 *
 * Specification: `a2ui-project/a2ui`, `specification/v1_0/extensions/mcp/docs/a2ui_extension_specification.md`.
 * Not covered: `a2ui://` layout templates (`_meta["org.a2ui/ui"].resourceUri`, `resources/read`,
 * their cache) and `resource_link` items.
 */

/** The extension's id, in MCP capability maps and as the result `_meta` key. */
export const A2UI_MCP_EXTENSION = 'org.a2ui/ui';
/** Where a 2026-07-28 request carries the synchronized data model. */
export const A2UI_MCP_DATA_MODEL = 'org.a2ui/rendererDataModel';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';

/** The reserved tool for each renderer-to-agent message. */
export const A2UI_TOOL_NAMES = Object.freeze({
  action: 'a2ui_action',
  error: 'a2ui_error',
  callAgentFunction: 'a2ui_call_function',
  rendererFunctionResponse: 'a2ui_function_response',
} as const);

type RendererKind = keyof typeof A2UI_TOOL_NAMES;

/** An MCP content block, as far as this module reads or writes one. */
export type McpContent =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly annotations?: McpAnnotations;
    }
  | {
      readonly type: 'resource';
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string;
        readonly text?: string;
      };
      readonly annotations?: McpAnnotations;
    }
  | { readonly type: string; readonly [key: string]: unknown };

export interface McpAnnotations {
  readonly audience?: readonly ('user' | 'assistant')[];
  readonly [key: string]: unknown;
}

/** `CallToolResult`, structurally. */
export interface McpCallToolResult {
  readonly content: readonly McpContent[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
  /** 2026-07-28: `complete`, or `input_required`. Absent from legacy servers. */
  readonly resultType?: string;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

/** `tools/call` params, structurally. */
export interface McpToolCallParams {
  readonly name: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

// --- capabilities -----------------------------------------------------------------------------

export interface McpRendererCapabilities {
  /** The renderer capabilities, `{ "1.0": { supportedCatalogIds } }`, as the request carried them. */
  readonly rendererCapabilities?: unknown;
  /** Whether the caller declared A2UI at all — an empty `"org.a2ui/ui": {}` counts. */
  readonly optedIn: boolean;
}

/** Where a request's renderer capabilities may come from besides its own `_meta`. */
export interface McpRequestContext {
  /** The session's `initialize` params, on a legacy stateful connection. */
  readonly initialize?: unknown;
  /**
   * The request's reserved `io.modelcontextprotocol/*` keys, when a server SDK has moved them out
   * of `params._meta` — the official SDK's `ctx.mcpReq.envelope`. Read as if still in `_meta`.
   */
  readonly envelope?: unknown;
}

/** `params` with the envelope's keys put back into its `_meta`. */
function withEnvelope(params: unknown, envelope: unknown): unknown {
  if (!isRecord(envelope)) return params;
  const meta = at(params, '_meta');
  return {
    ...(isRecord(params) ? params : {}),
    _meta: { ...(isRecord(meta) ? meta : {}), ...envelope },
  };
}

/** The record at `path` under `value`, or undefined. */
function at(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (
      !isRecord(current) ||
      !Object.prototype.hasOwnProperty.call(current, key)
    )
      return undefined;
    current = current[key];
  }
  return current;
}

const nonEmpty = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length > 0;

/**
 * The renderer capabilities a `tools/call` (or any request) carries, in the extension's order: the
 * 2026-07-28 `_meta` client capabilities, then legacy per-call `_meta.a2ui`, then what the session's
 * `initialize` declared (its `extensions` entry, then legacy `a2ui`). The first non-empty one wins.
 * A server whose SDK takes the reserved keys out of `_meta` passes them back as `envelope`.
 *
 * Feed `rendererCapabilities` to {@link resolveRendererCapabilities} to learn which manifest the
 * caller is.
 */
export function mcpRendererCapabilities(
  params: unknown,
  context: McpRequestContext = {},
): McpRendererCapabilities {
  params = withEnvelope(params, context.envelope);
  const initializeParams = context.initialize;
  const entries = [
    at(params, '_meta', CLIENT_CAPABILITIES, 'extensions', A2UI_MCP_EXTENSION),
    at(params, '_meta', 'a2ui'),
    at(initializeParams, 'capabilities', 'extensions', A2UI_MCP_EXTENSION),
    at(initializeParams, 'capabilities', 'a2ui'),
  ];
  const optedIn = entries.some(isRecord);
  for (const entry of entries) {
    const capabilities = at(entry, 'rendererCapabilities');
    if (nonEmpty(capabilities))
      return { rendererCapabilities: capabilities, optedIn };
  }
  return { optedIn };
}

/**
 * The synchronized data model a request carries — `{ surfaceId: model }` for the caller's
 * `sendDataModel` surfaces — from `_meta["org.a2ui/rendererDataModel"]`, then `_meta.a2ui`.
 */
export function mcpRendererDataModel(
  params: unknown,
): Readonly<Record<string, unknown>> | undefined {
  for (const model of [
    at(params, '_meta', A2UI_MCP_DATA_MODEL),
    at(params, '_meta', 'a2ui', 'rendererDataModel'),
  ]) {
    if (!isRecord(model)) continue;
    const surfaces = model['surfaces'];
    return isRecord(surfaces) ? surfaces : undefined;
  }
  return undefined;
}

// --- server: tool results ---------------------------------------------------------------------

export interface A2uiToolResultOptions {
  /** What a host without an A2UI renderer shows, or gives its model: always the first content. */
  readonly text: string;
  /** Messages for the renderer, already in its terms. None: the result is the text alone. */
  readonly messages?: readonly unknown[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  /**
   * Where the messages go. `resource` (the default): an `EmbeddedResource` for the user only,
   * which every A2UI-over-MCP client reads. `meta`: `_meta["org.a2ui/ui"].messages`, which keeps
   * the JSON out of a model's context even in hosts that ignore `audience`.
   */
  readonly carry?: 'resource' | 'meta';
  /** The resource's `a2ui://` uri. Defaults to one named after the first surface. */
  readonly uri?: string;
}

/** A `CallToolResult` carrying A2UI messages, with a text fallback. */
export function a2uiToolResult(
  options: A2uiToolResultOptions,
): McpCallToolResult {
  const content: McpContent[] = [{ type: 'text', text: options.text }];
  const messages = options.messages ?? [];
  let meta: Record<string, unknown> | undefined;
  if (messages.length > 0) {
    if (options.carry === 'meta')
      meta = { [A2UI_MCP_EXTENSION]: { messages: [...messages] } };
    else
      content.push({
        type: 'resource',
        resource: {
          uri:
            options.uri ??
            `a2ui://${encodeURIComponent(firstSurface(messages) ?? 'surface')}/messages`,
          mimeType: A2UI_MIME_TYPE,
          text: JSON.stringify(messages),
        },
        annotations: { audience: ['user'] },
      });
  }
  return {
    content,
    ...(options.structuredContent
      ? { structuredContent: options.structuredContent }
      : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

function surfaceOf(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  for (const value of Object.values(message)) {
    const id = isRecord(value) ? value['surfaceId'] : undefined;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

function firstSurface(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    const id = surfaceOf(message);
    if (id !== undefined) return id;
  }
  return undefined;
}

export interface ProjectA2uiToolResultOptions
  extends Omit<A2uiToolResultOptions, 'messages'> {
  /** The `tools/call` params, whose `_meta` says what the caller can draw. */
  readonly params: unknown;
  /** The session's `initialize`, and the SDK's envelope: see {@link McpRequestContext}. */
  readonly request?: McpRequestContext;
  /** The catalog the agent's messages are written against (the newest of everything). */
  readonly catalog: SduiCatalog;
  /** The manifests renderers may name, by their catalog ids. */
  readonly manifests: readonly ClientManifest[];
  /**
   * The agent's messages. Each call is projected on its own, as MCP calls are stateless: a call's
   * messages create the surfaces they update.
   */
  readonly messages: readonly unknown[];
  readonly context?: ConditionContext;
  readonly projection?: ProjectionOptions;
}

export interface ProjectedToolResult {
  readonly result: McpCallToolResult;
  /** Which renderer this was for; `absent` when the caller declared no capabilities. */
  readonly resolution: CapabilityResolution | { readonly status: 'absent' };
  /** What the projector told the agent: surfaces this renderer cannot show (`INCOMPATIBLE`), refusals. */
  readonly toAgent: readonly A2uiRendererMessage[];
}

/**
 * A tool's result for the renderer that called it: the agent's messages projected to the
 * caller's manifest, or — for a caller that cannot draw this catalog — the text alone.
 *
 * Capabilities that cannot be read are the caller's mistake, not the tool's: it gets the text.
 */
export function projectA2uiToolResult(
  options: ProjectA2uiToolResultOptions,
): ProjectedToolResult {
  const { rendererCapabilities } = mcpRendererCapabilities(
    options.params,
    options.request,
  );
  const textOnly = (
    resolution: ProjectedToolResult['resolution'],
  ): ProjectedToolResult => ({
    result: a2uiToolResult({ ...options, messages: [] }),
    resolution,
    toAgent: [],
  });
  if (rendererCapabilities === undefined) return textOnly({ status: 'absent' });
  let resolution: CapabilityResolution;
  try {
    resolution = resolveRendererCapabilities(rendererCapabilities, {
      catalogs: [options.catalog],
      manifests: options.manifests,
    });
  } catch (error) {
    if (error instanceof TypeError) return textOnly({ status: 'absent' });
    throw error;
  }
  // The basic catalog is always known; a renderer of it cannot draw another catalog's surfaces.
  if (resolution.status !== 'ok' || resolution.catalog !== options.catalog)
    return textOnly(resolution);
  const projector = createA2uiProjector({
    catalog: options.catalog,
    manifest: resolution.manifest,
    catalogId: resolution.catalogId,
    ...(options.context ? { context: options.context } : {}),
    ...(options.projection ? { projection: options.projection } : {}),
  });
  const messages: unknown[] = [];
  const toAgent: A2uiRendererMessage[] = [];
  for (const message of options.messages) {
    const out = projector.push(message);
    messages.push(...out.toRenderer);
    toAgent.push(...out.toAgent);
  }
  return {
    result: a2uiToolResult({ ...options, messages }),
    resolution,
    toAgent,
  };
}

// --- client: tool results ---------------------------------------------------------------------

export interface ToolResultMessages {
  /** Messages for the renderer, in order, as JSON gave them: each is still to be checked. */
  readonly messages: readonly unknown[];
  /** Blocks that could not be read; nothing of them is in `messages`. */
  readonly errors: readonly A2uiError[];
}

/** Characters of one resource's text: a list of messages, each at most a message's length. */
const MAX_RESOURCE_CHARS = A2UI_LIMITS.messageChars * 8;

/**
 * The A2UI messages in a tool's result, in the extension's order: `_meta["org.a2ui/ui"].messages`,
 * then each `application/a2ui+json` resource, then `structuredContent` as the root data of the one
 * surface the result is about.
 *
 * A failed call (`isError`), or one not yet complete (`input_required`), has none. Resources meant
 * for the model only (`audience` without `"user"`) are not drawn.
 */
export function a2uiMessagesFromToolResult(
  result: unknown,
): ToolResultMessages {
  const messages: unknown[] = [];
  const errors: A2uiError[] = [];
  if (!isRecord(result) || result['isError'] === true)
    return { messages, errors };
  const resultType = result['resultType'];
  if (resultType !== undefined && resultType !== 'complete')
    return { messages, errors };
  const add = (list: unknown): void => {
    const items = Array.isArray(list) ? list : [list];
    if (messages.length + items.length > A2UI_LIMITS.messages) {
      errors.push(
        new A2uiError(
          'VALIDATION_FAILED',
          `a tool result has more than ${A2UI_LIMITS.messages} messages`,
          '',
        ),
      );
      return;
    }
    messages.push(...items);
  };

  const ui = at(result, '_meta', A2UI_MCP_EXTENSION);
  const metaMessages = at(ui, 'messages');
  if (metaMessages !== undefined) {
    if (Array.isArray(metaMessages)) add(metaMessages);
    else
      errors.push(
        new A2uiError(
          'VALIDATION_FAILED',
          `_meta["${A2UI_MCP_EXTENSION}"].messages is not a list`,
          '',
        ),
      );
  }

  const content = Array.isArray(result['content']) ? result['content'] : [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'resource') continue;
    const resource = block['resource'];
    if (!isRecord(resource) || resource['mimeType'] !== A2UI_MIME_TYPE)
      continue;
    const audience = at(block, 'annotations', 'audience');
    if (Array.isArray(audience) && !audience.includes('user')) continue;
    const text = resource['text'];
    const uri = typeof resource['uri'] === 'string' ? resource['uri'] : '';
    if (typeof text !== 'string' || text.length > MAX_RESOURCE_CHARS) {
      errors.push(
        new A2uiError(
          'VALIDATION_FAILED',
          `the A2UI resource "${uri.slice(0, 200)}" has no text, or more than ${MAX_RESOURCE_CHARS} characters`,
          '',
        ),
      );
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // All of the block or none of it: nothing of malformed text is applied.
      errors.push(
        new A2uiError(
          'VALIDATION_FAILED',
          `the A2UI resource "${uri.slice(0, 200)}" is not JSON`,
          '',
        ),
      );
      continue;
    }
    add(parsed);
  }

  const structured = result['structuredContent'];
  if (isRecord(structured)) {
    const named = at(ui, 'structuredContentSurfaceId');
    const surfaces = new Set(
      messages.map(surfaceOf).filter((id): id is string => id !== undefined),
    );
    const target =
      typeof named === 'string'
        ? named
        : surfaces.size === 1
          ? [...surfaces][0]
          : undefined;
    const updated = messages.some(
      (message) =>
        surfaceOf(message) === target &&
        isRecord(message) &&
        ('updateDataModel' in message ||
          (isRecord(message['createSurface']) &&
            message['createSurface']['dataModel'] !== undefined)),
    );
    if (target !== undefined && !updated)
      add({
        version: '1.0',
        updateDataModel: { surfaceId: target, path: '/', value: structured },
      });
  }
  return { messages, errors };
}

// --- reserved tools ---------------------------------------------------------------------------

export interface A2uiToolCallOptions {
  /** The renderer's capabilities, `{ "1.0": { supportedCatalogIds } }`. */
  readonly capabilities: unknown;
  /**
   * The data models of the surfaces that asked for them (`sendDataModel`), by surface id — and
   * only those owned by the server this call goes to.
   */
  readonly dataModels?: Readonly<Record<string, unknown>>;
}

/**
 * A renderer's message as the `tools/call` the extension maps it to, for the server that owns the
 * surface. `_meta` declares A2UI both ways — 2026-07-28 client capabilities and legacy `a2ui` —
 * since a server reads the first it finds, and some clients replace the former with their own.
 */
export function a2uiToolCall(
  message: A2uiRendererMessage,
  options: A2uiToolCallOptions,
): McpToolCallParams {
  const kind = (Object.keys(A2UI_TOOL_NAMES) as RendererKind[]).find(
    (key) => key in message,
  );
  if (kind === undefined)
    throw new TypeError('a2ui mcp: not a renderer-to-agent message');
  const body = (message as unknown as Record<string, Record<string, unknown>>)[
    kind
  ]!;
  return {
    name: A2UI_TOOL_NAMES[kind],
    arguments: { ...body },
    _meta: a2uiRequestMeta(options),
  };
}

/**
 * The `_meta` that declares an A2UI renderer on any request — a host's own `tools/call` of a
 * domain tool included, so the server knows what it may answer with: the renderer's capabilities
 * under both 2026-07-28 client capabilities and legacy `a2ui`, and the synchronized data model
 * when there is one. Merge it into the request's `_meta`.
 */
export function a2uiRequestMeta(
  options: A2uiToolCallOptions,
): Readonly<Record<string, unknown>> {
  const rendererCapabilities = options.capabilities;
  const models = options.dataModels ?? {};
  const dataModel =
    Object.keys(models).length > 0
      ? { version: '1.0', surfaces: { ...models } }
      : undefined;
  return {
    [CLIENT_CAPABILITIES]: {
      extensions: { [A2UI_MCP_EXTENSION]: { rendererCapabilities } },
    },
    a2ui: {
      rendererCapabilities,
      ...(dataModel ? { rendererDataModel: dataModel } : {}),
    },
    ...(dataModel ? { [A2UI_MCP_DATA_MODEL]: dataModel } : {}),
  };
}

const APP_ONLY = Object.freeze({
  [A2UI_MCP_EXTENSION]: { visibility: ['app'] },
  ui: { visibility: ['app'] },
});

const str = { type: 'string' } as const;
const obj = { type: 'object' } as const;

/**
 * The four reserved tools, as a server lists them: app-only, so no model is offered them, with
 * the fields the extension requires. Register the ones the server handles.
 */
export const A2UI_RESERVED_TOOLS = Object.freeze([
  {
    name: A2UI_TOOL_NAMES.action,
    description: 'Receives a user action from an A2UI surface. App-only.',
    inputSchema: {
      type: 'object',
      properties: {
        name: str,
        surfaceId: str,
        sourceComponentId: str,
        timestamp: { type: 'string', format: 'date-time' },
        context: obj,
        userMessage: str,
        metadata: obj,
      },
      required: [
        'name',
        'surfaceId',
        'sourceComponentId',
        'timestamp',
        'context',
      ],
      additionalProperties: true,
    },
    _meta: APP_ONLY,
  },
  {
    name: A2UI_TOOL_NAMES.error,
    description: 'Receives an error from an A2UI renderer. App-only.',
    inputSchema: {
      type: 'object',
      properties: {
        code: str,
        message: str,
        surfaceId: str,
        path: str,
        functionCallId: str,
      },
      required: ['code', 'message'],
      additionalProperties: true,
    },
    _meta: APP_ONLY,
  },
  {
    name: A2UI_TOOL_NAMES.callAgentFunction,
    description:
      'Runs a function an A2UI renderer does not have; answers with agentFunctionResponse. App-only.',
    inputSchema: {
      type: 'object',
      properties: { surfaceId: str, functionCallId: str, callFunction: obj },
      required: ['surfaceId', 'functionCallId', 'callFunction'],
      additionalProperties: true,
    },
    _meta: APP_ONLY,
  },
  {
    name: A2UI_TOOL_NAMES.rendererFunctionResponse,
    description: 'Receives the answer to a callRendererFunction. App-only.',
    inputSchema: {
      type: 'object',
      properties: { functionCallId: str, value: {}, error: obj },
      required: ['functionCallId'],
      additionalProperties: true,
    },
    _meta: APP_ONLY,
  },
] as const);

/** A JSON-RPC error a server answers a reserved-tool call with. */
export interface McpRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type A2uiToolCallDecoding =
  | {
      readonly ok: true;
      /** The renderer's message, with `version`. Hand it to the projector's `fromRenderer`. */
      readonly message: A2uiRendererMessage;
      readonly capabilities: McpRendererCapabilities;
      readonly dataModels?: Readonly<Record<string, unknown>>;
    }
  | { readonly ok: false; readonly error: McpRpcError };

const REQUIRED: Record<RendererKind, readonly [string, 'string' | 'object'][]> =
  {
    action: [
      ['name', 'string'],
      ['surfaceId', 'string'],
      ['sourceComponentId', 'string'],
      ['timestamp', 'string'],
      ['context', 'object'],
    ],
    error: [
      ['code', 'string'],
      ['message', 'string'],
    ],
    callAgentFunction: [
      ['surfaceId', 'string'],
      ['functionCallId', 'string'],
      ['callFunction', 'object'],
    ],
    rendererFunctionResponse: [['functionCallId', 'string']],
  };

/**
 * A call to one of the reserved tools, as the renderer message it carries — or the error to answer
 * it with. `null` when the tool is not one of them.
 *
 * A call that does not declare A2UI is refused: a host that renders neither A2UI nor MCP Apps does
 * not keep app-only tools from its model, so such a call is no proof a person acted. (`-32021`
 * with the capability required, on 2026-07-28; `-32602` before it, which reserves that code.)
 */
export function a2uiMessageFromToolCall(
  params: unknown,
  context: McpRequestContext = {},
): A2uiToolCallDecoding | null {
  params = withEnvelope(params, context.envelope);
  const name = at(params, 'name');
  const kind = (Object.keys(A2UI_TOOL_NAMES) as RendererKind[]).find(
    (key) => A2UI_TOOL_NAMES[key] === name,
  );
  if (kind === undefined) return null;
  const capabilities = mcpRendererCapabilities(params, {
    initialize: context.initialize,
  });
  // 2026-07-28 and later carry their version in every request; a legacy one says nothing here
  const version = at(params, '_meta', PROTOCOL_VERSION);
  const modern = typeof version === 'string' && version >= '2026-07-28';
  if (!capabilities.optedIn)
    return {
      ok: false,
      error: modern
        ? {
            code: -32021,
            message: 'Missing required client capability',
            data: {
              requiredCapabilities: {
                extensions: { [A2UI_MCP_EXTENSION]: {} },
              },
            },
          }
        : {
            code: -32602,
            message: `${String(name)} is called only by an A2UI renderer: declare the "${A2UI_MCP_EXTENSION}" capability`,
          },
    };
  const args = at(params, 'arguments');
  const missing = !isRecord(args)
    ? 'arguments'
    : REQUIRED[kind].find(([field, type]) =>
        type === 'object'
          ? !isRecord(args[field])
          : typeof args[field] !== type,
      )?.[0];
  const call = isRecord(args) ? args['callFunction'] : undefined;
  const missingCall =
    missing === undefined &&
    kind === 'callAgentFunction' &&
    typeof at(call, '@call') !== 'string'
      ? 'callFunction.@call'
      : missing;
  if (missingCall !== undefined)
    return {
      ok: false,
      error: {
        code: -32602,
        message: `${String(name)}: "${missingCall}" is missing or of the wrong type`,
      },
    };
  const dataModels = mcpRendererDataModel(params);
  return {
    ok: true,
    message: {
      version: '1.0',
      [kind]: { ...(args as object) },
    } as A2uiRendererMessage,
    capabilities,
    ...(dataModels ? { dataModels } : {}),
  };
}
