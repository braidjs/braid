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
  contractFingerprint,
  parseContractDocument,
  wellKnownContractPath,
} from '@braidlabs/contract';
import {
  SKEW_CONTRACT_HEADER,
  formatSkewContractHeader,
} from '@braidlabs/skew';
import {
  type CodeSteps,
  type MigrateOptions,
  type MigrateResult,
  type MigrationAllowance,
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
  /** A step failed on this payload, what it lost could not be measured, or it outgrew its budget. */
  | 'threw'
  /**
   * The client or the payload named a version the document does not cover, or two versions
   * further apart than {@link ContractInterpreterOptions.maxVersionDistance}.
   */
  | 'range'
  /** The contract document could not be fetched in time, was too large, or did not parse. */
  | 'unreachable'
  /** The contract document is on another origin than the response. It is never fetched. */
  | 'cross-origin'
  /**
   * Nothing says which origin the response came from — an in-process app's response has no URL —
   * and no {@link ContractInterpreterOptions.documentOrigin} is set. The request's own URL is never
   * used: its host is whatever the client sent.
   */
  | 'no-origin'
  /** The document fetched is for another contract than the one named. */
  | 'name-mismatch'
  /** The body is larger than {@link ContractInterpreterOptions.maxBodyBytes}. */
  | 'too-large'
  /** The body is not UTF-8 JSON. */
  | 'not-json'
  /** The upstream's body failed while it was being read. Answered with a 502. */
  | 'upstream';

export interface ContractInterpreterOptions {
  /** Fetches contract documents. Defaults to the global `fetch`. Redirects are refused. */
  readonly fetch?: typeof fetch;
  /**
   * The origin contract documents are fetched from when a response cannot say where it came from:
   * an app answering in process, or a fragment whose endpoint is a function. Configuration, never
   * the request: `https://api.example.com`.
   */
  readonly documentOrigin?: string;
  /** Implementations for named `code` steps, by contract name. Without one, that step is a gap. */
  readonly codeSteps?: Readonly<Record<string, CodeSteps>>;
  /** The largest body read for migration, in bytes. Larger ones pass through. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** The longest `skew-lossy-paths` or `skew-derived-paths` value. Default 4096 characters. */
  readonly maxPathsHeaderLength?: number;
  /** The most versions one migration may cross. The client chooses the distance. Default 16. */
  readonly maxVersionDistance?: number;
  /** How long a contract document fetch may take, in milliseconds. Default 2000. */
  readonly documentTimeoutMs?: number;
  /** The largest contract document read, in bytes. Default 256 KiB. */
  readonly maxDocumentBytes?: number;
  /** How long a fetched document is used before it is revalidated, in milliseconds. Default 60 s. */
  readonly documentTtlMs?: number;
  /** How many contract documents are kept. The least recently used go first. Default 128. */
  readonly maxDocuments?: number;
  /** The clock the document cache reads. For tests. */
  readonly now?: () => number;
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
   *                 the caller rebuilt). Contract documents are fetched from its origin only. Pass
   *                 only a URL the host chose, never one built from the request.
   */
  interpret(
    request: Request,
    response: Response,
    upstream?: string,
  ): Promise<Response>;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_PATHS_HEADER_LENGTH = 4096;
const DEFAULT_MAX_VERSION_DISTANCE = 16;
const DEFAULT_DOCUMENT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_DOCUMENT_BYTES = 256 * 1024;
const DEFAULT_DOCUMENT_TTL_MS = 60_000;
const DEFAULT_MAX_DOCUMENTS = 128;

/**
 * An interpreter for a gateway or server: migrates JSON responses that carry a `skew-contract`
 * header to the version the request's `skew-accept-contract` header names.
 *
 * Contract documents are fetched from the response's own origin only — the URL its
 * `skew-contract` header links, or the well-known path for the name it gives — with a timeout and
 * a size limit, and kept in a small cache that revalidates with their ETags. A response that cannot
 * be migrated is passed through byte for byte, with `skew-contract-error` saying why, so a client
 * that still carries its own resolver can fall back to it.
 */
export function createContractInterpreter(
  options: ContractInterpreterOptions = {},
): ContractInterpreter {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxPathsHeaderLength =
    options.maxPathsHeaderLength ?? DEFAULT_MAX_PATHS_HEADER_LENGTH;
  const maxVersionDistance =
    options.maxVersionDistance ?? DEFAULT_MAX_VERSION_DISTANCE;
  const documents = documentCache(options);
  const configuredOrigin =
    options.documentOrigin !== undefined
      ? new URL(options.documentOrigin).origin
      : undefined;

  return {
    async interpret(request, response, upstream) {
      const carried = response.headers.get(SKEW_CONTRACT_HEADER);
      if (
        !carried ||
        response.type === 'opaque' ||
        response.type === 'opaqueredirect'
      )
        return response;

      const sent = parseContractRef(carried);
      const name = sent && refName(sent);
      const accepted =
        sent && name
          ? acceptedVersion(
              request.headers.get(SKEW_ACCEPT_CONTRACT_HEADER),
              name,
            )
          : null;
      const differs = sent !== null && accepted !== null && accepted !== sent.v;

      // A 304 freshens what the client stored. When that is a migrated copy, the upstream's
      // label would relabel it as the version it was migrated from.
      if (differs && response.status === 304) {
        const copy = varied(response);
        copy.headers.delete(SKEW_CONTRACT_HEADER);
        return copy;
      }

      const migratable =
        differs &&
        request.method !== 'HEAD' &&
        response.ok &&
        response.status !== 204 &&
        response.status !== 206 &&
        response.body !== null &&
        isUtf8Json(response.headers.get('content-type'));
      if (!migratable || !sent || !name || accepted === null)
        return varied(response);

      const from = sent.v;
      const fail = (
        bytes: Uint8Array | null,
        reason: ContractInterpretationError,
        rest?: ReadableStream<Uint8Array> | null,
      ): Response => withError(response, bytes, reason, rest);

      let read: CappedRead;
      try {
        read = await readCapped(response, maxBodyBytes);
      } catch {
        return upstreamFailed(response);
      }
      if (!read.complete) return fail(read.bytes, 'too-large', read.rest);

      let payload: unknown;
      try {
        payload = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(read.bytes),
        );
      } catch {
        return fail(read.bytes, 'not-json');
      }

      if (Math.abs(accepted - from) > maxVersionDistance)
        return fail(read.bytes, 'range');

      // Never the request's URL: its host is the client's to choose.
      const base = upstream || response.url || configuredOrigin;
      if (!base) return fail(read.bytes, 'no-origin');
      let documentUrl: URL;
      try {
        documentUrl = new URL(sent.url ?? wellKnownContractPath(name), base);
      } catch {
        return fail(read.bytes, 'unreachable');
      }
      if (documentUrl.origin !== new URL(base).origin)
        return fail(read.bytes, 'cross-origin');

      const loaded = await documents.load(documentUrl);
      if (!loaded) return fail(read.bytes, 'unreachable');
      if (loaded.doc.name !== name) return fail(read.bytes, 'name-mismatch');

      const result = migrate(loaded.doc, payload, from, accepted, {
        codeSteps: options.codeSteps?.[name],
        allowance: allowanceFor(maxBodyBytes),
      });
      if (!result.ok) return fail(read.bytes, result.reason);

      const headers = new Headers(response.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      headers.delete('content-md5');
      headers.set(
        'content-type',
        `${essenceOf(headers.get('content-type'))}; charset=utf-8`,
      );
      // A migrated body depends on the document as much as on the upstream's bytes, so it gets a
      // validator of its own: one the upstream never matches, and that changes with the document.
      // Last-Modified would let the upstream answer 304 for a migration it knows nothing about.
      headers.delete('last-modified');
      const etag = headers.get('etag');
      if (etag)
        headers.set(
          'etag',
          `W/"${opaqueTag(etag)}.skew-${loaded.fingerprint}-v${accepted}"`,
        );
      headers.set(
        SKEW_CONTRACT_HEADER,
        formatSkewContractHeader({
          ...(sent.url !== undefined ? { url: sent.url } : { name }),
          v: accepted,
        }),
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
 * What one migration may produce, down and back up to measure the loss: a few times a body at the
 * size limit. `MIGRATION_ALLOWANCE` is sized for a whole screen projection, far more than one
 * response a client asked for should cost.
 */
function allowanceFor(maxBodyBytes: number): MigrationAllowance {
  return {
    values: maxBodyBytes * 2,
    characters: maxBodyBytes * 8,
    paths: maxBodyBytes * 64,
  };
}

interface LoadedDocument {
  readonly doc: SkewContractDocument;
  readonly fingerprint: string;
}

interface CachedDocument extends LoadedDocument {
  readonly etag: string | null;
  readonly fetchedAt: number;
}

/**
 * Contract documents by URL, query and fragment dropped: a bounded, least-recently-used cache, so a
 * response cannot grow it by naming endless URLs. A document is used for its TTL, then revalidated
 * with its ETag; when revalidation fails the copy in hand is used. Concurrent loads of one URL
 * share a fetch.
 */
function documentCache(options: ContractInterpreterOptions) {
  const baseFetch: typeof fetch =
    options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.documentTimeoutMs ?? DEFAULT_DOCUMENT_TIMEOUT_MS;
  const maxBytes = options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const ttlMs = options.documentTtlMs ?? DEFAULT_DOCUMENT_TTL_MS;
  const maxDocuments = options.maxDocuments ?? DEFAULT_MAX_DOCUMENTS;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedDocument>();
  const inFlight = new Map<string, Promise<CachedDocument | null>>();

  const remember = (key: string, entry: CachedDocument): void => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxDocuments) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  async function fetchDocument(
    url: string,
    cached: CachedDocument | undefined,
  ): Promise<CachedDocument | null> {
    try {
      const response = await baseFetch(url, {
        headers: {
          accept: 'application/json',
          ...(cached?.etag ? { 'if-none-match': cached.etag } : {}),
        },
        // a same-origin document URL must stay same-origin: a redirect could take it anywhere
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 304 && cached)
        return { ...cached, fetchedAt: now() };
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(ignore);
        return cached ?? null;
      }
      const read = await readCapped(response, maxBytes);
      if (!read.complete) {
        void read.rest?.cancel().catch(ignore);
        return cached ?? null;
      }
      const doc = parseContractDocument(
        JSON.parse(new TextDecoder().decode(read.bytes)),
      );
      return {
        doc,
        fingerprint: contractFingerprint(doc),
        etag: response.headers.get('etag'),
        fetchedAt: now(),
      };
    } catch {
      return cached ?? null;
    }
  }

  return {
    async load(url: URL): Promise<LoadedDocument | null> {
      const key = `${url.origin}${url.pathname}`;
      const cached = cache.get(key);
      if (cached && now() - cached.fetchedAt < ttlMs) {
        remember(key, cached);
        return cached;
      }
      let pending = inFlight.get(key);
      if (!pending) {
        pending = fetchDocument(key, cached).finally(() =>
          inFlight.delete(key),
        );
        inFlight.set(key, pending);
      }
      const loaded = await pending;
      if (loaded) remember(key, loaded);
      else cache.delete(key);
      return loaded;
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

/** A `skew-contract` reference with a version: a document URL or a bare name. */
interface ContractRef {
  readonly url?: string;
  readonly name?: string;
  readonly v: number;
}

/**
 * Parses one `skew-contract` form: `name; v=2` or `<url>; v=2`. The version is read from the
 * parameters after the name or URL only, never from inside the URL. Null without a version.
 */
function parseContractRef(value: string): ContractRef | null {
  const trimmed = value.trim();
  let subject: { url?: string; name?: string };
  let params: string;
  const linked = /^<([^>]*)>(.*)$/.exec(trimmed);
  if (linked) {
    subject = { url: linked[1] ?? '' };
    params = linked[2] ?? '';
  } else {
    const at = trimmed.indexOf(';');
    const name = (at === -1 ? trimmed : trimmed.slice(0, at)).trim();
    if (!name || /^\d+$/.test(name)) return null;
    subject = { name };
    params = at === -1 ? '' : trimmed.slice(at);
  }
  const version = /(?:^|;)\s*v\s*=\s*(\d+)\s*(?=;|$)/.exec(params.trim());
  if (!version?.[1]) return null;
  return { ...subject, v: Number(version[1]) };
}

/** Splits a header list on commas outside `<…>`, so a document URL may hold one. */
function splitList(header: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < header.length; i++) {
    const c = header[i];
    if (c === '<') depth++;
    else if (c === '>') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      entries.push(header.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(header.slice(start));
  return entries;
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
  for (const entry of splitList(header)) {
    const ref = parseContractRef(entry);
    if (ref && refName(ref) === name) return ref.v;
  }
  return null;
}

/**
 * The contract a reference names: its bare name, or the last segment of its document URL. A
 * document URL should end in the contract's name, as the well-known path does: `…/invoice`, not
 * `…/invoice.json`.
 */
function refName(ref: { url?: string; name?: string }): string | null {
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

/** For a cancel whose failure changes nothing: the stream is being dropped either way. */
function ignore(): void {
  return undefined;
}

function essenceOf(contentType: string | null): string {
  return contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
}

/** JSON, in UTF-8: the only charset JSON may be exchanged in (RFC 8259 §8.1). */
function isUtf8Json(contentType: string | null): boolean {
  const essence = essenceOf(contentType);
  if (essence !== 'application/json' && !essence.endsWith('+json'))
    return false;
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(
    contentType ?? '',
  )?.[1];
  return charset === undefined || charset.toLowerCase() === 'utf-8';
}

/** The opaque part of an entity tag: `abc` of `"abc"` or `W/"abc"`. */
function opaqueTag(etag: string): string {
  return etag.replace(/^W\//, '').replace(/^"|"$/g, '').replace(/"/g, '');
}

/** The upstream's body failed partway: the gateway's answer for a broken upstream. */
function upstreamFailed(response: Response): Response {
  const headers = new Headers({
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    [SKEW_CONTRACT_ERROR_HEADER]: 'upstream',
  });
  appendVary(headers);
  void response.body?.cancel().catch(ignore);
  return new Response('the upstream response failed while it was read', {
    status: 502,
    headers,
  });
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
