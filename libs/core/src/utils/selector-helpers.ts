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
 * For CSS selectors that contain html, head, and body tag names, rewrite the selector with the
 * braid-* prefix (the custom elements standing in for those singletons inside a fragment's DOM).
 *
 * Breakdown of the regex:
 * (?<=^|[\s>+~,(]) - lookbehind to only match when preceded by start of string, whitespace and combinators
 * \b(body|head|html)\b - match body|head|html exactly, but only at word boundaries
 * (?=[\s>+~),:.#[\]]|$) - lookahead to only match when followed by end of string or combinators
 */
export const rewriteQuerySelector = (selector: string) =>
  selector
    ?.toString()
    .replace(
      /(?<=^|[\s>+~,(])\b(body|head|html)\b(?=[\s>+~),:.#[\]]|$)/gi,
      (match) => `braid-${match.toLowerCase()}`,
    ) ?? selector;
