import { braidFragmentUrl } from '../protocol.js';
import { concatStreams, Injection, rewriteHtmlStream, StartTag, toReadableStream } from './html-rewrite-stream.js';

/**
 * The composition protocol's HTML transforms, expressed against the owned rewriter.
 *
 * These are the normative behaviors a Braid gateway must implement; the conformance vectors in
 * `transforms.spec.ts` are their oracle, and any second implementation (a native `HTMLRewriter`
 * path on workerd, say) must pass the same vectors before it is allowed to serve traffic.
 */

/** The `<style>` the shell needs for slots and fragment stand-ins to lay out as blocks. */
export const BRAID_SHELL_STYLES =
  '<style>fragment-slot { display: block; }</style>';

/** The shell's CSP nonce for each kind of element the gateway injects; null where none applies. */
export interface CspNonces {
  script: string | null;
  style: string | null;
}

/**
 * The directives that govern a `<script>` or `<style>` element, most specific first: the first one
 * a policy contains is the one the browser enforces for that element, and the rest are ignored.
 * The `-attr` directives are left out on purpose; they govern inline handlers and `style=""`.
 *
 * A browser too old to know `*-src-elem` (Safari before 15.4, Firefox before 108) enforces
 * `*-src` instead, so a shell giving the two different nonces cannot satisfy both generations
 * with one attribute; we follow the spec.
 */
const EFFECTIVE_DIRECTIVES = {
  script: ['script-src-elem', 'script-src', 'default-src'],
  style: ['style-src-elem', 'style-src', 'default-src'],
} as const;

/** A `'nonce-…'` source expression. The keyword is case-insensitive; the value is base64. */
const NONCE_SOURCE = /^'nonce-([A-Za-z0-9+/_-]+={0,2})'$/i;

/** CSP splits on ASCII whitespace only, not on everything `\s` matches. */
const ASCII_WHITESPACE = /[\t\n\f\r ]+/;

/**
 * The shell's CSP nonces, read from its own response headers — one per element type.
 *
 * **The gateway injects inline markup into someone else's document**, and under a strict policy —
 * `script-src 'nonce-…'`, `style-src 'nonce-…'` — anything without the right nonce is dropped
 * silently by the browser. That is the worst possible failure shape: the page renders, the slot
 * layout rule is gone, and nothing in the server logs mentions it.
 *
 * Reading the nonce off the shell's *own* CSP is the only correct source. Minting one here would
 * be worse than useless: a nonce the shell's policy does not list is not trusted, and a nonce
 * reused across responses is not a nonce. If the shell does not send a policy, or sends one
 * without a nonce, the type's nonce is null — an unrestricted page needs no attribute, and a
 * policy using hashes or `'unsafe-inline'` is not ours to second-guess. Only the enforced
 * `Content-Security-Policy` header is read: `-Report-Only` blocks nothing, and a policy in a
 * `<meta>` tag is not seen at all.
 *
 * The header is parsed the way the browser parses it: several `Content-Security-Policy` headers
 * arrive joined by `, `, and each is a separate policy; directives are split on `;`, names are
 * case-insensitive, a token with non-ASCII in it is skipped, and a repeated directive is ignored
 * in favour of the first. Scripts and styles are resolved separately (see
 * {@link EFFECTIVE_DIRECTIVES}), because a shell may well use a different nonce for each, and the
 * specific directive shadows `default-src` even when it names no nonce.
 *
 * **Several policies.** The browser enforces every policy, so a tag must satisfy each of them, yet
 * it carries one `nonce` attribute, and a tag cannot satisfy two different nonces. Policies that
 * name no nonce for the type do not care which one is stamped, so only the nonce-naming ones
 * count: the answer is the first nonce, in policy order, that every one of them lists (a policy may
 * list several). When they share none, no attribute can satisfy them all, and the tag stands or
 * falls on whether the others admit it some other way (a host source for an external script, say).
 * We then take the first nonce of the first policy that names one, rather than nothing: it is
 * still one the shell issued, an extra nonce never makes a tag less allowed, and it satisfies at
 * least that policy. The conflict is the shell's to fix; the gateway cannot.
 */
export function cspNoncesOf(headers: Headers): CspNonces {
  const policies = (headers.get('content-security-policy') ?? '').split(',').map(parsePolicy);
  return { script: nonceFor(policies, EFFECTIVE_DIRECTIVES.script), style: nonceFor(policies, EFFECTIVE_DIRECTIVES.style) };
}

/**
 * The shell's CSP nonce as one value: the script nonce, else the style nonce. Kept for callers of
 * the single-nonce form; {@link cspNoncesOf} is the per-type answer the gateway itself uses.
 */
export function cspNonceOf(headers: Headers): string | null {
  const { script, style } = cspNoncesOf(headers);
  return script ?? style;
}

/** One serialized policy as a map of lower-cased directive name to its source expressions. */
function parsePolicy(serialized: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const token of serialized.split(';')) {
    // eslint-disable-next-line no-control-regex -- the CSP spec's own definition of an ASCII string
    if (/[^\x00-\x7f]/.test(token)) continue;
    const [name = '', ...sources] = token.split(ASCII_WHITESPACE).filter(Boolean);
    const key = name.toLowerCase();
    if (key && !directives.has(key)) directives.set(key, sources);
  }
  return directives;
}

function nonceFor(policies: Map<string, string[]>[], chain: readonly string[]): string | null {
  // the nonces each policy accepts for this type; a policy that names none places no constraint
  const accepted = policies
    .map((policy) => {
      const sources = chain.map((name) => policy.get(name)).find((found) => found !== undefined) ?? [];
      return sources.map((source) => NONCE_SOURCE.exec(source)?.[1]).filter((nonce) => nonce !== undefined);
    })
    .filter((nonces) => nonces.length > 0);

  const [first = [], ...rest] = accepted;
  return first.find((nonce) => rest.every((nonces) => nonces.includes(nonce))) ?? first[0] ?? null;
}

/**
 * Stamps the shell's nonce onto generated inline markup. A no-op when the shell has no nonce.
 *
 * Given one string, every `<script>` and `<style>` gets it. Given {@link CspNonces}, each tag gets
 * its own type's nonce, and a type with none borrows the other's: a nonce that does not match
 * costs nothing, since the browser still checks the tag against the directive's other sources,
 * and it keeps an unrestricted type stamped the way the single-nonce form always stamped it.
 */
export function withNonce(markup: string, nonce: string | CspNonces | null): string {
  if (!nonce) return markup;
  const { script, style } = typeof nonce === 'string' ? { script: nonce, style: nonce } : nonce;
  const forTag = { script: script ?? style, style: style ?? script };
  return markup.replace(/<(script|style)(?=[\s>])/g, (tag, name: 'script' | 'style') => {
    const value = forTag[name];
    return value ? `${tag} nonce="${escapeAttribute(value)}"` : tag;
  });
}

/**
 * The `<style>` that goes inside every fragment's shadow root.
 *
 * It opens with the reset for portals a slot lifts into the top layer (`overlays="top-layer"`,
 * `@braidlabs/core`'s `overlay-layer.ts`), in a cascade layer declared here, first in the shadow
 * root, so it ranks below every layer of the fragment's own and every unlayered rule. The client's
 * slot stylesheet opens with the same rule; the overlays e2e test holds the two together.
 */
export const BRAID_FRAGMENT_STYLES =
  '<style>@layer braid-overlay-reset { :where([data-braid-overlay]) { position: absolute; inset: auto; margin: 0; padding: 0; border: 0; ' +
  'background: none; color: inherit; overflow: visible; width: auto; height: auto; max-width: none; max-height: none; } }' +
  ':host, braid-document, braid-html, braid-body { display: block; } braid-head { display: none; }</style>';

/**
 * Inline event handler content attributes (`onclick`, `onerror`, …).
 *
 * Deliberately `on` + letters only: the browser compiles these into functions **in the document
 * that owns the node**, which for fragment content is the host page — so they are a wrong-realm
 * execution path. Framework binding syntaxes that merely look similar (`on-click`, `x-on:click`,
 * `@click`, `(click)`) contain a non-letter and are left alone; they are interpreted by the
 * fragment's own framework inside the fragment's realm, so removing them would break the app
 * without buying any isolation.
 */
const INLINE_EVENT_HANDLER = /^on[a-z]+$/;

/** The link types that fetch ahead: in a fragment, the host would load the fragment's code a second time. */
const PRELOAD_RELS = new Set(['preload', 'prefetch', 'modulepreload']);

/**
 * Attributes that point at a **subresource** the fragment owns, per element.
 *
 * A fragment's markup ends up in the host page's DOM, so these URLs resolve against the *host*
 * page rather than the fragment — `styles.css` on a host page at `/billing/invoices` would be
 * fetched from `/billing/styles.css`, which belongs to the host. Rewriting them into the
 * fragment's namespace is what makes "the fragment is served through the gateway" true for
 * everything its markup references, not just the code the realm executes.
 *
 * Navigation targets (`a[href]`, `form[action]`, `area[href]`) are deliberately absent: those
 * are page navigations, and in bound mode they belong to the host's URL space. `base[href]` is
 * absent too — it is what the fragment's own router reads to know its base path, and rewriting
 * it into the namespace would break routing.
 */
const SUBRESOURCE_ATTRIBUTES: Record<string, readonly string[]> = {
  audio: ['src'],
  embed: ['src'],
  iframe: ['src'],
  img: ['src', 'srcset'],
  input: ['src'],
  link: ['href'],
  object: ['data'],
  script: ['src'],
  source: ['src', 'srcset'],
  track: ['src'],
  use: ['href'],
  video: ['src', 'poster'],
};

const SRCSET_ATTRIBUTES = new Set(['srcset']);

/**
 * The attribute each frame-like element loads a document from.
 *
 * A frame's document is a realm of its own, but a `javascript:` URL — or an `iframe[srcdoc]` —
 * gives it the *host's* origin, with markup the fragment wrote: it runs on parse, before any
 * client code, and `parent` is the host page. Verified executing for `iframe` on both the pierced
 * and the client-boot paths; Chromium does not run `javascript:` in `embed`/`object`, which are
 * covered anyway rather than trusting that to hold in every engine. `data:` and `blob:` are refused
 * alongside it: no served markup has a use for a `blob:` URL, and a document inlined in a `data:`
 * URL is the same markup-as-code shape.
 */
const FRAME_SOURCE_ATTRIBUTES: Record<string, string> = {
  embed: 'src',
  iframe: 'src',
  object: 'data',
};

/**
 * Prepares a fragment's HTML for life inside the host page:
 *
 * - the doctype is stripped (a nested doctype makes some parsers choke, and it materializes
 *   nothing in the DOM anyway);
 * - `<html>`/`<head>`/`<body>` become `braid-html`/`braid-head`/`braid-body`, because the DOM
 *   forbids duplicates of those singletons and would silently drop them;
 * - every `<script>` is neutralized (`type="inert"`, real type parked in `data-script-type`) so
 *   it cannot execute in the host's JS context — the client activates it in the fragment's realm;
 * - script preload/prefetch/modulepreload links become `rel="inert-*"` so they don't trigger a
 *   duplicate load in the host context;
 * - inline event handler attributes are removed, and `<meta http-equiv="refresh">` is defanged;
 * - frames whose document the markup supplies inline — `iframe[srcdoc]`, or a `javascript:`,
 *   `data:` or `blob:` URL on `iframe`/`embed`/`object` — lose that attribute.
 *
 * This is the server half of the born-inert invariant, and the handler, meta-refresh and frame
 * rules are what make the invariant true rather than merely true-of-`<script>`: **no code a
 * fragment's markup carries inline can execute outside the fragment's realm or navigate the host
 * page.** Handlers, meta refresh, `srcdoc` and `javascript:` frames were each verified taking
 * effect in the host page before this transform handled them; `data:` and `blob:` frames are
 * refused alongside them (see {@link FRAME_SOURCE_ATTRIBUTES}). Whatever is removed is named in a
 * `data-braid-blocked` attribute on the tag, so a fragment that loses something can see why.
 *
 * A frame that *loads* a document from the fragment's namespace is not inline code and is left
 * alone: it runs the fragment's own code with the host's origin, as its realm already does. That
 * is the trusted tier's model, not a gap in this transform — see docs/braid-fragment-markup.md.
 *
 * Still not neutralized, because they require a user to click rather than executing on parse:
 * `javascript:` URLs on links (`a[href]`, `area[href]`) and form `action`s. Those remain within the
 * trusted tier's stated model — a trusted fragment can navigate the page a user clicks through —
 * and are called out in the security section of the README.
 */
export function prepareFragmentHtml(
  body: ReadableStream<Uint8Array>,
  options: {
    fragmentId: string;
    basePath?: string;
    /** Called with each script the fragment will load from its own namespace, for prefetch hints. */
    onScript?: (script: ScriptHint) => void;
  },
): ReadableStream<Uint8Array> {
  // every subresource is re-rooted under this: the fragment's namespace, at the gateway's mount
  const fragmentRoot = braidFragmentUrl(options.fragmentId, '', '', options.basePath);

  // Only the fragment's own scripts: a hint for any other url would have the host page fetch
  // whatever a fragment names, and it would warm nothing the realm is going to ask for.
  const hint = (href: string | null, crossorigin: string | null) => {
    if (href?.startsWith(`${fragmentRoot}/`)) options.onScript?.({ href, crossorigin });
  };

  // The fragment's own <base href>, which its subresource URLs resolve against. It appears in
  // <head> before anything that references it, so tracking it as the stream passes is enough.
  let fragmentBaseHref = '/';

  return rewriteHtmlStream(body, {
    stripDoctype: true,
    // fragment markup goes inside someone else's document: read one way only, and kept inside its element
    contain: true,
    handlers: {
      '*': {
        element(tag) {
          // before the handlers go: the onload (or Angular's ngCspMedia) says which media the sheet is really for
          if (tag.tagName === 'link') applyDeferredStylesheetMedia(tag);
          for (const attributeName of tag.attributeNames) {
            if (INLINE_EVENT_HANDLER.test(attributeName)) {
              tag.removeAttribute(attributeName);
            }
          }
          blockInlineFrameDocuments(tag);
          rewriteSubresourceUrls(tag, fragmentRoot, fragmentBaseHref);
        },
      },
      base: {
        element(tag) {
          // read, never rewrite: this is what the fragment's router reads as its base path
          const href = tag.getAttribute('href');
          if (href) fragmentBaseHref = href;
        },
      },
      html: { element: (tag) => void (tag.tagName = 'braid-html') },
      head: { element: (tag) => void (tag.tagName = 'braid-head') },
      body: { element: (tag) => void (tag.tagName = 'braid-body') },
      script: {
        element(tag) {
          const type = tag.getAttribute('type');
          // after the wildcard handler, so this is the namespaced url the realm will request
          // module scripts are fetched in CORS mode whether or not they say so; `nomodule` ones never
          // are, by any browser that runs modules
          const crossorigin = tag.getAttribute('crossorigin');
          if (!tag.attributeNames.includes('nomodule')) {
            hint(tag.getAttribute('src'), type === 'module' ? (crossorigin ?? '') : crossorigin);
          }
          if (type) tag.setAttribute('data-script-type', type);
          tag.setAttribute('type', 'inert');
        },
      },
      link: {
        element(tag) {
          const rel = tag.getAttribute('rel');
          const href = tag.getAttribute('href');
          const crossorigin = tag.getAttribute('crossorigin');
          // `inert-*` is Braid's own marker for a link it neutralized; markup that arrives with it
          // already set would be revived by the client as though the gateway had written it. The
          // value is decoded as the browser decodes it (`&#105;nert-…` is the marker too), and one
          // the rewriter cannot decode for certain was removed before this could read it.
          if (rel !== null && /\binert-/i.test(rel)) {
            tag.setAttribute('rel', `blocked-${rel}`);
            tag.setAttribute('data-braid-blocked', 'rel');
            return;
          }
          // rel is a list of ASCII-case-insensitive tokens: `PRELOAD`, ` preload` and `preload
          // stylesheet` all preload
          const tokens = (rel ?? '').split(/[\t\n\f\r ]+/).filter(Boolean);
          const lowered = tokens.map((token) => token.toLowerCase());
          if (!lowered.some((token) => PRELOAD_RELS.has(token))) return;
          if (tokens.length > 1) {
            // neutralized, but not the single marker the client revives: the other tokens still apply
            tag.setAttribute('rel', tokens.map((token, index) => (PRELOAD_RELS.has(lowered[index]) ? `inert-${lowered[index]}` : token)).join(' '));
            return;
          }
          const [kind] = lowered;
          if (kind === 'modulepreload') hint(href, crossorigin ?? '');
          if (kind === 'preload' && tag.getAttribute('as')?.toLowerCase() === 'script') hint(href, crossorigin);
          tag.setAttribute('rel', `inert-${kind}`);
        },
      },
      meta: {
        element(tag) {
          // a meta refresh anywhere in the page navigates the whole host document, throwing away
          // the shell and every other fragment on it
          if (tag.getAttribute('http-equiv')?.trim().toLowerCase() !== 'refresh') return;
          tag.removeAttribute('http-equiv');
          tag.setAttribute('data-braid-blocked', 'meta-refresh');
        },
      },
    },
  });
}

/** A plain media query list (range syntax included): no quote or `&`, nothing to smuggle out of an attribute. */
const PLAIN_MEDIA = /[\w\s(),:.<>=/-]+/;
const PLAIN_MEDIA_ONLY = new RegExp(`^${PLAIN_MEDIA.source}$`);

/**
 * The media an `onload="this.media='…'"` handler switches a stylesheet to.
 *
 * Captured only when the value is a {@link PLAIN_MEDIA plain media query list}, so the result is
 * the same either way the browser would read it. The `this.onload=null` reset is accepted before
 * or after.
 */
const DEFERRED_STYLESHEET_ONLOAD = new RegExp(
  `^\\s*(?:this\\.onload\\s*=\\s*null\\s*;\\s*)?this\\.media\\s*=\\s*(['"])(${PLAIN_MEDIA.source})\\1\\s*(?:;\\s*this\\.onload\\s*=\\s*null\\s*)?(?:;\\s*)?$`,
);

/**
 * Longer than any real deferred-media attribute. The onload pattern is linear — no two whitespace
 * runs are separated by only optional tokens, which made an earlier version quadratic on a long
 * run of spaces — but a fragment's attribute is unbounded input, so it is not trusted to stay that way.
 */
const MAX_DEFERRED_MEDIA_ATTRIBUTE = 512;

/**
 * Applies the media a deferred stylesheet would have switched itself to once loaded.
 *
 * `<link rel="stylesheet" media="print" onload="this.media='all'">` is how Angular (through its
 * critical-CSS inliner) and others load a stylesheet without blocking render: the sheet is fetched
 * as print-only, and the handler promotes it once it arrives. The handler is an inline event
 * handler, which this transform removes — so without this, the sheet would stay print-only and
 * the fragment would render unstyled. Writing the promoted media up front costs only the
 * non-blocking load, which a fragment's shadow root does not get anyway.
 *
 * Angular before 22.2 with a CSP nonce writes `ngCspMedia="all"` instead of the handler, and a
 * nonce'd script copies it into `media` from a capture-phase `load` listener on the document. In a
 * fragment that script runs only once the realm boots, while the link starts loading as soon as it
 * is in the host's shadow root: a sheet that arrives first — a cache hit, say — loads before
 * anything is listening, and stays print-only. The attribute is applied here instead, and removed
 * so nothing applies it twice. A value that is not plain media falls back to the onload, if any.
 *
 * A `media="print"` link with neither is a real print stylesheet and is left alone.
 */
function applyDeferredStylesheetMedia(tag: StartTag): void {
  if (!/(?:^|\s)stylesheet(?:\s|$)/i.test(tag.getAttribute('rel') ?? '')) return;
  const cspMedia = tag.getAttribute('ngcspmedia')?.trim();
  if (cspMedia && cspMedia.length <= MAX_DEFERRED_MEDIA_ATTRIBUTE && PLAIN_MEDIA_ONLY.test(cspMedia)) {
    tag.setAttribute('media', cspMedia);
    tag.removeAttribute('ngcspmedia');
    return;
  }
  const onload = tag.getAttribute('onload') ?? '';
  if (onload.length > MAX_DEFERRED_MEDIA_ATTRIBUTE) return;
  const media = DEFERRED_STYLESHEET_ONLOAD.exec(onload)?.[2];
  if (media) tag.setAttribute('media', media.trim());
}

/**
 * Removes a frame's document when the markup supplies it inline instead of naming one to load,
 * marking the tag with what was removed.
 *
 * An allowlist, not a `javascript:` check: a scheme is refused unless it is known to load a
 * document by URL. The value is decoded as the browser decodes it — an entity-spelled scheme
 * (`&#106;avascript:`) is `javascript:` here too — and one with a reference the rewriter cannot
 * decode for certain is removed before this reads it (see the rewriter's `contain`).
 */
function blockInlineFrameDocuments(tag: StartTag): void {
  // own properties only: a tag named `constructor` is not a frame
  const sourceAttribute = Object.hasOwn(FRAME_SOURCE_ATTRIBUTES, tag.tagName) ? FRAME_SOURCE_ATTRIBUTES[tag.tagName] : undefined;
  if (!sourceAttribute) return;

  const blocked: string[] = [];

  const source = tag.getAttribute(sourceAttribute);
  if (source !== null && !loadsDocumentByUrl(source)) {
    tag.removeAttribute(sourceAttribute);
    blocked.push(sourceAttribute);
  }

  // by name, not value: a valueless `srcdoc` reads as null, and still overrides `src`
  if (tag.tagName === 'iframe' && tag.attributeNames.includes('srcdoc')) {
    tag.removeAttribute('srcdoc');
    blocked.push('srcdoc');
  }

  if (blocked.length) tag.setAttribute('data-braid-blocked', blocked.join(' '));
}

/** Whether a frame URL names a document to fetch (or none), rather than carrying one inline. */
function loadsDocumentByUrl(rawUrl: string): boolean {
  const url = asUrlParserReadsIt(rawUrl).toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(url)?.[1];
  return scheme === undefined || scheme === 'http' || scheme === 'https' || url === 'about:blank';
}

/**
 * A URL as the WHATWG URL parser sees it before reading a scheme: tabs and newlines removed
 * anywhere, C0 controls and spaces trimmed from both ends. `String#trim` models neither.
 */
function asUrlParserReadsIt(rawUrl: string): string {
  const url = rawUrl.replace(/[\t\n\r]/g, '');
  let start = 0;
  let end = url.length;
  while (start < end && url.charCodeAt(start) <= 0x20) start++;
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end--;
  return url.slice(start, end);
}

/** Rewrites a tag's subresource URLs into the fragment's namespace. */
function rewriteSubresourceUrls(tag: StartTag, fragmentRoot: string, baseHref: string): void {
  const attributes = Object.hasOwn(SUBRESOURCE_ATTRIBUTES, tag.tagName) ? SUBRESOURCE_ATTRIBUTES[tag.tagName] : undefined;
  if (!attributes) return;

  for (const attributeName of attributes) {
    const value = tag.getAttribute(attributeName);
    if (!value) continue;

    const rewritten = SRCSET_ATTRIBUTES.has(attributeName)
      ? rewriteSrcset(value, fragmentRoot, baseHref)
      : namespaceUrl(value, fragmentRoot, baseHref);

    if (rewritten !== null) {
      tag.setAttribute(attributeName, rewritten);
    }
  }
}

/**
 * Maps one URL into the fragment's namespace, or returns null to leave it untouched.
 *
 * Left alone: anything with a scheme (`https:`, `data:`, `blob:`), protocol-relative URLs, and
 * pure fragment identifiers — none of those are the fragment's own subresources.
 */
function namespaceUrl(rawUrl: string, fragmentRoot: string, baseHref: string): string | null {
  const url = rawUrl.trim();
  if (!url || url.startsWith('#') || url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return null;
  }
  // already inside the namespace (a fragment that writes its own re-rooted URLs): leave it
  if (url === fragmentRoot || url.startsWith(`${fragmentRoot}/`)) return null;

  // resolve exactly as the browser would have in the fragment's own document, then re-root it
  const resolved = new URL(url, `http://braid.invalid${baseHref.startsWith('/') ? baseHref : `/${baseHref}`}`);
  return `${fragmentRoot}${resolved.pathname}${resolved.search}${resolved.hash}`;
}

/** Rewrites each candidate in a `srcset`, preserving its density/width descriptors. */
function rewriteSrcset(value: string, fragmentRoot: string, baseHref: string): string | null {
  const candidates = value.split(',');
  let changed = false;

  const rewritten = candidates.map((candidate) => {
    const match = /^(\s*)(\S+)(\s*.*)$/.exec(candidate);
    if (!match) return candidate;

    const [, leading, url, descriptor] = match;
    const namespaced = namespaceUrl(url, fragmentRoot, baseHref);
    if (namespaced === null) return candidate;

    changed = true;
    return `${leading}${namespaced}${descriptor}`;
  });

  return changed ? rewritten.join(',') : null;
}

/** A script a fragment will load, for a preload hint in the host document. */
export interface ScriptHint {
  href: string;
  /**
   * The CORS mode the realm will fetch it in: null for none, `''` for anonymous, or the explicit
   * value. The hint has to match or the HTTP cache will not answer the realm's request with it.
   */
  crossorigin: string | null;
}

/**
 * Prefetch hints for a pierced fragment's scripts, emitted in its shadow root after its content —
 * where the list is complete, and outside the `<braid-document>` the fragment sees as its own.
 *
 * A pierced fragment's scripts are inert until the client boots it, which means after the host's
 * own JavaScript has loaded, the realm has booted, and the handshake has run. These start the
 * downloads while the rest of the page is still parsing. The realm is a separate document, so it
 * benefits through the HTTP cache: cacheable assets (content-hashed bundles, normally) gain a round
 * trip or more.
 *
 * `prefetch`, not `preload`: the host document never uses these itself, so a preload is reported
 * as unused on every page, and it is fetched at high priority mid-body, ahead of the shell's own
 * images. A prefetch is idle-priority and silent, and measured the same gain.
 */
export function scriptPrefetchHints(scripts: readonly ScriptHint[]): string {
  return [...new Map(scripts.map((script) => [script.href, script])).values()]
    .map(({ href, crossorigin }) => {
      const cors = crossorigin === null ? '' : crossorigin ? ` crossorigin="${escapeAttribute(crossorigin)}"` : ' crossorigin';
      return `<link rel="prefetch" href="${escapeAttribute(href)}"${cors}>`;
    })
    .join('');
}

export interface PierceTarget {
  fragmentId: string;
  /**
   * The fragment's prepared content (see {@link prepareFragmentHtml}), or null to pierce
   * nothing — the slot is left for the client to fill by fetching (the `omit`/`placeholder`
   * failure fallbacks).
   */
  content: ReadableStream<Uint8Array> | null;
  /** Set as `data-braid-fallback` on the slot when content is omitted, for skeleton styling. */
  fallbackReason?: string;
  /**
   * Markup emitted in the shadow root after `<braid-document>`, once `content` has been fully streamed (and so after
   * anything collected while streaming it is known). Used for {@link scriptPrefetchHints}.
   */
  after?: () => string;
  /**
   * The path the manifest says this fragment's content lives at, for unbound fragments.
   *
   * The host's own template is what tells the client where to mount an unbound fragment, so this is
   * carried only to check the two against each other. Declaring it in both places is the accepted
   * cost of the slot working identically whether or not the page was pierced; warning on
   * disagreement is what stops that duplication from drifting in silence.
   */
  src?: string;
  /**
   * Whether the fragment renders the page's route (a screen) rather than sitting at a fixed `src`
   * (a widget). Only a routed fragment may fill an outlet — see {@link pierceShellHtml}.
   */
  bound?: boolean;
}

/**
 * A fragment whose response has not arrived yet.
 *
 * The shell streams on without it; the stream waits for `settled` only when it reaches this
 * fragment's slot (or, for a shell with no slot, the end of `<body>`).
 */
export interface PendingPierceTarget extends Pick<PierceTarget, 'fragmentId' | 'src' | 'bound'> {
  settled: Promise<Pick<PierceTarget, 'content' | 'fallbackReason' | 'after'>>;
  /**
   * Stream past this fragment's slot if it has not settled by the time the stream reaches it, and
   * send its markup at the end of the document instead. See the manifest's `stream`.
   */
  outOfOrder?: boolean;
}

/**
 * The element that carries a fragment's late markup, sent at the end of the document.
 *
 * Hidden, so a page without JavaScript shows the slot's skeleton rather than the fragment at the
 * foot of the page; the client runtime defines it and moves its shadow root's content into the
 * slot it names (see `@braidlabs/core`'s `late-content.ts`).
 */
export const BRAID_LATE_TAG = 'braid-late';

/**
 * Closes a `<braid-late>` with content. The client delivers late markup when this is parsed: by then
 * the declarative shadow root before it is attached, which it is not when `<braid-late>`'s own start
 * tag is — the moment its element callbacks run if the runtime is already loaded.
 */
export const BRAID_LATE_END_TAG = 'braid-late-end';

export interface PierceOptions {
  /** The shell application's HTML. */
  shell: ReadableStream<Uint8Array>;
  /** The fragments to pierce into this document, in registration order. */
  fragments: (PierceTarget | PendingPierceTarget)[];
  /**
   * Markup appended inside `<head>`, after the shell styles. Used for the optional web-vitals
   * collector; empty for every other deployment, which is why it is a string the caller composes
   * rather than a telemetry-shaped option this layer would have to know about.
   */
  headScript?: string;
  /**
   * The shell's CSP nonce — one string for every tag, or one per element type — so injected
   * inline markup survives a strict policy. See {@link cspNoncesOf} for why it must come from the
   * shell rather than be minted here.
   */
  nonce?: string | CspNonces | null;
}

/**
 * Pierces a fragment into the shell's HTML stream.
 *
 * The fragment's server-rendered content is injected into the matching `<fragment-slot>` as a
 * declarative shadow root, so the browser parses it into exactly the shape the client runtime
 * would have built — the slot then adopts it instead of fetching, and the fragment paints as
 * part of the shell's first response rather than a round trip later.
 *
 * Injection is stream-interleaved: the shell streams out until the slot is reached, the
 * fragment's stream is spliced in as it arrives, then the rest of the shell follows.
 *
 * If the shell contains no matching slot, the fragment is appended before `</body>` (or at the
 * end of the document — `</body>` is optional in HTML and often omitted) inside a slot element
 * the gateway creates. This keeps piercing working for shells that haven't been marked up yet.
 *
 * **Outlets.** A `<fragment-slot outlet>` with no `name` takes the first routed (bound) fragment,
 * in registration order, that no earlier named slot has claimed, and is given that fragment's
 * name. That lets a shell that composes many teams' routes declare one place for "whatever this
 * page is" instead of a slot per fragment id. The stream cannot look ahead, so a named slot
 * *after* the outlet is too late for a fragment the outlet already took: it is unnamed and marked
 * `data-braid-in-outlet`, so the client does not boot a second copy, and the gateway warns. Unbound
 * widgets never fill an outlet: they have a `src` and a place of their own. Neither does an
 * untrusted or contract slot. Each further outlet takes the next routed match. The rewriter does
 * not track `<template>`, so an outlet inside one claims a fragment like any other.
 */
export function pierceShellHtml(options: PierceOptions): ReadableStream<Uint8Array> {
  const { shell, headScript, nonce } = options;

  const pending = new Map(options.fragments.map((fragment) => [fragment.fragmentId, fragment]));
  /** Fragments an outlet took, so a named slot that asks for one later can be told why it is empty. */
  const inOutlet = new Set<string>();
  let stylesInjected = false;
  /** Fragments that have answered, so a slot can tell without waiting whether it would have to wait. */
  const settledIds = new Set<string>();
  for (const fragment of options.fragments) {
    if ('settled' in fragment) void fragment.settled.then(() => settledIds.add(fragment.fragmentId), () => undefined);
  }
  /**
   * Whether a fragment has answered, or answers within one more turn of the event loop. The grace
   * turn keeps a fragment that is effectively instant — one that answered while the shell's first
   * chunk was still being parsed — inline, where it causes no layout shift, instead of deferring it.
   */
  const settlesSoon = (target: PendingPierceTarget): Promise<boolean> =>
    settledIds.has(target.fragmentId)
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          const timer = setTimeout(() => resolve(settledIds.has(target.fragmentId)), 0);
          void target.settled.then(
            () => {
              clearTimeout(timer);
              resolve(true);
            },
            () => undefined,
          );
        });

  /** Slots the stream went past; their markup follows at the end of the document. */
  const late: PendingPierceTarget[] = [];
  /**
   * Pairs each deferred slot with its late markup. Minted per response, so markup the gateway did not
   * write — a fragment's own `<braid-late>`, or anything injected into the page — cannot know it and
   * cannot fill another fragment's slot.
   */
  let lateToken: string | undefined;

  const settle = async (target: PierceTarget | PendingPierceTarget): Promise<PierceTarget> =>
    'settled' in target
      ? {
          fragmentId: target.fragmentId,
          ...(target.src === undefined ? {} : { src: target.src }),
          ...(target.bound === undefined ? {} : { bound: target.bound }),
          ...(await target.settled),
        }
      : target;

  const shadowRoot = (target: PierceTarget): Injection[] => [
    '<template shadowrootmode="open">',
    BRAID_FRAGMENT_STYLES,
    // the host's slot="header" child shows from the first paint, before the client has booted
    '<slot name="header"></slot>',
    '<braid-document>',
    target.content ?? '',
    '</braid-document>',
    ...(target.after ? [lazyText(target.after)] : []),
    '</template>',
  ];

  /** A slot element the gateway creates because the shell didn't mark one up. */
  const orphanSlot = (target: PierceTarget): Injection =>
    concatStreams([
      `<fragment-slot name="${escapeAttribute(target.fragmentId)}"` +
        // A slot the gateway invents has no template to have declared `src`, so the manifest's is
        // the only source there is.
        `${target.src ? ` src="${escapeAttribute(target.src)}"` : ''} data-braid-pierced="">`,
      ...shadowRoot(target),
      '</fragment-slot>',
    ]);

  /** Every fragment that never found a slot, appended in registration order. */
  const remainingOrphans = async (): Promise<Injection | undefined> => {
    const remaining = [...pending.values()];
    pending.clear();
    const orphans = (await Promise.all(remaining.map(settle))).filter((target) => target.content);
    return orphans.length ? concatStreams(orphans.map(orphanSlot)) : undefined;
  };

  /**
   * The markup of every slot the stream went past, each sent as soon as its response headers are in,
   * in that order — so a fragment that has answered is not held up behind one that has not. (Its
   * body still streams in full before the next is sent.) A fragment with nothing to show still gets
   * an element, marked empty, which tells the client to boot that slot itself now rather than wait
   * for the document to finish.
   */
  const lateContent = (): Injection | undefined => {
    const waiting = late.splice(0);
    if (!waiting.length) return undefined;
    const token = escapeAttribute(lateToken!);
    return toReadableStream(
      (async function* () {
        // `settle` is not meant to reject, but if preparing a fragment ever throws, that one slot
        // boots client-side rather than the whole tail of the document being lost
        const inFlight = new Map(
          waiting.map((target) => [
            target.fragmentId,
            settle(target).catch((): PierceTarget => ({ fragmentId: target.fragmentId, content: null })),
          ]),
        );
        while (inFlight.size) {
          const target = await Promise.race(inFlight.values());
          inFlight.delete(target.fragmentId);
          const open = `<${BRAID_LATE_TAG} for="${escapeAttribute(target.fragmentId)}" token="${token}"`;
          if (!target.content) {
            const reason = target.fallbackReason ? ` data-braid-fallback="${escapeAttribute(target.fallbackReason)}"` : '';
            yield* readAll(concatStreams([`${open} data-braid-empty=""${reason} hidden></${BRAID_LATE_TAG}>`]));
            continue;
          }
          yield* readAll(
            concatStreams([
              `${open} hidden>`,
              ...shadowRoot(target),
              `<${BRAID_LATE_END_TAG}></${BRAID_LATE_END_TAG}></${BRAID_LATE_TAG}>`,
            ]),
          );
        }
      })(),
    );
  };

  /** Orphans, then late content: both belong at the end of the document. */
  const endOfDocument = async (): Promise<Injection | undefined> => {
    const parts = [await remainingOrphans(), lateContent()].filter((part): part is Injection => part !== undefined);
    return parts.length ? concatStreams(parts) : undefined;
  };

  return rewriteHtmlStream(shell, {
    handlers: {
      head: {
        element(tag) {
          if (stylesInjected) return;
          stylesInjected = true;
          // Styles first: the slot layout rules must land before any fragment content is parsed,
          // and an async measurement script must never be what delays them.
          tag.prepend(withNonce(BRAID_SHELL_STYLES + (headScript ?? ''), nonce ?? null));
        },
      },

      'fragment-slot': {
        element(tag) {
          const name = tag.getAttribute('name');

          // a bare `outlet` has no value, so ask whether it is present rather than what it says
          if (!name && tag.attributeNames.includes('outlet')) {
            // an untrusted or contract slot never takes pierced content, so it cannot be an outlet
            if (tag.getAttribute('trust') === 'untrusted' || tag.getAttribute('adapter') === 'contract') return;
            const routed = [...pending.values()].find((target) => target.bound);
            if (!routed) return;
            pending.delete(routed.fragmentId);
            inOutlet.add(routed.fragmentId);
            // named, so the client boots exactly what was pierced into it
            tag.setAttribute('name', routed.fragmentId);
            return pierceSlot(tag, routed);
          }

          const unsettled = name ? pending.get(name) : undefined;
          // synchronous unless this slot is one being pierced: only those wait
          if (!unsettled) {
            if (name && inOutlet.has(name)) {
              // Unnamed so the client leaves it alone: two instances of one routed fragment would be
              // two routers on one URL. The attribute says where the fragment went instead.
              tag.removeAttribute('name');
              tag.setAttribute('data-braid-in-outlet', name);
              console.warn(
                `braid-gateway: a <fragment-slot name="${name}"> comes after the outlet that already ` +
                  `holds "${name}", so it is left empty — move the named slot before the outlet, or remove it`,
              );
            }
            return;
          }
          pending.delete(unsettled.fragmentId);
          return pierceSlot(tag, unsettled);
        },
      },

      body: {
        async endTag(tag) {
          const end = await endOfDocument();
          if (end) tag.before(end);
        },
      },
    },

    // `</body>` is optional in HTML and frequently omitted — this is the safety net
    onEnd: endOfDocument,
  });

  /** Fills a pierced slot once its fragment has settled. The one place the stream waits for it. */
  async function pierceSlot(tag: StartTag, unsettled: PierceTarget | PendingPierceTarget): Promise<void> {
    const declared = tag.getAttribute('src');
    if (unsettled.src && declared && declared !== unsettled.src) {
      // Two sources of truth that disagree: the gateway pierced content from one path while
      // the client will boot the fragment at another, so the widget changes under the user
      // the moment it hydrates. Cheap to say, and invisible otherwise.
      console.warn(
        `braid-gateway: slot for fragment "${unsettled.fragmentId}" declares src="${declared}" ` +
          `but its manifest declares src="${unsettled.src}" — the pierced content and the client ` +
          `boot would come from different paths`,
      );
    }
    if (unsettled.src && !declared) tag.setAttribute('src', unsettled.src);

    if ('settled' in unsettled && unsettled.outOfOrder && !(await settlesSoon(unsettled))) {
      // Waiting here would hold up everything after the slot. Mark it, so the client waits for the
      // late markup instead of fetching, and stream on.
      lateToken ??= crypto.randomUUID();
      tag.setAttribute('data-braid-deferred', lateToken);
      late.push(unsettled);
      return;
    }

    // everything before the slot is already out
    const target = await settle(unsettled);

    if (!target.content) {
      // nothing to pierce: mark the slot so the page can style a skeleton, and let the
      // client runtime fetch the fragment itself
      if (target.fallbackReason) tag.setAttribute('data-braid-fallback', target.fallbackReason);
      return;
    }

    tag.setAttribute('data-braid-pierced', '');
    for (const part of shadowRoot(target)) {
      tag.prepend(part);
    }
  }
}

/**
 * A stream whose text is computed when it is first read, not when it is built — so it can describe
 * what the injections before it streamed. A zero high-water mark is what keeps `pull` from running
 * eagerly at construction.
 */
function lazyText(text: () => string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const value = text();
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

/** Every chunk of a stream, for re-yielding inside another generator. */
async function* readAll(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
