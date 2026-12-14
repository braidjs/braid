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

/**
 * Per-fragment metadata the compat adapter attaches to the fragment's shadow root.
 *
 * The virtualized `document.readyState` can't be delegated to either document (the fragment
 * needs its own lifecycle), so the adapter manages it here and the document facade reads it.
 */

export interface CompatMetadata {
  documentReadyState: DocumentReadyState;
}

export const compatMetadataSymbol = Symbol('braid-compat:metadata');

export type CompatShadowRoot = ShadowRoot & {
  [compatMetadataSymbol]: CompatMetadata;
};

/** Internal-reference bookkeeping: native members captured before facade/patch installation. */
const compatReferencesSymbol = Symbol('braid-compat:references');

export function setInternalReference<T extends object>(target: T, key: keyof T) {
  (target as any)[compatReferencesSymbol] ??= {};
  (target as any)[compatReferencesSymbol][key] = Reflect.get(target, key);
}

export function getInternalReference<T extends object, K extends keyof T>(target: T, key: K): T[K] {
  const references = (target as any)[compatReferencesSymbol];
  if (!references || references[key] === undefined) {
    throw new Error(`Attempted to access internal reference "${String(key)}" before it was set.`);
  }

  return references[key];
}
