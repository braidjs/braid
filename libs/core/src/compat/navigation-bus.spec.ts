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

import { describe, expect, it, vi } from 'vitest';
import { navigationBus } from './navigation-bus.js';

const microtask = () => Promise.resolve();

describe('navigationBus', () => {
  it('should notify subscribers of host navigations synchronously and support unsubscribing', async () => {
    const subscriber = vi.fn();
    const unsubscribe = navigationBus.subscribe(subscriber);

    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);

    unsubscribe();
    await microtask();
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);
  });

  it('should deliver a navigation detected by multiple sources exactly once', async () => {
    const subscriber = vi.fn();
    const unsubscribe = navigationBus.subscribe(subscriber);

    // e.g. the Navigation API and the onHostNavigation adapter both reporting the same pushState:
    // the first detection is delivered synchronously, duplicates are swallowed
    navigationBus.hostNavigationDetected();
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);

    // a later navigation is delivered again
    await microtask();
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('should suppress host navigation detection while a fragment navigation is being applied', async () => {
    const subscriber = vi.fn();
    const unsubscribe = navigationBus.subscribe(subscriber);

    const result = navigationBus.withFragmentNavigation(() => {
      // a Navigation API currententrychange event fired synchronously by the history mutation
      // must not be reported as a host navigation
      navigationBus.hostNavigationDetected();
      return 'applied';
    });

    expect(result).toBe('applied');
    expect(subscriber).not.toHaveBeenCalled();

    // detection resumes after the fragment navigation completes
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('should deliver a detection that finds a new location, even inside the suppression window', async () => {
    // Routers report navigation in phases and the early ones fire before the URL changes
    // (Angular's NavigationStart). Suppressing by time alone would deliver the stale phase and
    // swallow the one that actually moved the page — fragments would lag a navigation behind.
    const subscriber = vi.fn();
    const unsubscribe = navigationBus.subscribe(subscriber);

    history.pushState(null, '', '/before');
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);

    // same location again within the window: a duplicate report of one navigation
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);

    // the URL has now actually moved — this must get through
    history.pushState(null, '', '/after');
    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(2);

    unsubscribe();
    await microtask();
  });

  it('should clear the suppression flag even when the navigation throws', () => {
    const subscriber = vi.fn();
    const unsubscribe = navigationBus.subscribe(subscriber);

    expect(() =>
      navigationBus.withFragmentNavigation(() => {
        throw new Error('boom');
      }),
    ).toThrow('boom');

    navigationBus.hostNavigationDetected();
    expect(subscriber).toHaveBeenCalledTimes(1);

    unsubscribe();
  });
});
