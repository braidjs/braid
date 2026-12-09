import { createGateway } from '@braidlabs/gateway';
import { toNodeMiddleware } from '@braidlabs/gateway/node';

export { createFreight } from './vendor/server.js';

/**
 * Helpdesk's gateway: the only way the app's page reaches the vendor.
 *
 * - **`kind: 'mcp'`** registers Freight's MCP server. The browser's MCP client talks to
 *   `/__braid/frag/freight/` on Helpdesk's own origin, and the gateway passes it to the endpoint —
 *   without the browser's cookies, and without the response headers that would act on Helpdesk's
 *   origin (`set-cookie` among them).
 * - **`sandbox`** makes a second hostname of the same server the origin MCP App views are framed
 *   from. On it the gateway serves the sandbox proxy page and nothing else.
 *
 * This is the example's gateway, not a deployment's. It passes on whatever the page sends, to a
 * vendor that asks for no credential, and `server.mjs` keeps it on this machine. Before copying
 * it: give the sandbox its own HTTPS hostname, decide who may reach `/__braid/frag/freight/`, and
 * have the gateway add the vendor's credential, so that the page never holds it.
 *
 * @param {{ freight: string, hostOrigin: string, sandboxOrigin: string }} options
 */
export function createHost({ freight, hostOrigin, sandboxOrigin }) {
  return toNodeMiddleware(
    createGateway({
      mode: 'production',
      registry: [
        { id: 'freight', endpoint: freight, kind: 'mcp', timeoutMs: 5000 },
      ],
      sandbox: { origin: sandboxOrigin, hosts: [hostOrigin] },
    }),
  );
}
