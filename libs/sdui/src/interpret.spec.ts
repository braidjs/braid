import { resolve } from 'node:path';
import { build } from 'esbuild';
import {
  type SkewContractDocument,
  contractFingerprint,
} from '@braidlabs/contract';
import { migrate } from './lib/migrate.js';
import {
  SKEW_ACCEPT_CONTRACT_HEADER,
  acceptedVersion,
  createContractInterpreter,
  formatPathsHeader,
  interpretPayload,
  parsePathsHeader,
} from './interpret.js';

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

/** A step the interpreter cannot run without an implementation it does not have. */
const SEMANTIC: SkewContractDocument = {
  skewContract: '1',
  name: 'portfolio-fund',
  current: 2,
  steps: [{ from: 1, to: 2, description: 'semantic', code: 'split-name' }],
};

const V2 = { fullName: 'Growth Fund', liquidity: { tier: 'weekly' } };
const ORIGIN = 'https://api.example.test';
const DOC_URL = `${ORIGIN}/.well-known/skew/contracts/portfolio-fund`;

interface Served {
  readonly fetch: typeof fetch;
  readonly calls: { url: string; init?: RequestInit }[];
}

function serving(doc: SkewContractDocument | null): Served {
  const calls: Served['calls'] = [];
  return {
    calls,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (!doc) return new Response('gone', { status: 404 });
      return Response.json(doc, { headers: { etag: '"doc-1"' } });
    }) as typeof fetch,
  };
}

function upstream(
  body: unknown,
  headers: Record<string, string> = {},
  url = `${ORIGIN}/api/funds/1`,
): Response {
  const response = new Response(
    typeof body === 'string' ? body : JSON.stringify(body),
    {
      headers: {
        'content-type': 'application/json',
        'skew-contract': '</.well-known/skew/contracts/portfolio-fund>; v=2',
        ...headers,
      },
    },
  );
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

const accepting = (value: string | null): Request =>
  new Request(
    `${ORIGIN}/api/funds/1`,
    value ? { headers: { [SKEW_ACCEPT_CONTRACT_HEADER]: value } } : {},
  );

describe('interpretPayload', () => {
  it('is migrate(): the same value, lossy paths and derived paths', () => {
    const viaEntry = interpretPayload(FUND, V2, 2, 1);
    expect(viaEntry).toEqual(migrate(FUND, V2, 2, 1));
    expect(viaEntry).toMatchObject({
      ok: true,
      value: { name: 'Growth Fund' },
      lossyPaths: ['liquidity.tier'],
    });
  });

  it('reports a gap as migrate() does', () => {
    expect(interpretPayload(SEMANTIC, V2, 2, 1)).toEqual(
      migrate(SEMANTIC, V2, 2, 1),
    );
    expect(interpretPayload(SEMANTIC, V2, 2, 1)).toMatchObject({
      ok: false,
      reason: 'gap',
    });
  });
});

describe('the @braidlabs/sdui/interpret entry', () => {
  it('bundles only the interpreter, none of the rest of sdui', async () => {
    const result = await build({
      entryPoints: [resolve(import.meta.dirname, 'interpret.ts')],
      bundle: true,
      write: false,
      metafile: true,
      format: 'esm',
      platform: 'neutral',
      logLevel: 'silent',
      external: ['@braidlabs/*'],
    });
    const sduiModules = Object.keys(result.metafile.inputs)
      .map((input) => input.replace(/\\/g, '/'))
      .map((input) =>
        input.slice(input.indexOf('libs/sdui/src/') + 'libs/sdui/src/'.length),
      )
      .sort();
    expect(sduiModules).toEqual([
      'interpret.ts',
      'lib/dynamic.ts',
      'lib/internal.ts',
      'lib/migrate.ts',
      'lib/paths.ts',
    ]);
  });
});

describe('createContractInterpreter', () => {
  it('downgrades a v2 response to the v1 the request accepts, and reports the diff', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2, {
        etag: '"v2-1"',
        'content-length': '999',
        'content-encoding': 'gzip',
      }),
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
    expect(response.headers.get('vary')).toBe('skew-accept-contract');
    // a validator of its own: the upstream never matches it, and it moves with the document
    expect(response.headers.get('etag')).toBe(
      `W/"v2-1.skew-${contractFingerprint(FUND)}-v1"`,
    );
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    );
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(served.calls.map((call) => call.url)).toEqual([DOC_URL]);
    expect(served.calls[0]?.init?.redirect).toBe('error');
  });

  it('upgrades too, with the guessed paths reported', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });
    const v1 = upstream(
      { name: 'Growth Fund' },
      { 'skew-contract': 'portfolio-fund; v=1' },
    );

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=2'),
      v1,
    );

    expect(await response.json()).toEqual({
      fullName: 'Growth Fund',
      liquidity: { tier: 'daily' },
    });
    expect(response.headers.get('skew-contract')).toBe('portfolio-fund; v=2');
    expect(response.headers.get('skew-upgraded-from')).toBe('1');
    expect(
      parsePathsHeader(response.headers.get('skew-derived-paths')),
    ).toEqual(['liquidity.tier']);
  });

  it('uses a cached document for its TTL, then revalidates it with its ETag', async () => {
    const served = serving(FUND);
    let clock = 0;
    const interpreter = createContractInterpreter({
      fetch: served.fetch,
      documentTtlMs: 1000,
      now: () => clock,
    });
    const once = () =>
      interpreter.interpret(accepting('portfolio-fund; v=1'), upstream(V2));

    await once();
    clock = 999;
    await once();
    expect(served.calls.length).toBe(1);

    clock = 1000;
    await once();
    expect(served.calls.length).toBe(2);
    expect(
      new Headers(served.calls[1]?.init?.headers).get('if-none-match'),
    ).toBe('"doc-1"');
  });

  it('keeps a bounded number of documents, keyed without the query', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({
      fetch: served.fetch,
      maxDocuments: 1,
    });
    const naming = (ref: string) =>
      interpreter.interpret(
        accepting('portfolio-fund; v=1'),
        upstream(V2, { 'skew-contract': `<${ref}>; v=2` }),
      );

    // a query cannot mint new cache entries, or new fetches
    await naming('/.well-known/skew/contracts/portfolio-fund?n=1');
    await naming('/.well-known/skew/contracts/portfolio-fund?n=2');
    expect(served.calls.map((call) => call.url)).toEqual([DOC_URL]);

    // a second document evicts the first
    await naming('/contracts/v2/portfolio-fund');
    await naming('/.well-known/skew/contracts/portfolio-fund');
    expect(served.calls.length).toBe(3);
  });

  it('never takes the origin from the request, whose host the client chose', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });
    // an in-process app's response: no URL of its own
    const inProcess = new Response(JSON.stringify(V2), {
      headers: {
        'content-type': 'application/json',
        'skew-contract': '</.well-known/skew/contracts/portfolio-fund>; v=2',
      },
    });

    const response = await interpreter.interpret(
      new Request('http://10.0.0.5:8080/api/funds/1', {
        headers: { [SKEW_ACCEPT_CONTRACT_HEADER]: 'portfolio-fund; v=1' },
      }),
      inProcess,
    );

    expect(response.headers.get('skew-contract-error')).toBe('no-origin');
    expect(await response.json()).toEqual(V2);
    expect(served.calls).toEqual([]);
  });

  it('uses the configured documentOrigin for responses that cannot say', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({
      fetch: served.fetch,
      documentOrigin: ORIGIN,
    });
    const inProcess = new Response(JSON.stringify(V2), {
      headers: {
        'content-type': 'application/json',
        'skew-contract': 'portfolio-fund; v=2',
      },
    });

    const response = await interpreter.interpret(
      new Request('http://attacker.example/api/funds/1', {
        headers: { [SKEW_ACCEPT_CONTRACT_HEADER]: 'portfolio-fund; v=1' },
      }),
      inProcess,
    );

    expect(await response.json()).toEqual({ name: 'Growth Fund' });
    expect(served.calls.map((call) => call.url)).toEqual([DOC_URL]);
  });

  it('gives up on a document that does not arrive in time', async () => {
    const hanging = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        ),
      )) as typeof fetch;
    const interpreter = createContractInterpreter({
      fetch: hanging,
      documentTimeoutMs: 20,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2),
    );

    expect(response.headers.get('skew-contract-error')).toBe('unreachable');
    expect(await response.json()).toEqual(V2);
  });

  it('refuses a document larger than maxDocumentBytes', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
      maxDocumentBytes: 32,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2),
    );

    expect(response.headers.get('skew-contract-error')).toBe('unreachable');
  });

  it('refuses a migration across more versions than maxVersionDistance', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({
      fetch: served.fetch,
      maxVersionDistance: 0,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2),
    );

    expect(response.headers.get('skew-contract-error')).toBe('range');
    expect(served.calls).toEqual([]);
  });

  it('drops the upstream contract label from a 304 for another version, so a stored migration keeps its own', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });
    const notModified = new Response(null, {
      status: 304,
      headers: {
        'skew-contract': '</.well-known/skew/contracts/portfolio-fund>; v=2',
        etag: '"v2-1"',
      },
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      notModified,
    );

    expect(response.status).toBe(304);
    expect(response.headers.get('skew-contract')).toBeNull();
    expect(response.headers.get('vary')).toBe('skew-accept-contract');
  });

  it('drops last-modified from a migrated response', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2, { 'last-modified': 'Mon, 10 Mar 2025 23:55:13 GMT' }),
    );

    expect(response.headers.get('skew-downgraded-from')).toBe('2');
    expect(response.headers.get('last-modified')).toBeNull();
  });

  it('leaves JSON in another charset alone', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2, { 'content-type': 'application/json; charset=utf-16' }),
    );

    expect(response.headers.get('skew-downgraded-from')).toBeNull();
    expect(served.calls).toEqual([]);
  });

  it('answers 502 when the upstream body fails while it is read', async () => {
    const broken = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('connection reset'));
        },
      }),
      {
        headers: {
          'content-type': 'application/json',
          'skew-contract': 'portfolio-fund; v=2',
        },
      },
    );
    Object.defineProperty(broken, 'url', { value: `${ORIGIN}/api/funds/1` });
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      broken,
    );

    expect(response.status).toBe(502);
    expect(response.headers.get('skew-contract-error')).toBe('upstream');
  });

  it('leaves the bytes alone when the request names no contract, and still varies', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });
    const body =
      '{ "fullName": "Growth Fund" , "liquidity": {"tier":"weekly"} }';

    const response = await interpreter.interpret(
      accepting(null),
      upstream(body),
    );

    expect(await response.text()).toBe(body);
    expect(response.headers.get('vary')).toBe('skew-accept-contract');
    expect(response.headers.get('skew-downgraded-from')).toBeNull();
    expect(served.calls).toEqual([]);
  });

  it('leaves the response alone when the versions already agree, or the contracts differ', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });

    const same = await interpreter.interpret(
      accepting('portfolio-fund; v=2'),
      upstream(V2),
    );
    const other = await interpreter.interpret(
      accepting('user-account; v=1'),
      upstream(V2),
    );

    expect(await same.json()).toEqual(V2);
    expect(await other.json()).toEqual(V2);
    expect(served.calls).toEqual([]);
  });

  it('passes a response that carries no contract through as it is', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });
    const plain = new Response('{"a":1}', {
      headers: { 'content-type': 'application/json' },
    });

    expect(
      await interpreter.interpret(accepting('portfolio-fund; v=1'), plain),
    ).toBe(plain);
  });

  it('passes the original through, with the reason, when a step cannot run downward', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(SEMANTIC).fetch,
    });
    const body = JSON.stringify(V2);

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(body),
    );

    expect(await response.text()).toBe(body);
    expect(response.headers.get('skew-contract-error')).toBe('gap');
    expect(response.headers.get('skew-contract')).toBe(
      '</.well-known/skew/contracts/portfolio-fund>; v=2',
    );
    expect(response.headers.get('vary')).toBe('skew-accept-contract');
  });

  it('runs a code step the host supplies', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(SEMANTIC).fetch,
      codeSteps: {
        'portfolio-fund': {
          'split-name': {
            up: (v: { name: string }) => ({ fullName: v.name }),
            down: (v: { fullName: string }) => ({ name: v.fullName }),
          },
        },
      },
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream({ fullName: 'Growth Fund' }),
    );

    expect(await response.json()).toEqual({ name: 'Growth Fund' });
    expect(response.headers.get('skew-contract-error')).toBeNull();
  });

  it('never fetches a contract document from another origin', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });
    const body = JSON.stringify(V2);

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(body, {
        'skew-contract':
          '<https://evil.example/.well-known/skew/contracts/portfolio-fund>; v=2',
      }),
    );

    expect(served.calls).toEqual([]);
    expect(response.headers.get('skew-contract-error')).toBe('cross-origin');
    expect(await response.text()).toBe(body);
  });

  it('takes the origin from `upstream` when the response was rebuilt and lost its url', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });
    const rebuilt = new Response(JSON.stringify(V2), {
      headers: {
        'content-type': 'application/json',
        'skew-contract': '</.well-known/skew/contracts/portfolio-fund>; v=2',
      },
    });

    const response = await interpreter.interpret(
      new Request(
        'https://gateway.example.test/__braid/frag/funds/api/funds/1',
        {
          headers: { [SKEW_ACCEPT_CONTRACT_HEADER]: 'portfolio-fund; v=1' },
        },
      ),
      rebuilt,
      `${ORIGIN}/api/funds/1`,
    );

    expect(await response.json()).toEqual({ name: 'Growth Fund' });
    expect(served.calls.map((call) => call.url)).toEqual([DOC_URL]);
  });

  it('resolves a bare contract name to the well-known path on the response origin', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({ fetch: served.fetch });

    await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2, { 'skew-contract': 'portfolio-fund; v=2' }),
    );

    expect(served.calls.map((call) => call.url)).toEqual([DOC_URL]);
  });

  it('refuses a document that names another contract', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving({ ...FUND, name: 'user-account' }).fetch,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2),
    );

    expect(response.headers.get('skew-contract-error')).toBe('name-mismatch');
    expect(await response.json()).toEqual(V2);
  });

  it('passes through when the document cannot be fetched', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(null).fetch,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2),
    );

    expect(response.headers.get('skew-contract-error')).toBe('unreachable');
    expect(await response.json()).toEqual(V2);
  });

  it('passes a body larger than the limit through whole, unread past the limit', async () => {
    const served = serving(FUND);
    const interpreter = createContractInterpreter({
      fetch: served.fetch,
      maxBodyBytes: 16,
    });
    const body = JSON.stringify({ ...V2, padding: 'x'.repeat(100) });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(body),
    );

    expect(response.headers.get('skew-contract-error')).toBe('too-large');
    expect(await response.text()).toBe(body);
    expect(served.calls).toEqual([]);
  });

  it('passes a body that is not JSON through', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream('{not json'),
    );

    expect(response.headers.get('skew-contract-error')).toBe('not-json');
    expect(await response.text()).toBe('{not json');
  });

  it('caps a long path list and says it did', async () => {
    const wide: SkewContractDocument = {
      ...FUND,
      steps: [
        {
          from: 1,
          to: 2,
          description: 'many fields',
          ops: Array.from({ length: 40 }, (_, i) => ({
            default: { path: `extra.field${i}`, value: 0 },
          })),
        },
      ],
    };
    const interpreter = createContractInterpreter({
      fetch: serving(wide).fetch,
      maxPathsHeaderLength: 64,
    });
    const extra = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`field${i}`, 1]),
    );

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream({ extra }),
    );

    const header = response.headers.get('skew-lossy-paths') ?? '';
    expect(header.length).toBeLessThanOrEqual(64);
    expect(parsePathsHeader(header).length).toBeGreaterThan(0);
    expect(response.headers.get('skew-paths-truncated')).toBe('?1');
  });

  it('keeps an existing vary and adds its own once', async () => {
    const interpreter = createContractInterpreter({
      fetch: serving(FUND).fetch,
    });

    const response = await interpreter.interpret(
      accepting('portfolio-fund; v=1'),
      upstream(V2, { vary: 'Accept-Encoding, Skew-Accept-Contract' }),
    );

    expect(response.headers.get('vary')).toBe(
      'Accept-Encoding, Skew-Accept-Contract',
    );
  });
});

describe('header helpers', () => {
  it('reads one contract out of a list', () => {
    const header = 'user-account; v=3, portfolio-fund; v=1';
    expect(acceptedVersion(header, 'portfolio-fund')).toBe(1);
    expect(acceptedVersion(header, 'user-account')).toBe(3);
    expect(acceptedVersion(header, 'missing')).toBeNull();
    expect(
      acceptedVersion(
        '</.well-known/skew/contracts/portfolio-fund>; v=1',
        'portfolio-fund',
      ),
    ).toBe(1);
    // a comma or a `;v=` inside a URL is part of the URL
    expect(
      acceptedVersion(
        '</a,b;v=9/portfolio-fund>; v=2, user-account; v=3',
        'portfolio-fund',
      ),
    ).toBe(2);
    expect(acceptedVersion('portfolio-fund', 'portfolio-fund')).toBeNull();
  });

  it('round-trips paths holding commas and non-ASCII keys', () => {
    const paths = ['a,b', 'café[0].x', 'plain'];
    expect(parsePathsHeader(formatPathsHeader(paths))).toEqual(paths);
  });
});
