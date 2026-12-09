import { describe, expect, it, vi } from 'vitest';
import { createBreaker, type BreakerTransition } from './breaker.js';
import { createGateway } from './gateway.js';
import { cspNonceOf, cspNoncesOf, withNonce } from './rewriter/transforms.js';
import type { TelemetryEvent } from './telemetry.js';

/** A controllable clock, so cooldowns are asserted rather than waited for. */
function clock(start = 0) {
  let now = start;
  return { now: () => now, advance: (ms: number) => void (now += ms) };
}

describe('createBreaker', () => {
  it('stays closed below the failure threshold', () => {
    const breaker = createBreaker({ failureThreshold: 3 });

    breaker.failed('billing');
    breaker.failed('billing');

    expect(breaker.allows('billing')).toBe(true);
    expect(breaker.stateOf('billing')).toBe('closed');
  });

  it('opens on consecutive failures and sheds while open', () => {
    const time = clock();
    const breaker = createBreaker({ failureThreshold: 3, resetTimeoutMs: 1000 }, undefined, time.now);

    breaker.failed('billing');
    breaker.failed('billing');
    breaker.failed('billing');

    expect(breaker.stateOf('billing')).toBe('open');
    expect(breaker.allows('billing')).toBe(false);
  });

  // The counter measures a *run* of failures, not a lifetime total: an endpoint that fails
  // occasionally and recovers is healthy, and treating it otherwise would open on any busy day.
  it('resets the run on success', () => {
    const breaker = createBreaker({ failureThreshold: 3 });

    breaker.failed('billing');
    breaker.failed('billing');
    breaker.succeeded('billing');
    breaker.failed('billing');
    breaker.failed('billing');

    expect(breaker.stateOf('billing')).toBe('closed');
  });

  it('admits exactly one probe once the cooldown elapses', () => {
    const time = clock();
    const breaker = createBreaker({ failureThreshold: 1, resetTimeoutMs: 1000 }, undefined, time.now);

    breaker.failed('billing');
    expect(breaker.allows('billing')).toBe(false);

    time.advance(1000);
    expect(breaker.allows('billing')).toBe(true);
    // A recovering endpoint hit with the load that took it down goes down again, so the rest
    // is still shed until the probe reports back.
    expect(breaker.allows('billing')).toBe(false);
  });

  it('closes when the probe succeeds', () => {
    const time = clock();
    const breaker = createBreaker({ failureThreshold: 1, resetTimeoutMs: 1000 }, undefined, time.now);

    breaker.failed('billing');
    time.advance(1000);
    breaker.allows('billing');
    breaker.succeeded('billing');

    expect(breaker.stateOf('billing')).toBe('closed');
    expect(breaker.allows('billing')).toBe(true);
  });

  it('re-opens and restarts the cooldown when the probe fails', () => {
    const time = clock();
    const breaker = createBreaker({ failureThreshold: 3, resetTimeoutMs: 1000 }, undefined, time.now);

    breaker.failed('billing');
    breaker.failed('billing');
    breaker.failed('billing');
    time.advance(1000);
    breaker.allows('billing');
    breaker.failed('billing');

    expect(breaker.stateOf('billing')).toBe('open');
    expect(breaker.allows('billing')).toBe(false);
  });

  // Fragments are independently deployed; one team's bad release must not shed another's traffic.
  it('isolates circuits per fragment', () => {
    const breaker = createBreaker({ failureThreshold: 1 });

    breaker.failed('billing');

    expect(breaker.allows('billing')).toBe(false);
    expect(breaker.allows('reviews')).toBe(true);
  });

  it('reports transitions on the edges only, never per request', () => {
    const time = clock();
    const transitions: BreakerTransition[] = [];
    const breaker = createBreaker({ failureThreshold: 2, resetTimeoutMs: 500 }, (t) => transitions.push(t), time.now);

    breaker.failed('billing');
    breaker.failed('billing');
    breaker.allows('billing');
    breaker.allows('billing');
    time.advance(500);
    breaker.allows('billing');
    breaker.succeeded('billing');

    expect(transitions.map((t) => `${t.from}→${t.to}`)).toEqual(['closed→open', 'open→half-open', 'half-open→closed']);
  });
});

describe('gateway breaker', () => {
  const registry = [{ id: 'billing', endpoint: 'https://billing.test', pierce: ['/billing/*'] }];
  const shell = () =>
    new Response('<!doctype html><html><head></head><body><fragment-slot name="billing"></fragment-slot></body></html>', {
      headers: { 'content-type': 'text/html' },
    });

  it('stops calling a failing endpoint and reports the request as shed', async () => {
    const events: TelemetryEvent[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));

    const gateway = createGateway({
      registry,
      breaker: { failureThreshold: 2, resetTimeoutMs: 60_000 },
      telemetry: { on: (event) => events.push(event) },
    });

    const request = () =>
      gateway.handle(new Request('https://shell.test/billing/x', { headers: { 'sec-fetch-dest': 'document' } }), async () =>
        shell(),
      );

    await request();
    await request();
    const callsAfterOpening = fetchMock.mock.calls.length;
    await request();
    await request();

    // The endpoint is contacted twice, then never again — that is the whole point.
    expect(fetchMock.mock.calls.length).toBe(callsAfterOpening);
    fetchMock.mockRestore();

    const outcomes = events.filter((e) => e.kind === 'fragment-fetch').map((e) => (e as { outcome: string }).outcome);
    expect(outcomes).toEqual(['error', 'error', 'shed', 'shed']);
    expect(events.some((e) => e.kind === 'breaker' && e.to === 'open')).toBe(true);
  });

  it('leaves the endpoint alone when no breaker is configured', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    const gateway = createGateway({ registry });

    for (let i = 0; i < 4; i++) {
      await gateway.handle(
        new Request('https://shell.test/billing/x', { headers: { 'sec-fetch-dest': 'document' } }),
        async () => shell(),
      );
    }

    expect(fetchMock.mock.calls.length).toBe(4);
    fetchMock.mockRestore();
  });
});

const cspHeaders = (...policies: string[]) =>
  new Headers(policies.map((policy): [string, string] => ['content-security-policy', policy]));

describe('cspNonceOf', () => {
  const headers = cspHeaders;

  it('reads a nonce from script-src', () => {
    expect(cspNonceOf(headers("default-src 'self'; script-src 'nonce-abc123'"))).toBe('abc123');
  });

  it('reads a nonce from style-src and from default-src', () => {
    expect(cspNonceOf(headers("style-src 'nonce-styleNonce='"))).toBe('styleNonce=');
    expect(cspNonceOf(headers("default-src 'nonce-fallback1'"))).toBe('fallback1');
  });

  it('reads a directive at the start of a second policy', () => {
    expect(cspNonceOf(headers("frame-ancestors 'none'", "script-src 'nonce-second'"))).toBe('second');
  });

  // Minting one would be worse than useless: a nonce the shell's policy does not list is not
  // trusted, so the right answer is to stamp nothing.
  it('returns null when there is no policy or no nonce in it', () => {
    expect(cspNonceOf(new Headers())).toBeNull();
    expect(cspNonceOf(headers("script-src 'self' 'unsafe-inline'"))).toBeNull();
  });
});

describe('cspNoncesOf', () => {
  const headers = cspHeaders;

  it('reads a nonce from script-src, leaving style to its own directive', () => {
    expect(cspNoncesOf(headers("default-src 'self'; script-src 'nonce-abc123'"))).toEqual({ script: 'abc123', style: null });
  });

  it('reads a nonce from style-src, keeping base64 padding', () => {
    expect(cspNoncesOf(headers("style-src 'nonce-styleNonce='"))).toEqual({ script: null, style: 'styleNonce=' });
  });

  it('falls back to default-src for both types', () => {
    expect(cspNoncesOf(headers("default-src 'nonce-fallback1'"))).toEqual({ script: 'fallback1', style: 'fallback1' });
  });

  it('returns a different nonce per type when the policy names different ones', () => {
    expect(cspNoncesOf(headers("script-src 'nonce-scr1pt'; style-src 'nonce-sty1e'"))).toEqual({
      script: 'scr1pt',
      style: 'sty1e',
    });
    // the specific directive shadows default-src entirely, nonce or not
    expect(cspNoncesOf(headers("default-src 'nonce-d3f'; style-src 'self'"))).toEqual({ script: 'd3f', style: null });
  });

  it('prefers the -elem directives, and ignores the -attr ones', () => {
    expect(
      cspNoncesOf(headers("script-src 'nonce-a'; script-src-elem 'nonce-b'; style-src 'nonce-c'; style-src-elem 'nonce-d'")),
    ).toEqual({ script: 'b', style: 'd' });
    // an -elem directive without a nonce wins over a nonce'd script-src
    expect(cspNoncesOf(headers("script-src 'nonce-a'; script-src-elem 'self'"))).toEqual({ script: null, style: null });
    // -attr governs inline handlers and style attributes, never elements
    expect(cspNoncesOf(headers("script-src-attr 'nonce-a'; style-src-attr 'nonce-b'"))).toEqual({ script: null, style: null });
  });

  // Several `Content-Security-Policy` headers reach us joined as `a, b`. A directive at the start
  // of the second policy follows a comma, not a semicolon, and used to be missed.
  it('reads every policy when several headers are sent', () => {
    expect(cspNoncesOf(headers("default-src 'self'", "script-src 'nonce-second'"))).toEqual({ script: 'second', style: null });
    expect(cspNoncesOf(headers("frame-ancestors 'none'", "style-src 'nonce-s'", "script-src 'nonce-t'"))).toEqual({
      script: 't',
      style: 's',
    });
    // one header carrying a comma-separated policy list is the same thing, empty entries included
    expect(cspNoncesOf(headers("img-src *,, script-src 'nonce-joined';"))).toEqual({ script: 'joined', style: null });
  });

  it('ignores report-only policies, which block nothing', () => {
    const report = new Headers({ 'content-security-policy-report-only': "default-src 'nonce-rep0rt'" });
    expect(cspNoncesOf(report)).toEqual({ script: null, style: null });
  });

  // Every enforced policy must allow the tag, and a tag carries one nonce attribute.
  it('picks a nonce every nonce-naming policy accepts', () => {
    expect(cspNoncesOf(headers("script-src 'nonce-a' 'nonce-b'", "script-src 'nonce-b'"))).toEqual({ script: 'b', style: null });
    expect(cspNoncesOf(headers("default-src 'nonce-same'", "script-src 'nonce-same' 'strict-dynamic'"))).toEqual({
      script: 'same',
      style: 'same',
    });
  });

  it('falls back to the first nonce-naming policy when the policies cannot all be satisfied', () => {
    expect(cspNoncesOf(headers("script-src 'nonce-first'", "script-src 'nonce-other'"))).toEqual({ script: 'first', style: null });
    // a policy with no nonce for the type is not "first"
    expect(cspNoncesOf(headers("script-src 'self'", "script-src 'nonce-x'", "script-src 'nonce-y'"))).toEqual({
      script: 'x',
      style: null,
    });
  });

  it('follows the CSP parsing rules for names, whitespace, duplicates and malformed nonces', () => {
    expect(cspNoncesOf(headers("Script-Src 'NONCE-MiXeD'"))).toEqual({ script: 'MiXeD', style: null });
    expect(cspNoncesOf(headers("\tscript-src\t'nonce-tabbed'  ;  "))).toEqual({ script: 'tabbed', style: null });
    // a repeated directive is ignored; the first one is the one the browser enforces
    expect(cspNoncesOf(headers("script-src 'nonce-one'; script-src 'nonce-two'"))).toEqual({ script: 'one', style: null });
    expect(cspNoncesOf(headers("script-src 'nonce-' 'nonce-a!b' 'nonce-ab===' nonce-bare"))).toEqual({ script: null, style: null });
    // a token holding non-ASCII is skipped by the browser, so a nonce inside it does not count
    expect(cspNoncesOf(headers("script-src 'nonce-nbsp'"))).toEqual({ script: null, style: null });
    expect(cspNoncesOf(headers("script-src 'nonce-café'; default-src 'nonce-ok'"))).toEqual({ script: 'ok', style: 'ok' });
  });

  it('returns no nonces when there is no policy or no nonce in it', () => {
    expect(cspNoncesOf(new Headers())).toEqual({ script: null, style: null });
    expect(cspNoncesOf(headers(''))).toEqual({ script: null, style: null });
    expect(cspNoncesOf(headers("script-src 'self' 'unsafe-inline'"))).toEqual({ script: null, style: null });
  });
});

describe('withNonce', () => {
  it('stamps script and style tags', () => {
    expect(withNonce('<style>a{}</style><script src="/x.js" defer></script>', 'n1')).toBe(
      '<style nonce="n1">a{}</style><script nonce="n1" src="/x.js" defer></script>',
    );
  });

  it('is a no-op without a nonce', () => {
    expect(withNonce('<style>a{}</style>', null)).toBe('<style>a{}</style>');
    expect(withNonce('<style>a{}</style>', { script: null, style: null })).toBe('<style>a{}</style>');
  });

  it('stamps each tag with the nonce for its own type', () => {
    expect(withNonce('<style>a{}</style><script src="/x.js" defer></script>', { script: 'sc', style: 'st' })).toBe(
      '<style nonce="st">a{}</style><script nonce="sc" src="/x.js" defer></script>',
    );
  });

  // A nonce that does not match costs nothing; the browser still checks the tag's other sources.
  it("lends a type with no nonce the other type's", () => {
    expect(withNonce('<style>a{}</style><script src="/x.js"></script>', { script: 'sc', style: null })).toBe(
      '<style nonce="sc">a{}</style><script nonce="sc" src="/x.js"></script>',
    );
    expect(withNonce('<style>a{}</style><script src="/x.js"></script>', { script: null, style: 'st' })).toBe(
      '<style nonce="st">a{}</style><script nonce="st" src="/x.js"></script>',
    );
  });
});

describe('gateway CSP', () => {
  const registry = [{ id: 'billing', endpoint: 'https://billing.test', pierce: ['/billing/*'] }];

  it('stamps the shell nonce onto everything it injects', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<p>ok</p>', { headers: { 'content-type': 'text/html' } }),
    );

    const gateway = createGateway({ registry, telemetry: { on: () => undefined, webVitals: true } });
    const page = await gateway.handle(
      new Request('https://shell.test/billing/x', { headers: { 'sec-fetch-dest': 'document' } }),
      async () =>
        new Response('<!doctype html><html><head></head><body><fragment-slot name="billing"></fragment-slot></body></html>', {
          headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'nonce-r4nd0m'" },
        }),
    );

    const body = await page!.text();
    fetchMock.mockRestore();

    expect(body).toContain('<style nonce="r4nd0m">');
    expect(body).toContain('<script nonce="r4nd0m"');
  });

  it('stamps each injected tag with its own nonce across several policies', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<p>ok</p>', { headers: { 'content-type': 'text/html' } }),
    );

    const gateway = createGateway({ registry, telemetry: { on: () => undefined, webVitals: true } });
    const page = await gateway.handle(
      new Request('https://shell.test/billing/x', { headers: { 'sec-fetch-dest': 'document' } }),
      async () =>
        new Response('<!doctype html><html><head></head><body><fragment-slot name="billing"></fragment-slot></body></html>', {
          headers: [
            ['content-type', 'text/html'],
            ['content-security-policy', "style-src 'nonce-styl3'"],
            ['content-security-policy', "script-src 'nonce-scr1pt'"],
          ],
        }),
    );

    const body = await page!.text();
    fetchMock.mockRestore();

    expect(body).toContain('<style nonce="styl3">');
    expect(body).toContain('<script nonce="scr1pt"');
  });

  it('injects unstamped markup when the policy names no nonce', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<p>ok</p>', { headers: { 'content-type': 'text/html' } }),
    );

    const gateway = createGateway({ registry, telemetry: { on: () => undefined, webVitals: true } });
    const page = await gateway.handle(
      new Request('https://shell.test/billing/x', { headers: { 'sec-fetch-dest': 'document' } }),
      async () =>
        new Response('<!doctype html><html><head></head><body><fragment-slot name="billing"></fragment-slot></body></html>', {
          headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self' 'unsafe-inline'" },
        }),
    );

    const body = await page!.text();
    fetchMock.mockRestore();

    expect(body).toContain('<style>fragment-slot');
    expect(body).not.toContain('nonce=');
  });

  it('injects unstamped markup when the shell sends no policy', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<p>ok</p>', { headers: { 'content-type': 'text/html' } }),
    );

    const gateway = createGateway({ registry });
    const page = await gateway.handle(
      new Request('https://shell.test/billing/x', { headers: { 'sec-fetch-dest': 'document' } }),
      async () =>
        new Response('<!doctype html><html><head></head><body><fragment-slot name="billing"></fragment-slot></body></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    );

    const body = await page!.text();
    fetchMock.mockRestore();

    expect(body).toContain('<style>fragment-slot');
    expect(body).not.toContain('nonce=');
  });
});
