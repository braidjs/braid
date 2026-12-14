import { afterEach, describe, expect, it } from 'vitest';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SkewContractDocument } from '@braidlabs/contract';
import {
  createContractInterpreter,
  parsePathsHeader,
} from '@braidlabs/sdui/interpret';
import { createGateway, toFetchHandler } from './gateway.js';
import { toNodeMiddleware } from './node.js';

/**
 * Server-side contract interpretation: the gateway migrates a fragment's — or the app's — JSON to
 * the contract version the client was built for, so the client carries no interpreter.
 */

const FUND: SkewContractDocument = {
  skewContract: '1',
  name: 'portfolio-fund',
  current: 2,
  steps: [
    {
      from: 1,
      to: 2,
      description: 'rename name to fullName; add a liquidity tier',
      ops: [
        { rename: { from: 'name', to: 'fullName' } },
        { default: { path: 'liquidity.tier', value: 'daily' } },
      ],
    },
  ],
};
const SEMANTIC: SkewContractDocument = {
  ...FUND,
  steps: [
    { from: 1, to: 2, description: 'a semantic change', code: 'split-name' },
  ],
};
const V2 = { fullName: 'Growth Fund', liquidity: { tier: 'weekly' } };
const V2_BYTES = JSON.stringify(V2);

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise((done) => server.close(done))),
  );
});

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A fragment API that answers v2 and publishes its contract, and counts what it is asked for. */
async function fundApi(
  options: { doc?: SkewContractDocument; contractHeader?: string } = {},
) {
  const hits: string[] = [];
  const origin = await listen((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/.well-known/skew/contracts/portfolio-fund') {
      res.writeHead(200, {
        'content-type': 'application/json',
        etag: '"doc-1"',
      });
      res.end(JSON.stringify(options.doc ?? FUND));
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      'skew-contract':
        options.contractHeader ??
        '</.well-known/skew/contracts/portfolio-fund>; v=2',
      etag: '"fund-v2"',
    });
    res.end(V2_BYTES);
  });
  return { origin, hits };
}

/** The Node gateway — createGateway behind toNodeMiddleware — on a real server. */
async function nodeGateway(endpoint: string): Promise<string> {
  const gateway = createGateway({
    registry: [{ id: 'funds', endpoint }],
    contracts: createContractInterpreter(),
  });
  const middleware = toNodeMiddleware(gateway);
  return listen((req, res) =>
    middleware(req, res, () => {
      res.writeHead(404).end();
    }),
  );
}

const accepting = (version: number | null): RequestInit =>
  version === null
    ? {}
    : { headers: { 'skew-accept-contract': `portfolio-fund; v=${version}` } };

describe('contracts: the Node gateway interprets fragment payloads', () => {
  it('downgrades a v2 response to the v1 the client accepts, and reports the diff', async () => {
    const api = await fundApi();
    const gateway = await nodeGateway(api.origin);

    const response = await fetch(
      `${gateway}/__braid/frag/funds/api/fund`,
      accepting(1),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: 'Growth Fund' });
    expect(response.headers.get('skew-contract')).toBe(
      '</.well-known/skew/contracts/portfolio-fund>; v=1',
    );
    expect(response.headers.get('skew-downgraded-from')).toBe('2');
    expect(parsePathsHeader(response.headers.get('skew-lossy-paths'))).toEqual([
      'liquidity.tier',
    ]);
    expect(response.headers.get('vary')).toContain('skew-accept-contract');
    expect(response.headers.get('etag')).toMatch(/^W\/"fund-v2\.skew-[0-9a-f]+-v1"$/);
    // fetched from the fragment's own origin, by the gateway
    expect(api.hits).toContain('/.well-known/skew/contracts/portfolio-fund');
  });

  it('reports derived paths on an upgrade', async () => {
    const api = await fundApi({ contractHeader: 'portfolio-fund; v=1' });
    const gateway = await nodeGateway(api.origin);

    // the API answers with the v2 bytes but labels them v1: an upgrade of what it says it sent
    const response = await fetch(
      `${gateway}/__braid/frag/funds/api/fund`,
      accepting(2),
    );

    expect(response.headers.get('skew-upgraded-from')).toBe('1');
    expect(
      parsePathsHeader(response.headers.get('skew-derived-paths')),
    ).toEqual(['liquidity.tier']);
  });

  it('leaves the bytes untouched when the client names no contract', async () => {
    const api = await fundApi();
    const gateway = await nodeGateway(api.origin);

    const response = await fetch(
      `${gateway}/__braid/frag/funds/api/fund`,
      accepting(null),
    );

    expect(await response.text()).toBe(V2_BYTES);
    expect(response.headers.get('skew-contract')).toBe(
      '</.well-known/skew/contracts/portfolio-fund>; v=2',
    );
    expect(response.headers.get('skew-downgraded-from')).toBeNull();
    expect(response.headers.get('vary')).toContain('skew-accept-contract');
    expect(api.hits).not.toContain(
      '/.well-known/skew/contracts/portfolio-fund',
    );
  });

  it('passes the original through, with the reason, when a step cannot run downward', async () => {
    const api = await fundApi({ doc: SEMANTIC });
    const gateway = await nodeGateway(api.origin);

    const response = await fetch(
      `${gateway}/__braid/frag/funds/api/fund`,
      accepting(1),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(V2_BYTES);
    expect(response.headers.get('skew-contract-error')).toBe('gap');
  });

  it('never fetches a contract document from another origin than the upstream', async () => {
    const elsewhere = { hits: 0 };
    const other = await listen((_req, res) => {
      elsewhere.hits += 1;
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(FUND));
    });
    const api = await fundApi({
      contractHeader: `<${other}/.well-known/skew/contracts/portfolio-fund>; v=2`,
    });
    const gateway = await nodeGateway(api.origin);

    const response = await fetch(
      `${gateway}/__braid/frag/funds/api/fund`,
      accepting(1),
    );

    expect(response.headers.get('skew-contract-error')).toBe('cross-origin');
    expect(await response.text()).toBe(V2_BYTES);
    expect(elsewhere.hits).toBe(0);
  });

  it('is off without the option', async () => {
    const api = await fundApi();
    const gateway = createGateway({
      registry: [{ id: 'funds', endpoint: api.origin }],
    });

    const response = await gateway.handle(
      new Request(
        'https://host.example/__braid/frag/funds/api/fund',
        accepting(1),
      ),
    );

    expect(await response!.text()).toBe(V2_BYTES);
    expect(response!.headers.get('vary')).toBeNull();
  });
});

describe('contracts: where the document comes from', () => {
  /** A function endpoint, answering v2 in process: its response has no URL of its own. */
  const inProcess = (async () =>
    new Response(V2_BYTES, {
      headers: { 'content-type': 'application/json', 'skew-contract': '</.well-known/skew/contracts/portfolio-fund>; v=2' },
    })) as unknown as typeof fetch;

  it('never fetches from the origin the client put in the Host header', async () => {
    const fetched: string[] = [];
    const gateway = createGateway({
      registry: [{ id: 'funds', endpoint: inProcess }],
      contracts: createContractInterpreter({
        fetch: (async (input: RequestInfo | URL) => {
          fetched.push(String(input));
          return Response.json(FUND);
        }) as typeof fetch,
      }),
    });

    // what toNodeMiddleware builds from `Host: 10.0.0.5:8080`
    const response = await gateway.handle(new Request('http://10.0.0.5:8080/__braid/frag/funds/api/fund', accepting(1)));

    expect(fetched).toEqual([]);
    expect(response!.headers.get('skew-contract-error')).toBe('no-origin');
    expect(await response!.text()).toBe(V2_BYTES);
  });

  it('uses the documentOrigin the host configured for a function endpoint', async () => {
    const api = await fundApi();
    const gateway = createGateway({
      registry: [{ id: 'funds', endpoint: inProcess }],
      contracts: createContractInterpreter({ documentOrigin: api.origin }),
    });

    const response = await gateway.handle(new Request('http://attacker.example/__braid/frag/funds/api/fund', accepting(1)));

    expect(await response!.json()).toEqual({ name: 'Growth Fund' });
    expect(api.hits).toEqual(['/.well-known/skew/contracts/portfolio-fund']);
  });
});

describe('contracts: the app behind toFetchHandler', () => {
  it('interprets the responses the gateway passes through to the app', async () => {
    const api = await fundApi();
    const gateway = createGateway({
      registry: [],
      contracts: createContractInterpreter(),
    });
    // the app is a reverse proxy to the API: its responses carry the API's URL
    const handler = toFetchHandler(gateway, (request) =>
      fetch(`${api.origin}${new URL(request.url).pathname}`),
    );

    const response = await handler(
      new Request('https://host.example/api/fund', accepting(1)),
    );

    expect(await response.json()).toEqual({ name: 'Growth Fund' });
    expect(response.headers.get('skew-downgraded-from')).toBe('2');
  });
});
