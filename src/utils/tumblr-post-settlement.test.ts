// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settleTumblrPost } from './tumblr-post-settlement';

const URL = 'https://www.tumblr.com/example/123';

function options(overrides: Partial<Parameters<typeof settleTumblrPost>[0]> = {}) {
  return {
    timeoutMs: 600,
    isComposerOpen: () => true,
    findReceipt: () => undefined,
    findFallbackUrl: vi.fn(async (): Promise<string | undefined> => undefined),
    onComposerObserved: vi.fn(),
    uncertainErrorMessage: 'check first',
    ...overrides,
  };
}

describe('settleTumblrPost', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('confirms with the captured URL without the profile lookup', async () => {
    const opts = options({ findReceipt: () => URL });
    await expect(settleTumblrPost(opts)).resolves.toEqual({ status: 'confirmed', url: URL });
    expect(opts.findFallbackUrl).not.toHaveBeenCalled();
  });

  it('confirms with the profile lookup after the composer closed', async () => {
    const opts = options({
      isComposerOpen: () => false,
      findFallbackUrl: vi.fn(async () => URL),
    });
    await expect(settleTumblrPost(opts)).resolves.toEqual({ status: 'confirmed', url: URL });
    expect(opts.onComposerObserved).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('is only settled when the composer closed without any URL', async () => {
    await expect(settleTumblrPost(options({ isComposerOpen: () => false })))
      .resolves.toEqual({ status: 'settled' });
  });

  it('is uncertain when the composer stayed open and no URL was found', async () => {
    const opts = options();
    const result = settleTumblrPost(opts);
    await vi.advanceTimersByTimeAsync(600);
    await expect(result).resolves.toEqual({ status: 'uncertain', error: 'check first' });
    expect(opts.onComposerObserved).toHaveBeenCalledExactlyOnceWith(false);
    expect(opts.findFallbackUrl).toHaveBeenCalledOnce();
  });

  it('confirms an open composer when the profile lookup finds the post', async () => {
    const result = settleTumblrPost(options({ findFallbackUrl: vi.fn(async () => URL) }));
    await vi.advanceTimersByTimeAsync(600);
    await expect(result).resolves.toEqual({ status: 'confirmed', url: URL });
  });
});
