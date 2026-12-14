import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkewContractDocument } from '@braidlabs/contract';
import {
  createContractInterpreter,
  parsePathsHeader,
} from '@braidlabs/sdui/interpret';
import { braidGatewayHandler } from './gateway.js';

/**
 * The in-worker gateway interprets contract payloads exactly as the server one does: the page asks
 * for the version it was built for, and the worker — not the page — fetches the contract and
 * migrates. The page ships no interpreter.
 */

const ORIGIN = 'https://shop.example';
const INVOICE: SkewContractDocument = {
  skewContract: '1',
  name: 'invoice',
  current: 2,
  steps: [
    {
      from: 1,
      to: 2,
      description: 'amount becomes a money object; add a payment status',
      ops: [
        { move: { from: 'amount', to: 'total.amount' } },
        { default: { path: 'total.currency', value: 'USD' } },
        { default: { path: 'status', value: 'open' } },
      ],
    },
  ],
};
const V2 = {
  id: 'inv-7',
  total: { amount: 120, currency: 'EUR' },
  status: 'paid',
};

/** The network behind the worker: the billing app's API, and the contract it publishes. */
function billingNetwork() {
  const seen: string[] = [];
  const network = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    seen.push(url.pathname);
    if (url.pathname === '/billing-app/.well-known/skew/contracts/invoice')
      return Response.json(INVOICE);
    if (url.pathname === '/billing-app/api/invoice')
      return new Response(JSON.stringify(V2), {
        headers: {
          'content-type': 'application/json',
          'skew-contract':
            '</billing-app/.well-known/skew/contracts/invoice>; v=2',
        },
      });
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', network);
  return seen;
}

const registry = [{ id: 'billing', endpoint: `${ORIGIN}/billing-app/` }];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('contracts in the Service Worker gateway', () => {
  it('downgrades a fragment API response to the version the page accepts', async () => {
    const seen = billingNetwork();
    const braid = braidGatewayHandler({
      registry,
      mode: 'production',
      contracts: createContractInterpreter(),
    });

    const response = await braid(
      new Request(`${ORIGIN}/__braid/frag/billing/api/invoice`, {
        headers: { 'skew-accept-contract': 'invoice; v=1' },
      }),
    );

    expect(response).not.toBeNull();
    expect(await response!.json()).toEqual({ id: 'inv-7', amount: 120 });
    expect(response!.headers.get('skew-contract')).toBe(
      '</billing-app/.well-known/skew/contracts/invoice>; v=1',
    );
    expect(response!.headers.get('skew-downgraded-from')).toBe('2');
    expect(
      parsePathsHeader(response!.headers.get('skew-lossy-paths')).sort(),
    ).toEqual(['status', 'total.currency']);
    expect(response!.headers.get('vary')).toContain('skew-accept-contract');
    // the worker fetched the contract, from the fragment's own origin
    expect(seen).toContain('/billing-app/.well-known/skew/contracts/invoice');
  });

  it('does the same through braid.fetch', async () => {
    billingNetwork();
    const braid = braidGatewayHandler({
      registry,
      mode: 'production',
      contracts: createContractInterpreter(),
    });

    const response = await braid.fetch(
      `${ORIGIN}/__braid/frag/billing/api/invoice`,
      { headers: { 'skew-accept-contract': 'invoice; v=1' } },
    );

    expect(response.headers.get('skew-downgraded-from')).toBe('2');
  });

  it('leaves the payload alone without the option', async () => {
    const seen = billingNetwork();
    const braid = braidGatewayHandler({ registry, mode: 'production' });

    const response = await braid(
      new Request(`${ORIGIN}/__braid/frag/billing/api/invoice`, {
        headers: { 'skew-accept-contract': 'invoice; v=1' },
      }),
    );

    expect(await response!.json()).toEqual(V2);
    expect(seen).not.toContain(
      '/billing-app/.well-known/skew/contracts/invoice',
    );
  });
});
