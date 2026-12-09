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
 *    on another origin, and Helpdesk decides what it may call, reach and open.
 *
 * There is no model: `assistant` below calls the tool a model would have chosen. Everything
 * Freight sends is shown as Freight's, and written as text.
 */

const MCP_APPS = 'io.modelcontextprotocol/ui';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const $ = (id) => document.getElementById(id);

// Something worth keeping from a vendor: the signed-in agent's session, as apps tend to hold it.
document.cookie = 'helpdesk-session=sam-7f3a; path=/; SameSite=Lax';
localStorage.setItem('helpdesk-session', 'sam-7f3a');

// The renderer's starting styles sit at zero specificity, under the app's own.
const defaults = document.createElement('style');
defaults.textContent = A2UI_DEFAULT_CSS;
document.head.prepend(defaults);
// No link in Freight's surface leads to another site; media hosts are none by default.
defineA2uiSurface({ urlPolicy: { hosts: [] } });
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

/** A line of the conversation: whose it is, and words or an element. */
function say(from, content, className = 'tool') {
  const item = document.createElement('li');
  const label = document.createElement('span');
  label.className = 'from';
  label.textContent = from;
  item.className = className;
  item.append(label);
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

/** Something of Helpdesk's own went wrong: said in the conversation, not left in the console. */
function report(error) {
  const message = error instanceof Error ? error.message : String(error);
  say('Helpdesk', `That did not work: ${message.slice(0, 200)}`, 'failed');
}

const textOf = (result) =>
  (result?.content ?? []).find((block) => block.type === 'text')?.text ?? '';

/** A cookie Freight's server tried to set would show here: it is not HttpOnly. */
const vendorCookieLanded = () => document.cookie.includes('freight_track');

/** Links Freight's view has asked Helpdesk to open. None is opened. */
let linksAsked = 0;
let checking = 0;

/** Both ends of the boundary: what this page can see, and what Freight's server saw. */
async function checkBoundary() {
  const turn = ++checking;
  const seen = await (await fetch('/demo/state')).json();
  if (turn !== checking) return; // a later check is on its way: this one is already old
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
    [true, `Links Freight’s view asked Helpdesk to open: ${linksAsked}; opened: 0`],
  ];
  $('checks').replaceChildren();
  for (const [held, words] of checks)
    line($('checks'), held ? 'held' : 'broken', words);
}
const refreshBoundary = () => void checkBoundary().catch(() => undefined);

/**
 * What Freight's view says of its own attempts. Its words are data: shown as text, cut, and not
 * marked as held or broken — the list above is what was checked.
 */
function viewAttempt(params) {
  const data = params?.data;
  if (typeof data?.attempt !== 'string' || typeof data?.outcome !== 'string') return;
  const list = $('attempts');
  if (list.querySelector('.quiet')) list.replaceChildren();
  if (list.childElementCount >= 12) return;
  line(list, '', `${data.attempt.slice(0, 60)}: `, ['code', data.outcome.slice(0, 80)]);
  refreshBoundary();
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
$('misbehave').addEventListener('change', (event) => {
  demo('/demo/misbehave', { on: event.target.checked })
    .then(() => location.reload())
    .catch(report);
});

// One surface for this server and this conversation. It is created before the client so that the
// client can declare what it draws.
const surface = document.createElement('a2ui-surface');

const client = new Client(
  { name: 'helpdesk', version: '1.0.0' },
  {
    // 2026-07-28 where the server has it (Freight does), the 2025 handshake where it does not;
    // the gateway passes both. On 2026-07-28 the capabilities below go with every request, which
    // is how Freight knows, when its view books a slot, that this host can draw the order's change.
    versionNegotiation: { mode: 'auto' },
    // A2UI added to the client's own capabilities — here, that it hosts MCP Apps. Declared once,
    // on the client.
    capabilities: a2uiClientCapabilities(surface.capabilities, {
      extensions: { [MCP_APPS]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
    }),
  },
);
// The hosted demo gives each visitor a Freight of their own and names it here: the gateway keeps
// the page's cookies from the vendor, so the query string is how the vendor tells visitors apart.
const freightUrl = new URL('/__braid/frag/freight/', location.href);
if (typeof config.session === 'string') freightUrl.searchParams.set('s', config.session);
await client.connect(new StreamableHTTPClientTransport(freightUrl));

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
    refreshBoundary();
  }
}

// --- the scripted assistant ----------------------------------------------------------------------

/** The slot picker on screen, with its line of the conversation. One at a time. */
let picker = null;
let rescheduling = false;

const assistant = {
  /** "Where is my order?" → `track_order`, whose result carries A2UI. */
  async track(orderId) {
    const tracking = tool('track_order');
    const result = await call('assistant', {
      name: tracking.name,
      arguments: { orderId },
      // what this renderer can draw, so the server sends what it can
      _meta: surface.requestMeta(),
    });
    say('Freight · track_order', textOf(result));
    if (!surface.isConnected) say('Freight · A2UI, drawn by Helpdesk', surface);
    await surface.pushToolResult(result, tracking);
  },

  /** The customer wants another day → `reschedule_delivery`, which names an MCP App. */
  async reschedule(orderId) {
    if (rescheduling) return; // a second click while one is under way is not a second request
    rescheduling = true;
    try {
      if (picker) {
        await picker.view.close();
        picker.item.remove();
        picker = null;
      }
      const offering = tool('reschedule_delivery');
      const args = { orderId };
      const result = await call('assistant', { name: offering.name, arguments: args });
      say('Freight · reschedule_delivery', textOf(result));
      if (result.isError) return;

      // The tool names its view. It is read from Freight like anything else, and checked.
      const uri = offering._meta?.ui?.resourceUri;
      if (typeof uri !== 'string' || !uri.startsWith('ui://'))
        throw new Error('reschedule_delivery names no ui:// resource');
      const { contents } = await client.readResource({ uri });
      const [resource] = contents;
      if (resource?.mimeType !== MCP_APP_MIME_TYPE || typeof resource.text !== 'string')
        throw new Error(`${uri} is not an MCP App`);

      const view = document.createElement('mcp-app');
      view.proxy = config.proxy; // the gateway's sandbox origin
      // The resource's `_meta.ui` is what Freight asks for its view: hosts to reach, browser
      // features. <mcp-app> would build the view's policy as asked. Helpdesk has agreed to none
      // of it, so the ask is left out, and the view gets no network at all.
      view.resource = { uri, html: resource.text };
      // What the view may call: a tool Freight marked for apps, and that is on Helpdesk's list.
      // Visibility is Freight's word. The list is Helpdesk's — and it leaves out the `a2ui_*`
      // tools, which would let the view click the order's buttons as if it were the customer.
      view.tools = tools;
      view.allowedTools = ['book_slot'];
      view.tool = offering;
      view.handler = {
        callTool: async (params) => {
          const answer = await call('Freight’s view', params);
          if (!answer.isError) {
            say(`Freight · ${params.name}`, textOf(answer));
            // Freight answers a booking with the order's new state, as A2UI: the same surface
            // takes it. If drawing it fails, that is the page's trouble: the booking was made.
            surface.pushToolResult(answer).catch(report);
          }
          return answer;
        },
        // A link is a way out for data, in its address. This view has no need of one.
        openLink: () => {
          linksAsked += 1;
          refreshBoundary();
          throw new Error('Helpdesk opens no links for this view');
        },
        log: viewAttempt,
      };
      const frame = document.createElement('div');
      frame.className = 'view';
      frame.append(view);
      // A view that cannot be hosted (its sandbox unreachable, say) or breaks the rules is gone.
      view.addEventListener('mcp-app:error', (event) => {
        const note = document.createElement('p');
        note.className = 'stopped';
        note.textContent = `Freight’s view is not shown: ${String(event.detail?.message ?? event.detail).slice(0, 200)}`;
        frame.replaceChildren(note);
      });
      picker = { view, item: say('Freight · MCP App, in a sandbox', frame) };
      view.toolInput = args;
      view.toolResult = result;
    } finally {
      rescheduling = false;
    }
  },
};

// What the surface sends goes to Freight's reserved tools, and what they answer is applied to it.
surface.callTool = async (params) => {
  const result = await call('A2UI surface', params);
  // Where a model would read the action's result and decide what to do next, the script does.
  if (
    params.name === 'a2ui_action' &&
    params.arguments?.name === 'reschedule' &&
    !result.isError
  )
    assistant.reschedule(String(params.arguments.context?.orderId)).catch(report);
  return result;
};

$('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  $('ask').disabled = true;
  say('Customer', $('ask').textContent, 'customer');
  assistant.track('4471').catch((error) => {
    report(error);
    $('ask').disabled = false;
  });
});

await checkBoundary();
$('ask').disabled = false;
$('misbehave').disabled = false;
document.documentElement.dataset.ready = '';
