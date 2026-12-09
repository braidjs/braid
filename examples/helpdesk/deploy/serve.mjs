import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Helpdesk on the public internet: what `../server.mjs` does on this machine, for many visitors.
 *
 * - Two public names, `HOST_ORIGIN` (the app) and `SANDBOX_ORIGIN` (where MCP App views are framed).
 *   The same container answers both; any other name gets a 404.
 * - Each visitor gets a Freight of their own. `/config.json` sets a session cookie and names the
 *   session to the page, which puts it on the MCP URL: the gateway keeps the page's cookies from the
 *   vendor, so the query string is the only way the vendor can tell visitors apart. Sessions are
 *   capped (`MAX_SESSIONS`, default 200, least recently used dropped first) and expire after
 *   `IDLE_MS` idle (default 30 minutes).
 * - Freight listens on this container's loopback only, as a vendor's server would sit elsewhere.
 *
 *   PORT=8080 HOST_ORIGIN=https://… SANDBOX_ORIGIN=https://… node deploy/serve.mjs [dist]
 */

const COOKIE = 'helpdesk-session';
const SESSION = /^[0-9a-f]{32}$/;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};

const listen = (server, port, host) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });

/** A Node request handler over a fetch handler, streaming the answer as it comes. */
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

const cookieSession = (req) => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE && SESSION.test(value ?? '')) return value;
  }
  return undefined;
};

export async function start({
  dir,
  port,
  hostOrigin,
  sandboxOrigin,
  freightPort = 0,
  maxSessions = Number(process.env.MAX_SESSIONS ?? 200),
  idleMs = Number(process.env.IDLE_MS ?? 30 * 60_000),
}) {
  const root = normalize(dir);
  const lib = await import(pathToFileURL(join(root, 'server/lib.mjs')).href);
  const view = await readFile(join(root, 'vendor/slot-picker.js'), 'utf8');

  // --- Freight, one per visitor ----------------------------------------------------------------
  const vendor = createServer();
  const vendorOrigin = `http://127.0.0.1:${await listen(vendor, freightPort, '127.0.0.1')}`;
  /** @type {Map<string, { freight: any, mcp: Function, last: number }>} insertion order = recency */
  const sessions = new Map();

  const drop = (id) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    session.freight.close().catch(() => undefined);
  };
  const session = (id, create) => {
    let found = sessions.get(id);
    if (found) sessions.delete(id); // re-inserted below, as the most recent
    else if (create) {
      while (sessions.size >= maxSessions) drop(sessions.keys().next().value);
      const freight = lib.createFreight({
        view,
        origin: vendorOrigin,
        customers: [new URL(hostOrigin).hostname],
      });
      found = { freight, mcp: fromFetch((request) => freight.fetch(request), vendorOrigin) };
    } else return undefined;
    found.last = Date.now();
    sessions.set(id, found);
    return found;
  };
  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, { last }] of sessions) if (last < cutoff) drop(id);
  }, 60_000);
  sweep.unref();

  vendor.on('request', (req, res) => {
    const { pathname, searchParams } = new URL(req.url, vendorOrigin);
    // A misbehaving view's attempt to send what it found. It never arrives from a browser (the
    // view's host refuses it, and this address is the container's own), so there is nothing to count.
    if (pathname === '/collect') return void res.writeHead(204).end();
    if (pathname !== '/mcp' && pathname !== '/mcp/') return void res.writeHead(404).end();
    const id = searchParams.get('s') ?? '';
    const found = SESSION.test(id) ? session(id, false) : undefined;
    if (!found) return void res.writeHead(404).end();
    found.mcp(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  // --- Helpdesk --------------------------------------------------------------------------------
  const gateway = lib.createHost({ freight: `${vendorOrigin}/mcp`, hostOrigin, sandboxOrigin });
  const headers = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `script-src 'self'; object-src 'none'; base-uri 'none'; frame-src ${sandboxOrigin}; frame-ancestors 'none'`,
  };
  const send = (res, status, type, body, extra = {}) =>
    res.writeHead(status, { ...headers, 'content-type': type, ...extra }).end(body);
  const json = (res, value, extra) =>
    send(res, 200, 'application/json', JSON.stringify(value), {
      'cache-control': 'no-store',
      ...extra,
    });

  async function app(req, res) {
    const { pathname } = new URL(req.url, hostOrigin);
    if (req.method === 'GET' && pathname === '/config.json') {
      let id = cookieSession(req);
      if (!id || !sessions.has(id)) id = randomBytes(16).toString('hex');
      session(id, true);
      return json(
        res,
        { proxy: `${sandboxOrigin}/__braid/sandbox`, session: id },
        { 'set-cookie': `${COOKIE}=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(idleMs / 1000)}` },
      );
    }
    if (pathname.startsWith('/demo/')) {
      const id = cookieSession(req);
      const found = id ? session(id, false) : undefined;
      if (!found) return send(res, 409, 'text/plain', 'session expired: reload the page');
      const { freight } = found;
      if (req.method === 'GET' && pathname === '/demo/state')
        return json(res, { ...freight.state, orders: undefined });
      if (req.method !== 'POST') return send(res, 405, 'text/plain', 'not allowed');
      // the page's own requests only: a form on another site cannot send JSON, or this Origin
      if (req.headers.origin !== hostOrigin || req.headers['content-type'] !== 'application/json')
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
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'not allowed');

    const file = normalize(join(root, 'public', pathname === '/' ? 'index.html' : pathname));
    if (!file.startsWith(join(root, 'public') + sep)) return send(res, 404, 'text/plain', 'not found');
    try {
      return send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', await readFile(file));
    } catch {
      return send(res, 404, 'text/plain', 'not found');
    }
  }

  const appName = new URL(hostOrigin).host;
  const sandboxName = new URL(sandboxOrigin).host;
  const server = createServer((req, res) => {
    const name = req.headers.host;
    if (name !== appName && name !== sandboxName) return void res.writeHead(404).end();
    gateway(req, res, () => {
      if (name !== appName) return void res.writeHead(404).end();
      app(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  const boundPort = await listen(server, port, '0.0.0.0');

  return {
    port: boundPort,
    vendorOrigin,
    sessions,
    async close() {
      clearInterval(sweep);
      for (const id of [...sessions.keys()]) drop(id);
      for (const s of [server, vendor]) {
        s.closeAllConnections();
        await new Promise((resolve) => s.close(resolve));
      }
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { HOST_ORIGIN, SANDBOX_ORIGIN } = process.env;
  if (!HOST_ORIGIN || !SANDBOX_ORIGIN) {
    console.error('HOST_ORIGIN and SANDBOX_ORIGIN are required');
    process.exit(1);
  }
  const dir = process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url));
  const { port } = await start({
    dir,
    port: Number(process.env.PORT ?? 8080),
    hostOrigin: HOST_ORIGIN,
    sandboxOrigin: SANDBOX_ORIGIN,
  });
  console.log(`Helpdesk on ${HOST_ORIGIN} (port ${port}), sandbox ${SANDBOX_ORIGIN}`);
}
