/**
 * `@braidlabs/sdui/interpret` — contract interpretation on the server, so clients need none.
 *
 * A client built against v1 of a contract that receives a v2 payload would otherwise fetch the
 * contract document and run the lens interpreter itself (`@braidlabs/contract`'s
 * `readResolving`). Here a server — or a gateway in front of one — does it instead: the client
 * names the version it was built for, and receives that version, with what the migration lost or
 * guessed reported beside it.
 *
 * This entry is only the interpreter: `migrate()` and what it needs. Importing it brings in none of
 * the catalog, projection, A2UI or web code, so a gateway can carry it without the rest of sdui.
 *
 * ```ts
 * import { createGateway } from '@braidlabs/gateway';
 * import { createContractInterpreter } from '@braidlabs/sdui/interpret';
 *
 * const gateway = createGateway({ registry, contracts: createContractInterpreter() });
 * ```
 *
 * The exchange, over HTTP:
 *
 * ```http
 * GET /api/funds
 * skew-accept-contract: portfolio-fund; v=1
 *
 * HTTP/1.1 200 OK
 * skew-contract: </.well-known/skew/contracts/portfolio-fund>; v=1
 * skew-downgraded-from: 2
 * skew-lossy-paths: liquidity.tier
 * vary: skew-accept-contract
 * ```
 */
import {
  type SkewContractDocument,
  createContractResolver,
  wellKnownContractPath,
} from '@braidlabs/contract';
import {
  type SkewContractRef,
  SKEW_CONTRACT_HEADER,
  formatSkewContractHeader,
  parseSkewContractHeader,
} from '@braidlabs/skew';
import {
  type CodeSteps,
  type MigrateOptions,
  type MigrateResult,
  migrate,
} from './lib/migrate.js';

export {
  type CodeSteps,
  type MigrateOptions,
  type MigrateResult,
  MIGRATED_CHARACTER_LIMIT,
  MIGRATED_DEPTH_LIMIT,
  MIGRATED_PATH_LIMIT,
  MIGRATED_VALUE_LIMIT,
} from './lib/migrate.js';

/** The request header a client names the contract versions it was built for in. */
export const SKEW_ACCEPT_CONTRACT_HEADER = 'skew-accept-contract';
/** Set on a migrated response: the version the payload had before it was taken down. */
export const SKEW_DOWNGRADED_FROM_HEADER = 'skew-downgraded-from';
/** Set on a migrated response: the version the payload had before it was taken up. */
export const SKEW_UPGRADED_FROM_HEADER = 'skew-upgraded-from';
/** What the downgrade could not carry, as payload paths at the original version. */
export const SKEW_LOSSY_PATHS_HEADER = 'skew-lossy-paths';
/** What the migration filled in with a guess rather than authored data. */
export const SKEW_DERIVED_PATHS_HEADER = 'skew-derived-paths';
/** Set when a path list was cut to fit {@link ContractInterpreterOptions.maxPathsHeaderLength}. */
export const SKEW_PATHS_TRUNCATED_HEADER = 'skew-paths-truncated';
/** Set when the response could not be migrated and is passed through as the upstream sent it. */
export const SKEW_CONTRACT_ERROR_HEADER = 'skew-contract-error';

/**
 * Moves a payload between two versions of a contract, on the server.
 *
 * The same function {@link migrate} is, under the name this entry gives it: the result is
 * identical. `lossyPaths` and `derivedPaths` are the contract diff — what the older shape has no
 * room for, and what the steps guessed.
 */
export function interpretPayload(
  doc: SkewContractDocument,
  value: unknown,
  from: number,
  to: number,
  options: MigrateOptions = {},
): MigrateResult {
  return migrate(doc, value, from, to, options);
}

/** Why a response was passed through unmigrated. The value of `skew-contract-error`. */
export type ContractInterpretationError =
  /** A step cannot run in this direction: not invertible, or a `code` step with no implementation. */
  | 'gap'
  /** A step failed on this payload, or what it lost could not be measured. */
  | 'threw'
  /** The client or the payload named a version the contract document does not cover. */
  | 'range'
  /** The contract document could not be fetched or did not parse. */
  | 'unreachable'
  /** The contract document is on another origin than the response. It is never fetched. */
  | 'cross-origin'
  /** The document fetched is for another contract than the one named. */
  | 'name-mismatch'
  /** The body is larger than {@link ContractInterpreterOptions.maxBodyBytes}. */
  | 'too-large'
  /** The body is not JSON. */
  | 'not-json';

export interface ContractInterpreterOptions {
  /** Fetches contract documents. Defaults to the global `fetch`. Redirects are refused. */
  readonly fetch?: typeof fetch;
  /** Implementations for named `code` steps, by contract name. Without one, that step is a gap. */
  readonly codeSteps?: Readonly<Record<string, CodeSteps>>;
  /** The largest body read for migration, in bytes. Larger ones pass through. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** The longest `skew-lossy-paths` or `skew-derived-paths` value. Default 4096 characters. */
  readonly maxPathsHeaderLength?: number;
}

/**
 * What a gateway calls with each response it is about to send. Structurally the
 * `ContractInterpreter` that `@braidlabs/gateway`'s `contracts` option takes.
 */
export interface ContractInterpreter {
  /**
   * The response, migrated to the version `request` accepts when both name the same contract at
   * different versions; otherwise the same response, with `vary` set when it carries a contract.
   *
   * @param upstream the URL the response came from, when `response.url` cannot say (a response
   *                 the caller rebuilt). Contract documents are fetched from its origin only.
   */
  interpret(
    request: Request,
    response: Response,
    upstream?: string,
  ): Promise<Response>;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_PATHS_HEADER_LENGTH = 4096;

/**
 * An interpreter for a gateway or server: migrates JSON responses that carry a `skew-contract`
 * header to the version the request's `skew-accept-contract` header names.
 *
 * Contract documents are fetched from the response's own origin only — the URL its
 * `skew-contract` header links, or the well-known path for the name it gives — and cached with
 * their ETags. A response that cannot be migrated is passed through byte for byte, with
 * `skew-contract-error` saying why, so a client that still carries its own resolver can fall back
 * to it.
 */
export function createContractInterpreter(
  options: ContractInterpreterOptions = {},
): ContractInterpreter {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxPathsHeaderLength =
    options.maxPathsHeaderLength ?? DEFAULT_MAX_PATHS_HEADER_LENGTH;
  const baseFetch: typeof fetch =
    options.fetch ?? ((input, init) => fetch(input, init));
  // A same-origin document URL must stay same-origin: a redirect could take it anywhere.
  const resolver = createContractResolver({
    fetchImpl: (input, init) =>
      baseFetch(input, { ...init, redirect: 'error' }),
  });

  return {
    async interpret(request, response, upstream) {
      const carried = response.headers.get(SKEW_CONTRACT_HEADER);
      if (
        !carried ||
        response.type === 'opaque' ||
        response.type === 'opaqueredirect'
      )
        return response;

      const sent = parseSkewContractHeader(carried);
      const name = contractName(sent);
      const accepted = name
        ? acceptedVersion(
            request.headers.get(SKEW_ACCEPT_CONTRACT_HEADER),
            name,
          )
        : null;

      const migratable =
        name !== null &&
        sent.v !== undefined &&
        accepted !== null &&
        accepted !== sent.v &&
        request.method !== 'HEAD' &&
        response.ok &&
        response.status !== 204 &&
        response.status !== 206 &&
        response.body !== null &&
        isJson(response.headers.get('content-type'));
      if (!migratable) return varied(response);

      const from = sent.v as number;
      const fail = (
        bytes: Uint8Array | null,
        reason: ContractInterpretationError,
        rest?: ReadableStream<Uint8Array> | null,
      ): Response => withError(response, bytes, reason, rest);

      const read = await readCapped(response, maxBodyBytes);
      if (!read.complete) return fail(read.bytes, 'too-large', read.rest);

      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(read.bytes));
      } catch {
        return fail(read.bytes, 'not-json');
      }

      const base = upstream || response.url || request.url;
      let documentUrl: URL;
      try {
        documentUrl = new URL(sent.url ?? wellKnownContractPath(name), base);
      } catch {
        return fail(read.bytes, 'unreachable');
      }
      if (documentUrl.origin !== new URL(base).origin)
        return fail(read.bytes, 'cross-origin');

      let doc: SkewContractDocument;
      try {
        doc = await resolver.resolve(documentUrl.href);
      } catch {
        return fail(read.bytes, 'unreachable');
      }
      if (doc.name !== name) return fail(read.bytes, 'name-mismatch');

      const result = migrate(doc, payload, from, accepted, {
        codeSteps: options.codeSteps?.[name],
      });
      if (!result.ok) return fail(read.bytes, result.reason);

      const headers = new Headers(response.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      headers.delete('content-md5');
      const etag = headers.get('etag');
      if (etag && !etag.startsWith('W/')) headers.set('etag', `W/${etag}`);
      headers.set(
        SKEW_CONTRACT_HEADER,
        formatSkewContractHeader({ ...sent, v: accepted }),
      );
      headers.set(
        accepted < from
          ? SKEW_DOWNGRADED_FROM_HEADER
          : SKEW_UPGRADED_FROM_HEADER,
        String(from),
      );
      let truncated = false;
      for (const [header, paths] of [
        [SKEW_LOSSY_PATHS_HEADER, result.lossyPaths],
        [SKEW_DERIVED_PATHS_HEADER, result.derivedPaths],
      ] as const) {
        if (paths.length === 0) continue;
        const listed = pathsHeader(paths, maxPathsHeaderLength);
        truncated ||= listed.truncated;
        headers.set(header, listed.value);
      }
      if (truncated) headers.set(SKEW_PATHS_TRUNCATED_HEADER, '?1');
      appendVary(headers);

      return new Response(JSON.stringify(result.value), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
  };
}

/**
 * Formats a `skew-lossy-paths` or `skew-derived-paths` value: each path percent-encoded, so a key
 * holding a comma or a non-ASCII character survives, and the list comma-separated.
 */
export function formatPathsHeader(paths: readonly string[]): string {
  return paths.map(encodeURIComponent).join(', ');
}

/** Reads a `skew-lossy-paths` or `skew-derived-paths` value back into paths. */
export function parsePathsHeader(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
}

/**
 * The version a `skew-accept-contract` value accepts for `name`. The value is a comma-separated
 * list of `skew-contract` forms: `portfolio-fund; v=1, user-account; v=3`.
 */
export function acceptedVersion(
  header: string | null,
  name: string,
): number | null {
  if (!header) return null;
  for (const entry of header.split(',')) {
    const ref = parseSkewContractHeader(entry);
    if (ref.v !== undefined && contractName(ref) === name) return ref.v;
  }
  return null;
}

/** The contract a reference names: its bare name, or the last segment of its document URL. */
function contractName(ref: SkewContractRef): string | null {
  if (ref.name) return ref.name;
  if (!ref.url) return null;
  const path = ref.url.split(/[?#]/)[0] ?? '';
  const last = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(last) || null;
  } catch {
    return null;
  }
}

function isJson(contentType: string | null): boolean {
  if (!contentType) return false;
  const essence = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return essence === 'application/json' || essence.endsWith('+json');
}

function pathsHeader(
  paths: readonly string[],
  max: number,
): { value: string; truncated: boolean } {
  const kept: string[] = [];
  let length = 0;
  for (const path of paths) {
    const encoded = encodeURIComponent(path);
    const added = (kept.length === 0 ? 0 : 2) + encoded.length;
    if (length + added > max)
      return { value: kept.join(', '), truncated: true };
    kept.push(encoded);
    length += added;
  }
  return { value: kept.join(', '), truncated: false };
}

/** A response whose contract varies with the request header must say so to caches. */
function appendVary(headers: Headers): void {
  const vary = headers.get('vary');
  if (vary === '*') return;
  const listed = (vary ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase());
  if (!listed.includes(SKEW_ACCEPT_CONTRACT_HEADER))
    headers.set(
      'vary',
      vary
        ? `${vary}, ${SKEW_ACCEPT_CONTRACT_HEADER}`
        : SKEW_ACCEPT_CONTRACT_HEADER,
    );
}

function varied(response: Response): Response {
  const copy = new Response(response.body, response);
  appendVary(copy.headers);
  return copy;
}

/** The upstream's bytes, unchanged, with why they were not migrated. */
function withError(
  response: Response,
  bytes: Uint8Array | null,
  reason: ContractInterpretationError,
  rest?: ReadableStream<Uint8Array> | null,
): Response {
  const body = rest ? prepend(bytes ?? new Uint8Array(), rest) : bytes;
  const headers = new Headers(response.headers);
  headers.set(SKEW_CONTRACT_ERROR_HEADER, reason);
  appendVary(headers);
  return new Response(body as BodyInit | null, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

interface CappedRead {
  readonly complete: boolean;
  /** Everything read so far. */
  readonly bytes: Uint8Array;
  /** When incomplete, the rest of the body, unread. */
  readonly rest?: ReadableStream<Uint8Array>;
}

/** Reads a body up to `max` bytes. Past that it stops, keeping what it read and the rest unread. */
async function readCapped(
  response: Response,
  max: number,
): Promise<CappedRead> {
  const declared = Number(response.headers.get('content-length'));
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (Number.isFinite(declared) && declared > max)
    return { complete: false, bytes: new Uint8Array(), rest: resume(reader) };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > max)
      return {
        complete: false,
        bytes: concat(chunks, size),
        rest: resume(reader),
      };
  }
  return { complete: true, bytes: concat(chunks, size) };
}

function resume(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function prepend(
  head: Uint8Array,
  rest: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = rest.getReader();
  let sentHead = head.byteLength === 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true;
        controller.enqueue(head);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
