// @vitest-environment happy-dom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { clickElementInMainWorld } from '../utils/image';
import { resetPostSubmissionState } from '../utils/post-submission-state';

describe('page-world click through the real message listener', () => {
  beforeAll(async () => {
    vi.stubGlobal('defineContentScript', (definition: unknown) => definition);
    const helper = (await import('../../entrypoints/inject-helper.content')).default;
    const { main } = helper as unknown as { main: () => unknown };
    await main();
    await main(); // Injected again by the background: must not click twice.
  });

  afterEach(() => {
    resetPostSubmissionState();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it.each([
    ['clicks when the page answers in time', 10_000, 1],
    ['does not click when a busy page answers after the deadline', 0, 0],
    ['clicks when there is no deadline', undefined, 1],
  ])('%s', async (_label, leftAtDelivery, clicks) => {
    document.body.innerHTML = '<button>Post</button>';
    const clicked = vi.fn();
    document.querySelector('button')!.addEventListener('click', clicked);
    const sentAt = Date.now();
    resetPostSubmissionState(leftAtDelivery === undefined ? undefined : sentAt + 60_000);

    // Hold the request back like a busy page would, then deliver it later.
    const deliver = (data: unknown) =>
      window.dispatchEvent(new MessageEvent('message', { data, source: window as never }));
    const posted = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    const result = clickElementInMainWorld('button', undefined, { pacing: false })
      .then(() => 'clicked', (error: Error) => error.message);
    await vi.waitFor(() => expect(posted).toHaveBeenCalledOnce());
    const request = structuredClone(posted.mock.calls[0]![0]);
    posted.mockImplementation(deliver as never);
    vi.spyOn(Date, 'now').mockReturnValue(sentAt + 60_000 - (leftAtDelivery ?? 0));
    deliver(request);

    expect(await result).toBe(clicks ? 'clicked' : 'post deadline passed');
    expect(clicked).toHaveBeenCalledTimes(clicks);
  });
});
