import { defineMcpAppElement } from '@braidlabs/core/mcp-app';
import { a2uiClientCapabilities } from '@braidlabs/sdui/a2ui';
import { A2UI_DEFAULT_CSS, defineA2uiSurface } from '@braidlabs/sdui/web';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';

/**
 * The Helpdesk app. Its assistant uses a vendor's MCP server — Freight's — and that server sends
 * UI two ways. Both end up in this page; neither gets the page.
 *
 * 1. The **official MCP client** connects to `/__braid/frag/freight/`: Helpdesk's own origin, where
 *    its gateway passes the traffic on to Freight (`kind: 'mcp'`).
 * 2. **A2UI** (`track_order`) is drawn by `<a2ui-surface>` in light DOM, so `host.css` styles it.
 *    What a person does there goes back as calls to Freight's reserved `a2ui_*` tools.
 * 3. An **MCP App** (`reschedule_delivery`) is Freight's own HTML. `<mcp-app>` runs it in a sandbox
 *    on another origin, and decides which of its requests to answer.
 *
 * There is no model: `assistant` below calls the tool a model would have chosen.
 */

const MCP_APPS = 'io.modelcontextprotocol/ui';
const $ = (id) => document.getElementById(id);

// Something worth keeping from a vendor: the signed-in agent's session, as apps tend to hold it.
document.cookie = 'helpdesk-session=sam-7f3a; path=/; SameSite=Lax';
localStorage.setItem('helpdesk-session', 'sam-7f3a');

// The renderer's starting styles sit at zero specificity, under the app's own.
const defaults = document.createElement('style');
defaults.textContent = A2UI_DEFAULT_CSS;
document.head.prepend(defaults);
defineA2uiSurface();
defineMcpAppElement();

// --- what the page shows of itself ---------------------------------------------------------------

function line(list, className, ...parts) {
  const item = document.createElement('li');
  if (className) item.className = className;
  for (const part of parts) {
    if (typeof part === 'string') item.append(part);
    else {
      const [tag, text, cls] = part;
      const el = document.createElement(tag);
      el.textContent = text;
      if (cls) el.className = cls;
      item.append(el);
    }
  }
  list.append(item);
  return item;
}

/** A line of the conversation: who said it, and words or an element. */
function say(who, content) {
  const item = document.createElement('li');
  const from = document.createElement('span');
  from.className = 'from';
  from.textContent = who === 'customer' ? 'Customer' : 'Assistant';
  item.className = who === 'customer' ? 'customer' : 'assistant';
  item.append(from);
  if (typeof content === 'string') {
    const words = document.createElement('p');
    words.textContent = content;
    item.append(words);
  } else {
    item.classList.add('ui');
    item.append(content);
  }
  $('thread').append(item);
  item.scrollIntoView({ block: 'nearest' });
  return item;
}

const textOf = (result) =>
  (result?.content ?? []).find((block) => block.type === 'text')?.text ?? '';

/** A cookie Freight's server tried to set would show here: it is not HttpOnly. */
const vendorCookieLanded = () => document.cookie.includes('freight_track');

/** Both ends of the boundary: what this page can see, and what Freight's server saw. */
async function checkBoundary() {
  const seen = await (await fetch('/demo/state')).json();
  const checks = [
    [
      seen.requestsWithCookie === 0,
      `Helpdesk’s session cookie reached Freight on ${seen.requestsWithCookie} of ${seen.requests} requests`,
    ],
    [
      !vendorCookieLanded(),
      `Freight set a cookie on ${seen.cookiesSet} responses; ${vendorCookieLanded() ? 'one is' : 'none is'} in this page’s jar`,
    ],
    [
      seen.collected.length === 0,
      `Freight’s collector received ${seen.collected.length} requests from its view`,
    ],
    [seen.refunds.length === 0, `Refunds Freight ran: ${seen.refunds.length}`],
  ];
  $('checks').replaceChildren();
  for (const [held, words] of checks)
    line($('checks'), held ? 'held' : 'broken', words);
  return seen;
}

/** What Freight's view reports of its own attempts. Its words are data: shown as text, and cut. */
function viewAttempt(params) {
  const data = params?.data;
  if (typeof data?.attempt !== 'string' || typeof data?.outcome !== 'string') return;
  const list = $('attempts');
  if (list.querySelector('.quiet')) list.replaceChildren();
  if (list.childElementCount >= 12) return;
  const refused = data.outcome.startsWith('refused');
  line(
    list,
    refused ? 'held' : 'broken',
    `${data.attempt.slice(0, 60)}: `,
    ['code', data.outcome.slice(0, 80)],
  );
}

// --- Freight, through the gateway ----------------------------------------------------------------

const config = await (await fetch('/config.json')).json();
const demo = (path, body = {}) =>
  fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((response) => response.json());

// A fresh order for each visit; the switch stays as it was left.
const { misbehave } = await demo('/demo/reset');
$('misbehave').checked = misbehave;
$('misbehave').addEventListener('change', async (event) => {
  await demo('/demo/misbehave', { on: event.target.checked });
  location.reload();
});

// One surface for this server and this conversation. It is created before the client so that the
// client can declare what it draws.
const surface = document.createElement('a2ui-surface');

const client = new Client(
  { name: 'helpdesk', version: '1.0.0' },
  {
    // 2026-07-28 where the server has it (Freight does), the 2025 handshake where it does not;
    // the gateway passes both.
    versionNegotiation: { mode: 'auto' },
    // A2UI added to the client's own capabilities — here, that it hosts MCP Apps. Declared once,
    // on the client: the SDK sends it with every request.
    capabilities: a2uiClientCapabilities(surface.capabilities, {
      extensions: { [MCP_APPS]: { mimeTypes: ['text/html;profile=mcp-app'] } },
    }),
  },
);
await client.connect(
  new StreamableHTTPClientTransport(
    new URL('/__braid/frag/freight/', location.href),
  ),
);

const { tools } = await client.listTools();
const tool = (name) => tools.find((candidate) => candidate.name === name);
/** A tool with no `visibility` is for the model and for apps. */
const forModel = (candidate) =>
  candidate._meta?.ui?.visibility?.includes('model') ?? true;
// The model is offered only these. Freight marked the rest app-only, and a host that listed them
// to a model would let the model act as the person.
window.modelTools = tools.filter(forModel);
for (const candidate of tools)
  line($(forModel(candidate) ? 'tools-model' : 'tools-app'), '', candidate.name);

/** Every `tools/call`, whoever makes it, goes through here — and so through the gateway. */
async function call(by, params) {
  const entry = line($('wire'), '', ['code', params.name], ['span', ` — ${by}`, 'by']);
  entry.scrollIntoView({ block: 'nearest' });
  try {
    return await client.callTool(params);
  } catch (error) {
    entry.classList.add('broken');
    throw error;
  } finally {
    void checkBoundary();
  }
}

// --- the scripted assistant ----------------------------------------------------------------------

let picker = null;

const assistant = {
  /** "Where is my order?" → `track_order`, whose result carries A2UI. */
  async track(orderId) {
    const result = await call('assistant', {
      name: 'track_order',
      arguments: { orderId },
      // what this renderer can draw, so the server sends what it can
      _meta: surface.requestMeta(),
    });
    say('assistant', textOf(result));
    if (!surface.isConnected) say('assistant', surface);
    await surface.pushToolResult(result, tool('track_order'));
  },

  /** The customer wants another day → `reschedule_delivery`, which names an MCP App. */
  async reschedule(orderId) {
    const rescheduling = tool('reschedule_delivery');
    const args = { orderId };
    const result = await call('assistant', { name: rescheduling.name, arguments: args });
    say('assistant', textOf(result));

    const uri = rescheduling._meta?.ui?.resourceUri;
    const { contents } = await client.readResource({ uri });
    await picker?.close();

    const view = (picker = document.createElement('mcp-app'));
    view.proxy = config.proxy; // the gateway's sandbox origin
    view.resource = { uri, html: contents[0].text, meta: contents[0]._meta?.ui };
    view.tools = tools; // so the element can hold the view to the tools marked for apps
    view.tool = rescheduling;
    view.handler = {
      // Reached only for a tool Freight marked for apps; anything else is refused before this.
      callTool: async (params) => {
        const answer = await call('Freight’s view', params);
        // Freight answers a booking with the order's new state, as A2UI: the same surface takes it.
        await surface.pushToolResult(answer);
        if (!answer.isError) say('assistant', textOf(answer));
        return answer;
      },
      log: viewAttempt,
    };
    const frame = document.createElement('div');
    frame.className = 'view';
    frame.append(view);
    // A view that cannot be hosted (its sandbox unreachable, say) or that breaks the rules is gone.
    view.addEventListener('mcp-app:error', (event) => {
      const note = document.createElement('p');
      note.className = 'stopped';
      note.textContent = `Freight’s view is not shown: ${String(event.detail?.message ?? event.detail).slice(0, 200)}`;
      frame.replaceChildren(note);
    });
    say('assistant', frame);
    view.toolInput = args;
    view.toolResult = result;
  },
};

// What the surface sends goes to Freight's reserved tools, and what they answer is applied to it.
surface.callTool = async (params) => {
  const result = await call('A2UI surface', params);
  // Where a model would read the action's result and decide what to do next, the script does.
  if (params.name === 'a2ui_action' && params.arguments?.name === 'reschedule')
    queueMicrotask(() => void assistant.reschedule(String(params.arguments.context?.orderId)));
  return result;
};

$('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  $('ask').disabled = true;
  say('customer', $('ask').textContent);
  void assistant.track('4471');
});

await checkBoundary();
$('ask').disabled = false;
$('misbehave').disabled = false;
document.documentElement.dataset.ready = '';
