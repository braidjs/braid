// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { A2UI_BASIC_CATALOG_ID } from '../a2ui/basic.js';
import {
  A2UI_MCP_DATA_MODEL,
  type McpToolCallParams,
  a2uiMessageFromToolCall,
  a2uiToolResult,
} from '../a2ui/mcp.js';
import type { A2uiRendererMessage } from '../a2ui/messages.js';
import {
  AGENT_CALL_LIMITS,
  type A2uiSurfaceElement,
  defineA2uiSurface,
} from './element.js';

beforeAll(async () => {
  defineA2uiSurface();
  // One draw before any test: a draw ends at DRAW_LIMITS.ms, and the first one in a cold jsdom on
  // a loaded machine (a whole-repo CI run) can take that long — leaving a surface half drawn.
  const warm = document.createElement('a2ui-surface') as A2uiSurfaceElement;
  document.body.append(warm);
  warm.push([
    {
      version: '1.0',
      createSurface: { surfaceId: 'warm', catalogId: A2UI_BASIC_CATALOG_ID },
    },
    {
      version: '1.0',
      updateComponents: {
        surfaceId: 'warm',
        components: [
          { id: 'root', component: 'Column', children: ['t', 'b'] },
          { id: 't', component: 'Text', text: { '@path': '/x' } },
          {
            id: 'b',
            component: 'Button',
            child: 'l',
            action: { event: { name: 'x' } },
          },
          { id: 'l', component: 'Text', text: 'x' },
        ],
      },
    },
  ]);
  await warm.settled();
  warm.remove();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const flush = async (element: A2uiSurfaceElement): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await element.settled();
  }
};

/**
 * An element on a fake MCP server: every `tools/call` is decoded as the server would decode it
 * and answered by `answer`. Calls the server refused are kept apart.
 */
function mount(
  answer: (
    message: A2uiRendererMessage,
    params: McpToolCallParams,
  ) => unknown = () => a2uiToolResult({ text: 'ok' }),
) {
  const element = document.createElement('a2ui-surface') as A2uiSurfaceElement;
  element.setAttribute('action-url', 'https://agent.example/actions');
  const calls: McpToolCallParams[] = [];
  const messages: A2uiRendererMessage[] = [];
  element.callTool = async (params) => {
    calls.push(params);
    const decoded = a2uiMessageFromToolCall(params);
    if (!decoded?.ok) throw new Error(`refused: ${JSON.stringify(decoded)}`);
    messages.push(decoded.message);
    return answer(decoded.message, params);
  };
  // the action-url is not used while callTool is set
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('action-url must not be fetched'))),
  );
  document.body.append(element);
  return { element, calls, messages };
}

const surface = (
  components: unknown[],
  extra: Record<string, unknown> = {},
): unknown[] => [
  {
    version: '1.0',
    createSurface: {
      surfaceId: 'trip',
      catalogId: A2UI_BASIC_CATALOG_ID,
      ...extra,
    },
  },
  { version: '1.0', updateComponents: { surfaceId: 'trip', components } },
];

const bookButton = (action: unknown) => [
  { id: 'root', component: 'Column', children: ['status', 'go'] },
  { id: 'status', component: 'Text', text: { '@path': '/status' } },
  { id: 'go', component: 'Button', child: 'go-label', action },
  { id: 'go-label', component: 'Text', text: 'Book' },
];

const click = (element: A2uiSurfaceElement) =>
  element.querySelector<HTMLButtonElement>('button')!.click();
const status = (element: A2uiSurfaceElement) =>
  element.querySelector('[data-a2ui-id="status"]')?.textContent;

describe('<a2ui-surface> over MCP', () => {
  it('draws a tool result; an action goes to a2ui_action, and what it returns is applied', async () => {
    const { element, calls, messages } = mount(() =>
      a2uiToolResult({
        text: 'Booked.',
        messages: [
          {
            version: '1.0',
            updateDataModel: {
              surfaceId: 'trip',
              path: '/status',
              value: 'Booked',
            },
          },
        ],
      }),
    );
    await element.pushToolResult(
      a2uiToolResult({
        text: 'A trip to Lisbon.',
        messages: surface(
          bookButton({
            event: { name: 'book', context: { seat: { '@path': '/seat' } } },
          }),
          { dataModel: { status: 'Open', seat: '4A' } },
        ),
      }),
    );
    await flush(element);
    expect(status(element)).toBe('Open');

    click(element);
    await flush(element);
    expect(calls.map((call) => call.name)).toEqual(['a2ui_action']);
    expect(messages[0]).toMatchObject({
      action: {
        name: 'book',
        surfaceId: 'trip',
        sourceComponentId: 'go',
        context: { seat: '4A' },
      },
    });
    expect(calls[0]!._meta?.['a2ui']).toEqual({
      rendererCapabilities: element.capabilities,
    });
    expect(status(element)).toBe('Booked');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('every call carries the data models of sendDataModel surfaces, and only theirs', async () => {
    const { element, calls } = mount();
    await element.pushToolResult(
      a2uiToolResult({
        text: 't',
        messages: [
          ...surface(bookButton({ event: { name: 'book', context: {} } }), {
            sendDataModel: true,
            dataModel: { status: 'Open' },
          }),
          {
            version: '1.0',
            createSurface: {
              surfaceId: 'private',
              catalogId: A2UI_BASIC_CATALOG_ID,
              dataModel: { secret: 1 },
            },
          },
        ],
      }),
    );
    await flush(element);
    click(element);
    await flush(element);
    expect(calls[0]!._meta?.[A2UI_MCP_DATA_MODEL]).toEqual({
      version: '1.0',
      surfaces: { trip: { status: 'Open' } },
    });
  });

  it('what an a2ui_error call returns is applied, but its refusals are not reported back', async () => {
    const { element, calls } = mount((message) =>
      'error' in message
        ? {
            content: [
              { type: 'text', text: 'noted' },
              {
                type: 'resource',
                resource: {
                  uri: 'a2ui://x',
                  mimeType: 'application/a2ui+json',
                  text: '[{"version":"1.0",',
                },
              },
            ],
          }
        : a2uiToolResult({ text: 'ok' }),
    );
    // a message the renderer refuses: reported as an a2ui_error, whose answer is itself refused
    element.push([
      {
        version: '1.0',
        updateComponents: { surfaceId: 'nowhere', components: [] },
      },
    ]);
    await flush(element);
    await flush(element);
    expect(calls.map((call) => call.name)).toEqual(['a2ui_error']);
  });

  it('a tool result that cannot be read is reported, and the rest of it applied', async () => {
    const { element, calls, messages } = mount();
    await element.pushToolResult({
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'a2ui://bad',
            mimeType: 'application/a2ui+json',
            text: '{',
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'a2ui://good',
            mimeType: 'application/a2ui+json',
            text: JSON.stringify(
              surface(bookButton({ event: { name: 'b', context: {} } }), {
                dataModel: { status: 'Open' },
              }),
            ),
          },
        },
      ],
    });
    await flush(element);
    expect(status(element)).toBe('Open');
    expect(calls.map((call) => call.name)).toEqual(['a2ui_error']);
    expect(messages[0]).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  });
});

describe('callAgentFunction', () => {
  const quote = {
    functionCall: { '@call': 'quote', args: { seat: { '@path': '/seat' } } },
  };
  const answered = (message: A2uiRendererMessage) =>
    'callAgentFunction' in message
      ? a2uiToolResult({
          text: 'quoted',
          messages: [
            {
              version: '1.0',
              agentFunctionResponse: {
                functionCallId: message.callAgentFunction.functionCallId,
                value: 99,
              },
            },
          ],
        })
      : a2uiToolResult({ text: 'ok' });

  async function ready(answer: Parameters<typeof mount>[0]) {
    const mounted = mount(answer);
    await mounted.element.pushToolResult(
      a2uiToolResult({
        text: 't',
        messages: surface(bookButton(quote), {
          dataModel: { status: 'Open', seat: '4A' },
        }),
      }),
    );
    await flush(mounted.element);
    return mounted;
  }

  it('a gesture calling a function the renderer lacks asks the agent, with its arguments resolved', async () => {
    const { element, calls, messages } = await ready(answered);
    click(element);
    await flush(element);
    expect(calls.map((call) => call.name)).toEqual(['a2ui_call_function']);
    expect(messages[0]).toMatchObject({
      callAgentFunction: {
        surfaceId: 'trip',
        callFunction: { '@call': 'quote', args: { seat: '4A' } },
      },
    });
    // answered: nothing more is said
    await flush(element);
    expect(calls).toHaveLength(1);
  });

  it('an answer without its agentFunctionResponse, a failed call, or an isError result is reported with the call id', async () => {
    for (const [answer, reason] of [
      [
        () => a2uiToolResult({ text: 'forgot' }),
        /answered without an agentFunctionResponse/,
      ],
      [() => Promise.reject(new Error('offline')), /could not be asked/],
      [
        () => ({ content: [{ type: 'text', text: 'boom' }], isError: true }),
        /could not be asked/,
      ],
    ] as const) {
      const { element, calls, messages } = await ready((message) =>
        'callAgentFunction' in message
          ? answer()
          : a2uiToolResult({ text: 'ok' }),
      );
      click(element);
      await flush(element);
      const id = (
        messages[0] as { callAgentFunction: { functionCallId: string } }
      ).callAgentFunction.functionCallId;
      expect(calls.map((call) => call.name)).toEqual([
        'a2ui_call_function',
        'a2ui_error',
      ]);
      expect(messages[1]).toMatchObject({
        error: {
          code: 'EXECUTION_ERROR',
          functionCallId: id,
          message: expect.stringMatching(reason),
        },
      });
      // exactly one of surfaceId and functionCallId, as the extension requires of a generic error
      expect((messages[1] as { error: object }).error).not.toHaveProperty(
        'surfaceId',
      );
      element.remove();
    }
  });

  it('an agentFunctionResponse for a call never made is dropped', async () => {
    const { element, calls } = await ready(answered);
    element.push([
      {
        version: '1.0',
        agentFunctionResponse: { functionCallId: 'forged', value: 1 },
      },
    ]);
    await flush(element);
    expect(calls).toEqual([]);
    expect(status(element)).toBe('Open');
  });

  it('a binding to a function the renderer lacks still fails: only a gesture asks the agent', async () => {
    const { element, calls, messages } = mount();
    await element.pushToolResult(
      a2uiToolResult({
        text: 't',
        messages: surface([
          { id: 'root', component: 'Text', text: { '@call': 'quote' } },
        ]),
      }),
    );
    await flush(element);
    expect(calls.map((call) => call.name)).toEqual(['a2ui_error']);
    expect(messages[0]).toMatchObject({
      error: {
        code: 'EXPRESSION_ERROR',
        message: expect.stringMatching(/not a function this renderer has/),
      },
    });
  });

  it('without MCP it is a message like any other; past the pending limit a gesture is refused', async () => {
    const element = document.createElement(
      'a2ui-surface',
    ) as A2uiSurfaceElement;
    const sent: A2uiRendererMessage[] = [];
    // a host that handles the calls itself, and never answers them
    element.addEventListener('a2ui:message', (event) => {
      sent.push((event as CustomEvent).detail);
      event.preventDefault();
    });
    document.body.append(element);
    element.push(
      surface(bookButton(quote), { dataModel: { status: 'Open', seat: '4A' } }),
    );
    await flush(element);
    for (let i = 0; i <= AGENT_CALL_LIMITS.pending; i++) click(element);
    await flush(element);
    expect(sent.filter((m) => 'callAgentFunction' in m)).toHaveLength(
      AGENT_CALL_LIMITS.pending,
    );
    expect(sent.at(-1)).toMatchObject({
      error: {
        code: 'EXPRESSION_ERROR',
        message: expect.stringMatching(/waiting on the agent/),
      },
    });
  });
});
