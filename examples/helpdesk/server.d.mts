/** Types for the e2e that runs this example (`e2e/helpdesk-example.e2e.ts`). */
export function start(options: {
  dir: string;
  port?: number;
  freightPort?: number;
}): Promise<{
  /** The app: `http://localhost:<port>/`. */
  url: string;
  /** The same port as `127.0.0.1`: the gateway's sandbox origin. */
  sandboxOrigin: string;
  /** Freight, the vendor: its MCP server is `/mcp` here. */
  vendorOrigin: string;
  /** What Freight saw, live: the example's switch, and its counts since the last reset. */
  freight: {
    misbehave: boolean;
    calls: string[];
    bookings: { orderId: string; slot: string }[];
    refunds: string[];
    requests: number;
    requestsWithCookie: number;
    cookiesSet: number;
    collected: string[];
  };
  close(): Promise<void>;
}>;
