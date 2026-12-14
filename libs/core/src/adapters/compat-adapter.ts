/*!
 * @license MIT
 * Contains code derived from web-fragments, https://github.com/web-fragments/web-fragments
 * Modifications copyright (c) 2026 the Braid authors, also under the MIT License (see LICENSE).
 *
 * Copyright (c) Web Fragment Authors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { AdapterBootContext, InstalledAdapter } from './adapter.js';
import { CompatShadowRoot, compatMetadataSymbol } from '../compat/metadata.js';
import { initializeRealmContext } from '../compat/realm-patches.js';
import { executeScriptsInFragmentContent, markStartedInPlace } from '../compat/script-execution.js';
import { installRealmGlobals } from '../compat/shared-globals.js';
import { isDevMode } from '../config.js';
import { trustedHTML, trustedScript } from '../trusted-types.js';

/**
 * The compat adapter — the emulation layer, contained.
 *
 * For apps that cannot be told anything (the legacy monolith mid-migration), this adapter
 * provides the full web-fragments-style illusion: the fragment's code believes it owns the whole
 * browser, while its DOM lives in the host page's shadow root and its JS runs in a hidden
 * same-origin realm iframe. All interception is confined to the fragment's own realm and
 * boundary; the host page is never patched.
 *
 * This is the only adapter shipped in this build, and the default (see `DEFAULT_ADAPTER`):
 * a manifest that doesn't declare an adapter gets this one, so being a fragment requires zero
 * app-code changes — config only.
 */
export const compatAdapter: InstalledAdapter = {
  name: 'compat',
  realmKind: 'compat-http',
  installsRealmGlobals: true,

  async boot(ctx: AdapterBootContext): Promise<void> {
    const { fragmentId, shadowRoot, contentRoot, realm, html, pierced, bound, sharedGlobals, storagePartition, htmlPolicy, realmGlobals, signal } =
      ctx;

    const fragmentShadowRoot = Object.assign(shadowRoot, {
      [compatMetadataSymbol]: { documentReadyState: 'loading' as DocumentReadyState },
    }) as CompatShadowRoot;

    if (!pierced) {
      // The gateway prepared this markup exactly as it prepares pierced content — singletons
      // renamed, scripts neutralized, subresource URLs re-rooted — so the client only has to
      // parse it. Re-applying those transforms here would be actively harmful: neutralizing an
      // already-inert script would record `inert` as its "real" type and it would never run.
      const content = parseFragmentContent(html ?? '', contentRoot.ownerDocument);

      // Insert the (fully inert) content before the boundary exists; the boundary stamps the
      // whole tree when it is created below — same order as the pierced flow.
      contentRoot.appendChild(content);
    }

    // The abort controller tears down every listener/observer the compat machinery installs;
    // it aborts when the fragment unmounts (slot disconnect) or the realm unloads.
    const fragmentAbortController = new AbortController();
    signal.addEventListener('abort', () => fragmentAbortController.abort(), { once: true });

    // Install the full compat illusion onto the realm (window patches, document facade,
    // boundary stamping, born-inert scripts).
    const realmContext = initializeRealmContext(
      realm,
      fragmentShadowRoot,
      contentRoot,
      bound,
      fragmentAbortController,
      sharedGlobals ?? [],
      storagePartition,
      htmlPolicy,
    );

    // after the realm patches, so a name they define is not replaced; before any fragment script
    if (realmGlobals) installRealmGlobals(realm.window, realmGlobals, fragmentId);

    // Now activate the fragment's scripts, in document order, in the realm's JS context.
    executeScriptsInFragmentContent(contentRoot, realm.document);

    // The fragment's own code has run, so its router has resolved whatever initial route it was
    // going to resolve. From here a navigation is the user's, and a bound fragment may drive the
    // host URL with it.
    realmContext.bootComplete();

    // Replicate the document lifecycle the fragment would observe standalone.
    fragmentShadowRoot[compatMetadataSymbol].documentReadyState = 'interactive';
    contentRoot.dispatchEvent(new Event('readystatechange', { bubbles: false, cancelable: false }));
    contentRoot.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true, cancelable: false }));

    // The window load event waits for the fragment's images, as a standalone document's would. By
    // now all styles and scripts have loaded, so images are the main kind of resource to wait for.
    //
    // Not awaited: boot is done once the fragment's code has run, and the slot reports ready on
    // boot. Holding that for every image — a hero banner, or a lazy one that may never load —
    // delays readiness for something the fragment observes on its own timeline anyway.
    void imagesSettled(contentRoot).then(() => {
      // Wrap the event into a task so we don't execute too early in case there are no images.
      setTimeout(() => {
        if (signal.aborted) return;
        fragmentShadowRoot[compatMetadataSymbol].documentReadyState = 'complete';
        contentRoot.dispatchEvent(new Event('readystatechange', { bubbles: false, cancelable: false }));
        realm.window.dispatchEvent(new Event('load', { bubbles: false, cancelable: false }));

        if (isDevMode()) {
          console.debug(`[braid:${fragmentId}] compat fragment loaded`, { shadowRoot: fragmentShadowRoot });
        }
      });
    });
  },
};

/**
 * Parses gateway-prepared fragment markup into nodes owned by the host document.
 *
 * The markup arrives already transformed (`braid-html`/`braid-head`/`braid-body` stand-ins,
 * inert scripts, namespaced subresource URLs), so this only parses and adopts it — parsing
 * happens in a template's content, where nothing executes.
 *
 * It is parsed in the structure a pierced fragment's markup is: inside a `<braid-document>` in a
 * template, in the host document. The gateway writes fragment markup to be read one way there (see
 * the gateway's `open-elements.ts`), and a parse anywhere else could read it another — a `DOMParser`
 * document starts at the top of a document, where a leading `<style>` goes to a `<head>` that is
 * then lost, and nested forms and table text follow other rules. (A template's content is parsed with
 * scripting off where a pierced fragment has it on; that changes only `<noscript>`, which the gateway
 * removes.)
 *
 * The fragment's root is `braid-html` when the gateway saw a full document, and a wrapper is
 * synthesized when it saw a bare markup snippet.
 */
export function parseFragmentContent(html: string, mainDocument: Document): HTMLElement {
  // markup the gateway prepared, parsed where nothing runs: Braid's own write (see trusted-types.ts)
  const outer = mainDocument.createElement('template');
  outer.innerHTML = trustedHTML(`<template><braid-document>${html}</braid-document></template>`, mainDocument.defaultView ?? globalThis);
  const inner = outer.content.firstElementChild as HTMLTemplateElement | null;
  const braidDocument = inner?.content.firstElementChild ?? mainDocument.createElement('braid-document');
  if (isDevMode() && (outer.content.childNodes.length !== 1 || inner?.content.childNodes.length !== 1)) {
    // a gateway older than this runtime may not keep a fragment inside its element: what got out is lost
    console.warn('[braid] fragment markup closed the element it was parsed in; what followed is dropped');
  }

  const braidHtml = braidDocument.querySelector('braid-html');
  if (braidHtml) {
    return readyScripts(mainDocument.importNode(braidHtml, true) as HTMLElement);
  }

  const wrapper = mainDocument.createElement('braid-html');
  const braidBody = mainDocument.createElement('braid-body');
  braidBody.append(...[...braidDocument.childNodes].map((node) => mainDocument.importNode(node, true)));
  wrapper.append(braidBody);
  return readyScripts(wrapper);
}

/**
 * Readies the fragment's scripts in markup imported from the parser's document, before any of it
 * reaches the page.
 *
 * - **Only what the gateway neutralized is kept.** The gateway gives every script `type="inert"`,
 *   an SVG one included; one without it slipped past the rewriter, and nothing here can tell what
 *   it would do in the host, so it is dropped (in dev, with a warning).
 * - **Each inline script gets its own text back through Braid's Trusted Types policy.** Imported
 *   from another document, a script no longer counts as parser-written, and a host enforcing
 *   Trusted Types would refuse to mark it started below. Without a policy nothing changes.
 * - **Each is marked started now, while the tree is detached**, so there is no moment at which a
 *   blessed script is in the page unmarked. The fragment's realm runs fresh copies; these never run.
 */
function readyScripts<T extends Element>(root: T): T {
  for (const script of root.querySelectorAll('script')) {
    if (script.getAttribute('type') !== 'inert') {
      if (isDevMode()) console.warn('[braid] a fragment script was not neutralized by the gateway and is dropped', script);
      script.remove();
      continue;
    }
    if (script.hasAttribute('src')) continue;
    const text = script.textContent ?? '';
    const trusted = trustedScript(text);
    if (trusted === text) continue;
    if (script.namespaceURI === XHTML) {
      script.textContent = trusted;
    } else if (!script.hasAttribute('href') && !script.hasAttribute('xlink:href')) {
      // An SVG script's text cannot be given back through a policy (only an HTML script's setters
      // take one), so a host enforcing Trusted Types would report it. Its realm runs an HTML copy
      // whatever it is here, so the inert one in the page becomes an HTML script too.
      const html = root.ownerDocument.createElement('script');
      for (const attribute of script.attributes) html.setAttribute(attribute.name, attribute.value);
      html.textContent = trusted;
      script.replaceWith(html);
    }
  }
  markStartedInPlace(root);
  return root;
}

const XHTML = 'http://www.w3.org/1999/xhtml';

/**
 * Resolves once every image that holds a document's load event has loaded or failed.
 *
 * Lazy images are skipped, as browsers skip them: one below the fold does not load until it is
 * scrolled to, and waiting for it would mean the fragment's load event never fires.
 */
export function imagesSettled(contentRoot: HTMLElement): Promise<void> {
  const images = contentRoot.querySelectorAll<HTMLImageElement>('img:not([loading="lazy" i])');
  if (images.length === 0) {
    return Promise.resolve();
  }

  const imagePromises = [...images].map((image) => {
    return new Promise<void>((resolve) => {
      if (image.complete) {
        resolve();
      } else {
        image.addEventListener('load', () => resolve());
        image.addEventListener('error', () => resolve());
      }
    });
  });

  return Promise.all(imagePromises).then(() => undefined);
}
