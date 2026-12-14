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

import { describe, expect, it } from 'vitest';
import { documentSurface } from './document-surface.generated.js';
import { documentMemberClassification } from './document-member-classification.js';
import { createDocumentOverrides, DocumentOverridesContext } from './document-overrides.js';

function createStubContext(): DocumentOverridesContext {
  return {
    realmDocument: {} as Document,
    mainDocument: {} as Document,
    braidDocumentElement: {} as HTMLElement,
    fragmentShadowRoot: {} as ShadowRoot,
    boundNavigation: false,
    getRealmDocumentReadyState: () => 'complete',
    getCurrentScript: () => undefined,
  };
}

describe('document member classification', () => {
  it('should only classify members that exist in the spec-defined Document surface', () => {
    const unknownMembers = Object.keys(documentMemberClassification).filter((member) => !(member in documentSurface));

    expect(
      unknownMembers,
      `all classified members must be spec-defined Document members (did a member get renamed or removed ` +
        `from the browser specs? regenerate the document surface manifest)`,
    ).toEqual([]);
  });

  it('should classify exactly the members implemented by the document overrides as virtualized', () => {
    const classifiedVirtualized = Object.keys(documentMemberClassification)
      .filter((member) => documentMemberClassification[member] === 'virtualized')
      .sort();

    const implementedOverrides = Object.keys(createDocumentOverrides(createStubContext())).sort();

    expect(implementedOverrides).toEqual(classifiedVirtualized);
  });
});
