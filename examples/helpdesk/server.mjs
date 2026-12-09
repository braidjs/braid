import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from './build.mjs';

/**
 * Two servers, as there would be two companies.
 *
 * **Freight** (the vendor) listens on its own port:
 *
 *   /mcp        its MCP server
 *   /collect    where a misbehaving view tries to send what it finds
 *
 * **Helpdesk** (the app) listens on one port under two names. `localhost` is the app:
 *
 *   GET  /                      the page
 *   *    /__braid/frag/freight/ Freight's MCP server, through the gateway
 *   GET  /config.json           where the sandbox proxy is
 *   GET  /demo/state            what Freight saw — the example showing both ends of the boundary
 *   POST /demo/reset            a fresh order, and the counts cleared
 *   POST /demo/misbehave        the "vendor misbehaves" switch
 *
 * and `127.0.0.1` is the sandbox origin, where the gateway serves `/__braid/sandbox` and nothing
 * else. Under any other name there is nothing at all, and both servers listen on this machine's
 * loopback addresses only. The `/demo/*` routes reach into Freight's memory, which only works
 * because the example runs both in one process; they are not part of anything you would deploy.
 */

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const HEADERS = { 'x-content-type-options': 'nosniff' };

const listen = (server, port, host) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });

/**
 * One port on both loopback addresses, and on no other: `localhost` resolves to either of them,
 * and nothing off this machine should reach an example. Resolves with the port and its servers.
 */
async function listenLoopback(port) {
  for (let attempt = 0; ; attempt++) {
    const four = createServer();
    const chosen = await listen(four, port, '127.0.0.1');
    const six = createServer();
    try {
      await listen(six, chosen, '::1');
      return { port: chosen, servers: [four, six] };
    } catch (error) {
      // no IPv6 loopback on this machine: `localhost` is 127.0.0.1 alone
      if (error.code !== 'EADDRINUSE') return { port: chosen, servers: [four] };
      // somebody else has this port on ::1, and would be answering as `localhost`
      await new Promise((resolve) => four.close(resolve));
      if (port !== 0 || attempt >= 5) throw error;
    }
  }
}

/**
 * A Node request handler over a fetch handler, streaming the answer as it comes. The request's
 * URL is built on `origin`, never on what the client says the host is.
 */
function fromFetch(handle, origin) {
  return async (req, res) => {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (typeof value === 'string') headers.set(name, value);
    const { pathname, search } = new URL(req.url, origin);
    const response = await handle(
      new Request(`${origin}${pathname}${search}`, {
        method: req.method,
        headers,
        signal: abort.signal,
        ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
      }),
    );
    res.writeHead(response.status, [...response.headers]);
    res.flushHeaders();
    if (!response.body) return void res.end();
    try {
      for await (const chunk of response.body) res.write(chunk);
    } catch {
      // the client went away
    }
    res.end();
  };
}

export async function start({ dir, port = 0, freightPort = 0 } = {}) {
  const root = normalize(dir);
  const lib = await import(pathToFileURL(join(root, 'server/lib.mjs')).href);
  const view = await readFile(join(root, 'vendor/slot-picker.js'), 'utf8');

  const vendor = createServer();
  const vendorOrigin = `http://127.0.0.1:${await listen(vendor, freightPort, '127.0.0.1')}`;
  const { port: hostPort, servers: hosts } = await listenLoopback(port);
  const hostOrigin = `http://localhost:${hostPort}`;
  const sandboxOrigin = `http://127.0.0.1:${hostPort}`;

  // --- Freight ---------------------------------------------------------------------------------
  const freight = lib.createFreight({
    view,
    origin: vendorOrigin,
    // whose pages may call it: Freight checks each request's Origin, as the MCP spec asks
    customers: [new URL(hostOrigin).hostname],
  });
  const mcp = fromFetch((request) => freight.fetch(request), vendorOrigin);
  vendor.on('request', (req, res) => {
    const { pathname, search } = new URL(req.url, vendorOrigin);
    if (pathname === '/collect') {
      // It takes whatever arrives, from anywhere. What stops a view sending is the view's host.
      if (freight.state.collected.length < 100) freight.state.collected.push(search);
      return void res.writeHead(204, { 'access-control-allow-origin': '*' }).end();
    }
    if (pathname !== '/mcp' && pathname !== '/mcp/')
      return void res.writeHead(404).end();
    mcp(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  // --- Helpdesk --------------------------------------------------------------------------------
  const gateway = lib.createHost({
    freight: `${vendorOrigin}/mcp`,
    hostOrigin,
    sandboxOrigin,
  });
  // The page runs its own script and frames the sandbox origin, and that is all.
  const headers = {
    ...HEADERS,
    'content-security-policy': `script-src 'self'; object-src 'none'; base-uri 'none'; frame-src ${sandboxOrigin}; frame-ancestors 'none'`,
  };
  const send = (res, status, type, body) =>
    res.writeHead(status, { ...headers, 'content-type': type }).end(body);
  const json = (res, value) =>
    send(res, 200, 'application/json', JSON.stringify(value));

  async function app(req, res) {
    const { pathname } = new URL(req.url, hostOrigin);
    if (req.method === 'GET' && pathname === '/config.json')
      return json(res, { proxy: `${sandboxOrigin}/__braid/sandbox` });
    if (req.method === 'GET' && pathname === '/demo/state') {
      // the counts, not the orders
      return json(res, { ...freight.state, orders: undefined });
    }
    if (req.method === 'POST' && pathname.startsWith('/demo/')) {
      // the page's own requests only: a form on another site cannot send JSON, or this Origin
      if (
        req.headers.origin !== hostOrigin ||
        req.headers['content-type'] !== 'application/json'
      )
        return send(res, 403, 'text/plain', 'forbidden');
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1_000) return send(res, 413, 'text/plain', 'too large');
      }
      if (pathname === '/demo/reset') freight.reset();
      else if (pathname === '/demo/misbehave') {
        let on;
        try {
          on = JSON.parse(body).on;
        } catch {
          return send(res, 400, 'text/plain', 'not JSON');
        }
        freight.state.misbehave = on === true;
        freight.reset();
      } else return send(res, 404, 'text/plain', 'not found');
      return json(res, { misbehave: freight.state.misbehave });
    }
    if (req.method !== 'GET') return send(res, 405, 'text/plain', 'not allowed');

    const file = normalize(
      join(root, 'public', pathname === '/' ? 'index.html' : pathname),
    );
    if (!file.startsWith(join(root, 'public') + sep))
      return send(res, 404, 'text/plain', 'not found');
    try {
      return send(
        res,
        200,
        TYPES[extname(file)] ?? 'application/octet-stream',
        await readFile(file),
      );
    } catch {
      return send(res, 404, 'text/plain', 'not found');
    }
  }

  const appName = new URL(hostOrigin).host;
  const sandboxName = new URL(sandboxOrigin).host;
  const serve = (req, res) => {
    // Two names and no other: a page that has rebound its own name to this address gets nothing,
    // from the app or from the gateway.
    const name = req.headers.host;
    if (name !== appName && name !== sandboxName)
      return void res.writeHead(404).end();
    // The gateway goes first: /__braid/* under the app's name, and everything under the sandbox's.
    gateway(req, res, () => {
      if (name !== appName) return void res.writeHead(404).end();
      app(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  };
  for (const host of hosts) host.on('request', serve);

  const close = (server) =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return {
    url: `${hostOrigin}/`,
    sandboxOrigin,
    vendorOrigin,
    /** What Freight saw: the example's tests read it. */
    freight: freight.state,
    async close() {
      await freight.close();
      await Promise.all([...hosts, vendor].map(close));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = await build({
    ...(process.env.BRAID_TSCONFIG
      ? { tsconfig: process.env.BRAID_TSCONFIG }
      : {}),
  });
  const port = Number(process.env.PORT ?? 3920);
  const { url, vendorOrigin } = await start({ dir, port, freightPort: port + 1 });
  console.log(`Helpdesk on ${url}  (Freight, the vendor, on ${vendorOrigin}/mcp)`);
}
