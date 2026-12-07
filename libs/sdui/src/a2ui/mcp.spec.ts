import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCatalog } from '../lib/catalog.js';
import { parseClientManifest } from '../lib/manifest.js';
import { A2UI_BASIC_CATALOG_ID, a2uiBasicCatalog } from './basic.js';
import {
  a2uiAuthoringId,
  a2uiCatalogId,
  resolveRendererCapabilities,
} from './capabilities.js';
import {
  A2UI_MCP_DATA_MODEL,
  A2UI_MCP_EXTENSION,
  A2UI_RESERVED_TOOLS,
  A2UI_TOOL_NAMES,
  a2uiClientCapabilities,
  a2uiMessageFromToolCall,
  a2uiMessagesFromToolResult,
  a2uiToolCall,
  a2uiToolResult,
  mcpRendererCapabilities,
  mcpRendererDataModel,
  projectA2uiToolResult,
} from './mcp.js';
import { A2UI_MIME_TYPE, type A2uiRendererMessage } from './messages.js';
import { A2uiSurfaces } from './surfaces.js';

const dir = join(import.meta.dirname, '../../conformance/a2ui');
const json = (path: string) =>
  JSON.parse(readFileSync(join(dir, path), 'utf8'));
const catalog = parseCatalog(json('concierge.catalog.json'));
const current = parseClientManifest(json('manifests/current.json'));
const oneBehind = parseClientManifest(json('manifests/one-behind.json'));
const authoring = a2uiAuthoringId(catalog);
const CAPS = 'io.modelcontextprotocol/clientCapabilities';

const caps = (...ids: string[]) => ({ '1.0': { supportedCatalogIds: ids } });
const modern = (rendererCapabilities?: unknown) => ({
  name: 'book',
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    [CAPS]: {
      extensions: {
        [A2UI_MCP_EXTENSION]:
          rendererCapabilities === undefined ? {} : { rendererCapabilities },
      },
    },
  },
});

const agentMessages = [
  {
    version: '1.0',
    createSurface: { surfaceId: 'trip', catalogId: authoring },
  },
  {
    version: '1.0',
    updateComponents: {
      surfaceId: 'trip',
      components: [
        { id: 'root', component: 'Column', children: ['fare'] },
        {
          id: 'fare',
          component: 'Fare',
          label: 'Lisbon',
          amount: { value: 420, currency: 'EUR' },
          badge: 'Best price',
        },
      ],
    },
  },
];

describe('renderer capabilities over MCP', () => {
  const a = caps('a');
  const b = caps('b');
  const c = caps('c');
  const d = caps('d');

  it('reads each location the extension names, in its order', () => {
    const params = {
      _meta: {
        [CAPS]: {
          extensions: { [A2UI_MCP_EXTENSION]: { rendererCapabilities: a } },
        },
        a2ui: { rendererCapabilities: b },
      },
    };
    const init = {
      capabilities: {
        extensions: { [A2UI_MCP_EXTENSION]: { rendererCapabilities: c } },
        a2ui: { rendererCapabilities: d },
      },
    };
    expect(mcpRendererCapabilities(params, { initialize: init })).toEqual({
      rendererCapabilities: a,
      optedIn: true,
    });
    expect(
      mcpRendererCapabilities(
        { _meta: { a2ui: params._meta.a2ui } },
        { initialize: init },
      ).rendererCapabilities,
    ).toBe(b);
    expect(
      mcpRendererCapabilities({}, { initialize: init }).rendererCapabilities,
    ).toBe(c);
    expect(
      mcpRendererCapabilities(
        {},
        { initialize: { capabilities: { a2ui: init.capabilities.a2ui } } },
      ).rendererCapabilities,
    ).toBe(d);
  });

  it('skips an empty entry for the next non-empty one', () => {
    const params = {
      _meta: {
        [CAPS]: {
          extensions: { [A2UI_MCP_EXTENSION]: { rendererCapabilities: {} } },
        },
        a2ui: { rendererCapabilities: b },
      },
    };
    expect(mcpRendererCapabilities(params).rendererCapabilities).toBe(b);
  });

  it('an empty "org.a2ui/ui" entry is opt-in without capabilities; nothing at all is neither', () => {
    expect(mcpRendererCapabilities(modern())).toEqual({ optedIn: true });
    expect(mcpRendererCapabilities({ name: 'x', _meta: {} })).toEqual({
      optedIn: false,
    });
    expect(mcpRendererCapabilities(undefined)).toEqual({ optedIn: false });
  });

  it('what it reads resolves to a manifest', () => {
    const id = a2uiCatalogId(catalog, oneBehind);
    const { rendererCapabilities } = mcpRendererCapabilities(modern(caps(id)));
    const resolution = resolveRendererCapabilities(rendererCapabilities, {
      catalogs: [catalog],
      manifests: [current, oneBehind],
    });
    expect(resolution).toMatchObject({
      status: 'ok',
      manifest: oneBehind,
      catalogId: id,
    });
  });

  it('reads the data model from the 2026 key, then legacy', () => {
    const model = { version: '1.0', surfaces: { trip: { n: 1 } } };
    expect(
      mcpRendererDataModel({
        _meta: {
          [A2UI_MCP_DATA_MODEL]: model,
          a2ui: { rendererDataModel: { surfaces: {} } },
        },
      }),
    ).toEqual({ trip: { n: 1 } });
    expect(
      mcpRendererDataModel({ _meta: { a2ui: { rendererDataModel: model } } }),
    ).toEqual({
      trip: { n: 1 },
    });
    expect(mcpRendererDataModel({ _meta: {} })).toBeUndefined();
  });
});

describe('a tool result for the renderer that called', () => {
  const project = (params: unknown) =>
    projectA2uiToolResult({
      params,
      catalog,
      manifests: [current, oneBehind],
      messages: agentMessages,
      text: 'One fare to Lisbon, 420 EUR.',
      structuredContent: { fares: 1 },
    });

  it('projects to an older manifest: the component downgraded, its catalog id renamed', () => {
    const id = a2uiCatalogId(catalog, oneBehind);
    const { result, resolution, toAgent } = project(modern(caps(id)));
    expect(resolution.status).toBe('ok');
    expect(toAgent).toEqual([]);
    expect(result.content[0]).toEqual({
      type: 'text',
      text: 'One fare to Lisbon, 420 EUR.',
    });
    const resource = result.content[1] as {
      type: string;
      resource: { uri: string; mimeType: string; text: string };
      annotations: unknown;
    };
    expect(resource.type).toBe('resource');
    expect(resource.resource.mimeType).toBe(A2UI_MIME_TYPE);
    expect(resource.resource.uri).toBe('a2ui://trip/messages');
    expect(resource.annotations).toEqual({ audience: ['user'] });
    const messages = JSON.parse(resource.resource.text) as unknown[];
    const renderer = new A2uiSurfaces();
    for (const message of messages) renderer.apply(message as never);
    const surface = renderer.get('trip')!;
    expect(surface.catalogId).toBe(id);
    // one version behind has no badge: dropped, not guessed
    expect(surface.components.get('fare')).toEqual({
      id: 'fare',
      component: 'Fare',
      label: 'Lisbon',
      amount: { value: 420, currency: 'EUR' },
    });
    expect(result.structuredContent).toEqual({ fares: 1 });
  });

  it('carries the messages in _meta when asked, keeping them out of content', () => {
    const { result } = projectA2uiToolResult({
      params: modern(caps(authoring)),
      catalog,
      manifests: [],
      messages: agentMessages,
      text: 'fare',
      carry: 'meta',
    });
    expect(result.content).toEqual([{ type: 'text', text: 'fare' }]);
    const messages = (
      result._meta?.[A2UI_MCP_EXTENSION] as { messages: unknown[] }
    ).messages;
    // the surface as created, then its components
    expect(
      messages.map((message) => Object.keys(message as object)[1]),
    ).toEqual(['createSurface', 'updateComponents']);
    expect(a2uiMessagesFromToolResult(result).messages).toEqual(messages);
  });

  it('text alone for a caller without capabilities, with unknown ones, or with another catalog', () => {
    for (const params of [
      { name: 'book' },
      modern(),
      modern(caps('https://elsewhere.example/catalog.json')),
      modern(caps(A2UI_BASIC_CATALOG_ID)),
      modern('not capabilities'),
      modern({ '1.0': { supportedCatalogIds: 'nope' } }),
    ]) {
      const { result } = project(params);
      expect(result.content).toEqual([
        { type: 'text', text: 'One fare to Lisbon, 420 EUR.' },
      ]);
      expect(result.structuredContent).toEqual({ fares: 1 });
      expect(result._meta).toBeUndefined();
    }
    expect(project(modern(caps(A2UI_BASIC_CATALOG_ID))).resolution.status).toBe(
      'ok',
    );
    expect(project({ name: 'book' }).resolution.status).toBe('absent');
  });

  it('a surface the renderer cannot show is the agent’s to hear about, not the renderer’s', () => {
    const legacy = parseClientManifest(json('manifests/legacy.json'));
    const { toAgent } = projectA2uiToolResult({
      params: modern(caps(a2uiCatalogId(catalog, legacy))),
      catalog,
      manifests: [legacy],
      messages: [
        agentMessages[0],
        {
          version: '1.0',
          updateComponents: {
            surfaceId: 'trip',
            components: [
              { id: 'root', component: 'Rating', stars: { '@path': '/s' } },
            ],
          },
        },
      ],
      text: 't',
    });
    expect(toAgent.map((m) => 'error' in m && m.error.code)).toContain(
      'INCOMPATIBLE',
    );
  });
});

describe('functions the agent runs', () => {
  const surfaceWith = (action: unknown) => [
    {
      version: '1.0',
      createSurface: { surfaceId: 's', catalogId: A2UI_BASIC_CATALOG_ID },
    },
    {
      version: '1.0',
      updateComponents: {
        surfaceId: 's',
        components: [
          { id: 'root', component: 'Button', child: 'l', action },
          { id: 'l', component: 'Text', text: 'Go' },
        ],
      },
    },
  ];
  const project = (action: unknown, agentFunctions?: string[]) => {
    const { result } = projectA2uiToolResult({
      params: modern(caps(A2UI_BASIC_CATALOG_ID)),
      catalog: a2uiBasicCatalog,
      manifests: [],
      messages: surfaceWith(action),
      text: 't',
      ...(agentFunctions ? { projection: { agentFunctions } } : {}),
    });
    const messages = a2uiMessagesFromToolResult(result).messages;
    const renderer = new A2uiSurfaces();
    for (const message of messages) renderer.apply(message as never);
    return renderer.get('s')!.components.get('root')!;
  };
  const quote = {
    functionCall: { '@call': 'quoteSeat', args: { seat: '4A' } },
  };

  it('a gesture calling one is sent as written, not disabled as missing from the manifest', () => {
    expect(project(quote)['@checks']).toBeDefined(); // disabled: the device has no quoteSeat
    const root = project(quote, ['quoteSeat']);
    expect(root['action']).toEqual(quote);
    expect(root['@checks']).toBeUndefined();
  });

  it('only a functionCall action’s own call: one in an event’s context is still checked', () => {
    const inContext = {
      event: {
        name: 'buy',
        context: { price: { '@call': 'quoteSeat', args: {} } },
      },
    };
    expect(project(inContext, ['quoteSeat'])['@checks']).toBeDefined();
  });

  it('what its arguments compute is still the renderer’s, and still checked', () => {
    const nested = {
      functionCall: {
        '@call': 'quoteSeat',
        args: { seat: { '@call': 'missingHere' } },
      },
    };
    expect(project(nested, ['quoteSeat'])['@checks']).toBeDefined();
  });
});

describe('a tool result, taken apart for a renderer', () => {
  const resource = (text: string, audience?: string[]) => ({
    type: 'resource',
    resource: { uri: 'a2ui://x', mimeType: A2UI_MIME_TYPE, text },
    ...(audience ? { annotations: { audience } } : {}),
  });
  const m = (surfaceId: string, n: number) => ({
    version: '1.0',
    updateComponents: {
      surfaceId,
      components: [{ id: `c${n}`, component: 'Text', text: `${n}` }],
    },
  });

  it('in the extension’s order: _meta messages, then resources, then structuredContent', () => {
    const { messages, errors } = a2uiMessagesFromToolResult({
      content: [
        { type: 'text', text: 'summary' },
        resource(JSON.stringify([m('s', 2)])),
        {
          type: 'resource',
          resource: { uri: 'file:///x', mimeType: 'text/plain', text: '[' },
        },
        resource(JSON.stringify(m('s', 3))), // a bare message is a list of one
      ],
      structuredContent: { total: 9 },
      _meta: {
        [A2UI_MCP_EXTENSION]: {
          messages: [m('s', 1)],
          structuredContentSurfaceId: 's',
        },
      },
    });
    expect(errors).toEqual([]);
    expect(messages).toEqual([
      m('s', 1),
      m('s', 2),
      m('s', 3),
      {
        version: '1.0',
        updateDataModel: { surfaceId: 's', path: '/', value: { total: 9 } },
      },
    ]);
  });

  it('nothing from a failed call, or one that is not complete', () => {
    const content = [resource(JSON.stringify([m('s', 1)]))];
    expect(
      a2uiMessagesFromToolResult({ content, isError: true }).messages,
    ).toEqual([]);
    expect(
      a2uiMessagesFromToolResult({ content, resultType: 'input_required' })
        .messages,
    ).toEqual([]);
    expect(
      a2uiMessagesFromToolResult({ content, resultType: 'complete' }).messages,
    ).toHaveLength(1);
  });

  it('a block that is not JSON is an error, and none of it is applied; its neighbours are', () => {
    const { messages, errors } = a2uiMessagesFromToolResult({
      content: [
        resource('[{"version":"1.0",'),
        resource(JSON.stringify([m('s', 2)])),
      ],
    });
    expect(messages).toEqual([m('s', 2)]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/not JSON/);
  });

  it('skips resources meant for the model only', () => {
    const { messages } = a2uiMessagesFromToolResult({
      content: [
        resource(JSON.stringify([m('s', 1)]), ['assistant']),
        resource(JSON.stringify([m('s', 2)]), ['user', 'assistant']),
      ],
    });
    expect(messages).toEqual([m('s', 2)]);
  });

  it('structuredContent needs a surface to bind to, and yields to an explicit update', () => {
    const explicit = a2uiMessagesFromToolResult({
      content: [],
      structuredContent: { a: 1 },
      _meta: { [A2UI_MCP_EXTENSION]: { structuredContentSurfaceId: 'named' } },
    });
    expect(explicit.messages).toEqual([
      {
        version: '1.0',
        updateDataModel: { surfaceId: 'named', path: '/', value: { a: 1 } },
      },
    ]);
    // Not named, not bound — even when the result is about one surface. An action's answer that
    // redraws a form and returns structuredContent for the model must not replace the form's data.
    expect(
      a2uiMessagesFromToolResult({
        content: [resource(JSON.stringify([m('s', 1)]))],
        structuredContent: { orderId: 7 },
      }).messages,
    ).toEqual([m('s', 1)]);
    const named = { [A2UI_MCP_EXTENSION]: { structuredContentSurfaceId: 's' } };
    // the call already updates the surface's data: structuredContent is not applied over it
    const updated = {
      version: '1.0',
      updateDataModel: { surfaceId: 's', value: { b: 2 } },
    };
    expect(
      a2uiMessagesFromToolResult({
        content: [resource(JSON.stringify([m('s', 1), updated]))],
        structuredContent: { a: 1 },
        _meta: named,
      }).messages,
    ).toEqual([m('s', 1), updated]);
    const created = {
      version: '1.0',
      createSurface: { surfaceId: 's', catalogId: 'x', dataModel: { b: 2 } },
    };
    expect(
      a2uiMessagesFromToolResult({
        content: [resource(JSON.stringify([created]))],
        structuredContent: { a: 1 },
        _meta: named,
      }).messages,
    ).toEqual([created]);
  });

  it('reads the media type with parameters and in any case', () => {
    const block = (mimeType: string) => ({
      type: 'resource',
      resource: {
        uri: 'a2ui://x',
        mimeType,
        text: JSON.stringify([m('s', 1)]),
      },
    });
    expect(
      a2uiMessagesFromToolResult({
        content: [
          block('application/a2ui+json; charset=utf-8'),
          block('Application/A2UI+JSON'),
          block('application/json+a2ui'),
        ],
      }).messages,
    ).toHaveLength(2);
  });

  it('stops reading at its limits: characters across resources, and refused blocks', () => {
    const big = resource(JSON.stringify([m('s', 1)]) + ' '.repeat(9_000_000));
    const capped = a2uiMessagesFromToolResult({ content: [big, big, big] });
    expect(capped.messages).toHaveLength(1);
    expect(capped.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/the rest is not read/),
    ]);
    const refused = a2uiMessagesFromToolResult({
      content: Array.from({ length: 500 }, () => resource('{')),
    });
    expect(refused.errors.length).toBeLessThanOrEqual(101);
  });

  it('a malformed _meta list and an oversized resource are errors', () => {
    expect(
      a2uiMessagesFromToolResult({
        content: [],
        _meta: { [A2UI_MCP_EXTENSION]: { messages: 'no' } },
      }).errors,
    ).toHaveLength(1);
    expect(
      a2uiMessagesFromToolResult({
        content: [resource(' '.repeat(16_000_001))],
      }).errors[0]!.message,
    ).toMatch(/more than/);
  });
});

describe('the reserved tools', () => {
  const capabilities = caps(A2UI_BASIC_CATALOG_ID);
  const messages: A2uiRendererMessage[] = [
    {
      version: '1.0',
      action: {
        name: 'book',
        surfaceId: 'trip',
        sourceComponentId: 'go',
        timestamp: '2026-12-07T12:00:00.000Z',
        context: { seat: '4A' },
      },
    },
    {
      version: '1.0',
      error: { code: 'EXPRESSION_ERROR', message: 'bad', surfaceId: 'trip' },
    },
    {
      version: '1.0',
      callAgentFunction: {
        surfaceId: 'trip',
        functionCallId: 'f1',
        callFunction: { '@call': 'quote', args: { seat: '4A' } },
      },
    },
    {
      version: '1.0',
      rendererFunctionResponse: { functionCallId: 'r1', value: 3 },
    },
  ];

  it('each renderer message becomes its tool, and comes back as itself', () => {
    const names = messages.map((message) => {
      const call = a2uiToolCall(message, {
        capabilities,
        dataModels: { trip: { seat: '4A' } },
      });
      const decoded = a2uiMessageFromToolCall(call);
      expect(decoded).toMatchObject({ ok: true, message });
      if (decoded?.ok) {
        expect(decoded.capabilities.rendererCapabilities).toEqual(capabilities);
        expect(decoded.dataModels).toEqual({ trip: { seat: '4A' } });
      }
      // arguments are the message's inner object, without a version
      expect(call.arguments).not.toHaveProperty('version');
      return call.name;
    });
    expect(names).toEqual([
      'a2ui_action',
      'a2ui_error',
      'a2ui_call_function',
      'a2ui_function_response',
    ]);
  });

  it('declares A2UI under legacy a2ui, never as a partial 2026 client-capabilities value', () => {
    // an SDK client merges _meta one level deep: a partial value would replace all it declares
    const call = a2uiToolCall(messages[0]!, { capabilities });
    expect(call._meta).toEqual({
      a2ui: { rendererCapabilities: capabilities },
    });
    // given the client's own, the 2026 key is those with A2UI added
    const own = { elicitation: {}, extensions: { 'acme/x': {} } };
    expect(
      a2uiToolCall(messages[0]!, { capabilities, clientCapabilities: own })
        ._meta?.[CAPS],
    ).toEqual({
      elicitation: {},
      extensions: {
        'acme/x': {},
        [A2UI_MCP_EXTENSION]: { rendererCapabilities: capabilities },
      },
    });
    expect(a2uiClientCapabilities(capabilities)).toEqual({
      extensions: {
        [A2UI_MCP_EXTENSION]: { rendererCapabilities: capabilities },
      },
    });
    // the client's own extensions survive: an MCP Apps host stays one
    expect(
      a2uiClientCapabilities(capabilities, {
        elicitation: {},
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } },
      }),
    ).toEqual({
      elicitation: {},
      extensions: {
        'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] },
        [A2UI_MCP_EXTENSION]: { rendererCapabilities: capabilities },
      },
    });
    const withModel = a2uiToolCall(messages[0]!, {
      capabilities,
      dataModels: { trip: { a: 1 } },
    });
    expect(withModel._meta?.[A2UI_MCP_DATA_MODEL]).toEqual({
      version: '1.0',
      surfaces: { trip: { a: 1 } },
    });
    expect(a2uiMessageFromToolCall(call)?.ok).toBe(true);
  });

  it('accepts an MCP Apps host proxying an A2UI view, as the extension says it should', () => {
    const args = (a2uiToolCall(messages[0]!, { capabilities }).arguments ??
      {}) as object;
    expect(
      a2uiMessageFromToolCall({
        name: 'a2ui_action',
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          [CAPS]: { extensions: { 'io.modelcontextprotocol/ui': {} } },
        },
      })?.ok,
    ).toBe(true);
  });

  it('a resource uri must be an a2ui:// uri', () => {
    expect(() =>
      a2uiToolResult({ text: 't', messages: [{}], uri: 'https://x.example/a' }),
    ).toThrow(TypeError);
  });

  it('refuses a call that does not declare A2UI: -32021 on 2026-07-28, -32602 before', () => {
    const args = (a2uiToolCall(messages[0]!, { capabilities }).arguments ??
      {}) as object;
    expect(
      a2uiMessageFromToolCall({
        name: 'a2ui_action',
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          [CAPS]: {},
        },
      }),
    ).toEqual({
      ok: false,
      error: {
        code: -32021,
        message: 'Missing required client capability',
        data: {
          requiredCapabilities: { extensions: { [A2UI_MCP_EXTENSION]: {} } },
        },
      },
    });
    expect(
      a2uiMessageFromToolCall({ name: 'a2ui_action', arguments: args }),
    ).toMatchObject({
      ok: false,
      error: { code: -32602 },
    });
    // a legacy session's initialize counts
    expect(
      a2uiMessageFromToolCall(
        { name: 'a2ui_action', arguments: args },
        {
          initialize: {
            capabilities: { a2ui: { rendererCapabilities: capabilities } },
          },
        },
      )?.ok,
    ).toBe(true);
  });

  it('reads the reserved keys from an SDK envelope as if they were still in _meta', () => {
    // the official server SDK moves io.modelcontextprotocol/* out of params._meta
    const args = (a2uiToolCall(messages[0]!, { capabilities }).arguments ??
      {}) as object;
    const stripped = { name: 'a2ui_action', arguments: args, _meta: {} };
    expect(
      a2uiMessageFromToolCall(stripped, {
        envelope: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          [CAPS]: {},
        },
      }),
    ).toMatchObject({ ok: false, error: { code: -32021 } });
    const envelope = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      [CAPS]: {
        extensions: {
          [A2UI_MCP_EXTENSION]: { rendererCapabilities: capabilities },
        },
      },
    };
    expect(a2uiMessageFromToolCall(stripped, { envelope })).toMatchObject({
      ok: true,
    });
    expect(
      mcpRendererCapabilities({ _meta: {} }, { envelope }).rendererCapabilities,
    ).toEqual(capabilities);
    // a legacy request's version is not a 2026 one
    expect(
      a2uiMessageFromToolCall(stripped, {
        envelope: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
      }),
    ).toMatchObject({ ok: false, error: { code: -32602 } });
  });

  it('refuses arguments missing a required field', () => {
    const meta = a2uiToolCall(messages[0]!, { capabilities })._meta;
    for (const [name, args] of [
      [
        'a2ui_action',
        { name: 'x', surfaceId: 's', sourceComponentId: 'c', timestamp: 't' },
      ],
      ['a2ui_error', { code: 'X' }],
      [
        'a2ui_call_function',
        { surfaceId: 's', functionCallId: 'f', callFunction: {} },
      ],
      ['a2ui_function_response', {}],
      ['a2ui_action', 'not an object'],
    ] as const)
      expect(
        a2uiMessageFromToolCall({ name, arguments: args, _meta: meta }),
      ).toMatchObject({
        ok: false,
        error: { code: -32602 },
      });
  });

  it('is not about other tools', () => {
    expect(a2uiMessageFromToolCall({ name: 'book', arguments: {} })).toBeNull();
    expect(a2uiMessageFromToolCall(null)).toBeNull();
  });

  it('lists the four as app-only, requiring what the extension requires', () => {
    expect(A2UI_RESERVED_TOOLS.map((tool) => tool.name)).toEqual(
      Object.values(A2UI_TOOL_NAMES),
    );
    for (const tool of A2UI_RESERVED_TOOLS) {
      expect(tool._meta[A2UI_MCP_EXTENSION].visibility).toEqual(['app']);
      expect(tool._meta.ui.visibility).toEqual(['app']);
    }
    expect(A2UI_RESERVED_TOOLS[0].inputSchema.required).toEqual([
      'name',
      'surfaceId',
      'sourceComponentId',
      'timestamp',
      'context',
    ]);
  });

  it('a result with no A2UI is just text', () => {
    expect(a2uiToolResult({ text: 'ok' })).toEqual({
      content: [{ type: 'text', text: 'ok' }],
    });
  });

  it('a tool result names the surface its structuredContent is for, and a client binds it there', () => {
    for (const carry of ['resource', 'meta'] as const) {
      const result = a2uiToolResult({
        text: 't',
        carry,
        messages: [
          { version: '1.0', createSurface: { surfaceId: 'order', catalogId: A2UI_BASIC_CATALOG_ID } },
        ],
        structuredContent: { total: 3 },
        structuredContentSurfaceId: 'order',
      });
      expect(result._meta?.[A2UI_MCP_EXTENSION]).toMatchObject({ structuredContentSurfaceId: 'order' });
      expect(a2uiMessagesFromToolResult(result).messages.at(-1)).toEqual({
        version: '1.0',
        updateDataModel: { surfaceId: 'order', path: '/', value: { total: 3 } },
      });
    }
  });

  it('structuredContent binds to the surface the tool names when the result does not, the result’s own first', () => {
    const tool = { name: 'show_order', inputSchema: { type: 'object' }, _meta: { [A2UI_MCP_EXTENSION]: { structuredContentSurfaceId: 'order' } } };
    const create = { version: '1.0', createSurface: { surfaceId: 'order', catalogId: A2UI_BASIC_CATALOG_ID } };
    const bare = a2uiToolResult({ text: 't', messages: [create], structuredContent: { total: 3 } });
    expect(a2uiMessagesFromToolResult(bare).messages).toEqual([create]);
    expect(a2uiMessagesFromToolResult(bare, tool).messages.at(-1)).toEqual({
      version: '1.0',
      updateDataModel: { surfaceId: 'order', path: '/', value: { total: 3 } },
    });
    const named = a2uiToolResult({
      text: 't',
      messages: [create, { ...create, createSurface: { ...create.createSurface, surfaceId: 'receipt' } }],
      structuredContent: { total: 3 },
      structuredContentSurfaceId: 'receipt',
    });
    expect(a2uiMessagesFromToolResult(named, tool).messages.at(-1)).toMatchObject({
      updateDataModel: { surfaceId: 'receipt' },
    });
  });
});
