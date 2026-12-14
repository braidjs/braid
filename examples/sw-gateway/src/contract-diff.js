// A page built against v1 of the billing app's invoice contract. It names that version on each
// request; the worker fetches the contract and migrates the payload, and reports what the
// migration lost or guessed in headers. Nothing here interprets a contract: `diffPayloads` only
// lays out two JSON values side by side, using the paths the worker reported.
import { diffPayloads } from '@braidlabs/studio';
import { controlled } from './controlled.js';

const API = '/__braid/frag/billing/api';

/** The worker's paths headers: percent-encoded paths, comma-separated. */
function paths(response, name) {
  const value = response.headers.get(name);
  return value
    ? value.split(',').map((part) => decodeURIComponent(part.trim()))
    : [];
}

/**
 * Asks for `path` twice: once as the billing app sent it, and once at the version this page was
 * built for. The worker answers the second one.
 */
async function compare(path, accept) {
  const [sent, received] = await Promise.all([
    fetch(`${API}${path}`),
    fetch(`${API}${path}`, { headers: { 'skew-accept-contract': accept } }),
  ]);
  return {
    before: await sent.json(),
    after: await received.json(),
    sentContract: sent.headers.get('skew-contract'),
    receivedContract: received.headers.get('skew-contract'),
    error: received.headers.get('skew-contract-error'),
    lossyPaths: paths(received, 'skew-lossy-paths'),
    derivedPaths: paths(received, 'skew-derived-paths'),
  };
}

const version = (header) => header?.match(/v=(\d+)/)?.[1] ?? '?';

function render(section, title, result) {
  const { lines, stats } = diffPayloads(result.before, result.after, {
    lossyPaths: result.lossyPaths,
    derivedPaths: result.derivedPaths,
  });
  const heading = document.createElement('h2');
  heading.textContent = `${title}: v${version(result.sentContract)} → v${version(result.receivedContract)}`;
  const summary = document.createElement('p');
  summary.className = 'summary';
  summary.textContent = result.error
    ? `not migrated: ${result.error}`
    : `+${stats.added} −${stats.removed} · ${stats.lost} lost · ${stats.derived} guessed`;
  const pre = document.createElement('pre');
  for (const line of lines) {
    const row = document.createElement('span');
    row.className = `row ${line.kind}`;
    row.dataset.path = line.path;
    if (line.tag) row.dataset.tag = line.tag;
    const gutter = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' ';
    row.textContent = `${gutter} ${'  '.repeat(line.indent)}${line.text}`;
    if (line.tag) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = line.tag === 'lost' ? 'lost' : 'guessed';
      row.append(' ', badge);
    }
    pre.append(row, '\n');
  }
  section.append(heading, summary, pre);
  section.dataset.ready = 'true';
}

await controlled();
// a v1 page reading today's v2 invoice: the worker takes it down
render(
  document.getElementById('downgrade'),
  'Today’s invoice, as this v1 page receives it',
  await compare('/invoice', 'invoice; v=1'),
);
// a v2 reader of an archived v1 record: the worker takes it up, and says what it had to guess
render(
  document.getElementById('upgrade'),
  'An archived invoice, read at v2',
  await compare('/invoice-archived', 'invoice; v=2'),
);
