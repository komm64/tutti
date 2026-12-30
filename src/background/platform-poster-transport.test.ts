import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAdapter } from '../adapters/types';
import type { PostResultMessage } from '../messages';
import { createPlatformPoster } from './platform-poster';
import { createBackgroundMessageRouter } from './message-router';
import type { PostSubmission } from './submit-permit';
import { PageLoadTimeoutError } from './page-load-timeout-error';

const mocks = vi.hoisted(() => ({
  buildLoginRedirectErrorForUrl: vi.fn(() => null),
  buildMissingReceiverLoginError: vi.fn(async () => null),
  capturePostUrlFromTabWithRetry: vi.fn(async () => undefined),
  closeTabSafely: vi.fn(async () => undefined),
  getLastSeenUsers: vi.fn(async () => ({})),
  getSettings: vi.fn(async () => ({ autoOpenPostUrl: 'never' })),
  isMissingReceiverError: vi.fn(() => false),
  maybeResizeImagesForPlatform: vi.fn(async (_adapter, images) => images),
  openOrFocusTab: vi.fn(async () => ({
    tab: { id: 42, url: 'https://social.example/compose' },
    wasCreated: true,
  })),
  prepareMediaForPlatform: vi.fn(async (_adapter, _platform, images) => ({
    ok: true,
    images,
  })),
  resolveAdapter: vi.fn(),
  retryTransientTabAction: vi.fn(async (_label, action) => await action()),
  runVerify: vi.fn(),
  sendPostMessageWhenReady: vi.fn(),
  tryApiPath: vi.fn(),
  tryApiThreadPath: vi.fn(async (): Promise<unknown> => 'no-credentials'),
  waitForYouTubeStudioDispatchReady: vi.fn(async () => undefined),
}));

vi.mock('../storage', () => ({
  getLastSeenUsers: mocks.getLastSeenUsers,
  getSettings: mocks.getSettings,
}));

vi.mock('../utils/logger', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('./adapter-resolver', () => ({
  resolveAdapter: mocks.resolveAdapter,
}));

vi.mock('./platform-strategies', async (importOriginal) => ({
  ...await importOriginal<typeof import('./platform-strategies')>(),
  capturePostUrlFromTabWithRetry: mocks.capturePostUrlFromTabWithRetry,
  runVerify: mocks.runVerify,
  tryApiPath: mocks.tryApiPath,
  tryApiThreadPath: mocks.tryApiThreadPath,
}));

vi.mock('./content-dispatch', () => ({
  buildLoginRedirectErrorForUrl: mocks.buildLoginRedirectErrorForUrl,
  buildMissingReceiverLoginError: mocks.buildMissingReceiverLoginError,
  isMissingReceiverError: mocks.isMissingReceiverError,
  sendPostMessageWhenReady: mocks.sendPostMessageWhenReady,
}));

vi.mock('./media-preprocess', () => ({
  maybeResizeImagesForPlatform: mocks.maybeResizeImagesForPlatform,
}));

vi.mock('./post-url-youtube-studio', () => ({
  waitForYouTubeStudioDispatchReady: mocks.waitForYouTubeStudioDispatchReady,
}));

vi.mock('./platform-media', () => ({
  prepareMediaForPlatform: mocks.prepareMediaForPlatform,
}));

vi.mock('./tab-action-retry', () => ({
  retryTransientTabAction: mocks.retryTransientTabAction,
}));

vi.mock('./tab-management', () => ({
  closeTabSafely: mocks.closeTabSafely,
  openOrFocusTab: mocks.openOrFocusTab,
}));

function adapter(id: PlatformAdapter['id'] = 'mastodon'): PlatformAdapter {
  return {
    id,
    name: id,
    charLimit: 500,
    popupOrder: 1,
    defaultSelected: true,
    matchUrl: (url) => url.startsWith('https://social.example/'),
    getComposeUrl: () => 'https://social.example/compose',
    prefillsViaUrl: false,
    imageConstraints: {
      maxBytesPerImage: 10 * 1024 * 1024,
      maxImages: 4,
    },
    kinds: ['text', 'image'],
  };
}

function createPoster() {
  return createPlatformPoster({
    openedTabs: {
      record: vi.fn(),
      forget: vi.fn(),
    },
  });
}

describe('platform poster transport boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveAdapter.mockResolvedValue(adapter());
    vi.stubGlobal('browser', {
      tabs: {
        create: vi.fn(async () => ({ id: 99 })),
        get: vi.fn(async () => ({ id: 42, url: 'https://social.example/compose' })),
      },
    });
  });

  it.each(['rejection', 'exception'])('marks a partial real thread uncertain on a later %s', async (failure) => {
    vi.useFakeTimers();
    try {
      const url = 'https://social.example/@alice/123';
      mocks.resolveAdapter.mockResolvedValue({ ...adapter(), charLimit: 15 });
      mocks.tryApiPath.mockResolvedValueOnce({ success: true, postUrl: url });
      if (failure === 'rejection') {
        mocks.tryApiPath.mockResolvedValueOnce({ success: false, error: 'rejected' });
      } else {
        mocks.tryApiPath.mockRejectedValueOnce(new Error('disconnected'));
      }
      const pending = createPoster().postToPlatform(
        'mastodon', 'a'.repeat(32), undefined, undefined, undefined, true, { transportPolicy: 'api-only' },
      );
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result).toMatchObject({
        success: false, uncertain: true, confirmed: false, url,
        userAction: 'check-post-before-retry',
        flow: { mode: 'post', submitReached: true },
      });
      expect(mocks.tryApiPath).toHaveBeenCalledTimes(2);
      expect(mocks.openOrFocusTab).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failed second preview safe to retry', async () => {
    vi.useFakeTimers();
    try {
      mocks.resolveAdapter.mockResolvedValue({ ...adapter(), charLimit: 15 });
      mocks.sendPostMessageWhenReady
        .mockResolvedValueOnce({ type: 'POST_RESULT', platform: 'mastodon', success: true })
        .mockResolvedValue({ type: 'POST_RESULT', platform: 'mastodon', success: false });
      const pending = createPoster().postToPlatform('mastodon', 'a'.repeat(32), undefined, undefined, undefined, false);
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result).toMatchObject({ success: false, flow: { mode: 'preview', submitReached: false } });
      expect(result.uncertain).toBeUndefined();
      expect(mocks.tryApiPath).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not open a DOM compose path after a selected API transport fails', async () => {
    mocks.tryApiPath.mockResolvedValue({
      success: false,
      error: 'statuses 403: forbidden',
    });

    const result = await createPoster().postToPlatform('mastodon', 'hello', undefined, undefined, undefined, true);

    expect(result).toMatchObject({
      success: false,
      error: 'statuses 403: forbidden',
      flow: {
        attempt: 'api',
        failedStep: 'api-post',
      },
    });
    expect(mocks.tryApiPath).toHaveBeenCalledOnce();
    expect(mocks.openOrFocusTab).not.toHaveBeenCalled();
    expect(mocks.sendPostMessageWhenReady).not.toHaveBeenCalled();
  });

  it('does not fall back to DOM when an API-only lane loses its credentials', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');

    const result = await createPoster().postToPlatform(
      'mastodon',
      'hello',
      undefined,
      undefined,
      undefined,
      true,
      {
        transportPolicy: 'api-only',
      },
    );

    expect(result).toMatchObject({
      success: false,
      flow: {
        attempt: 'api',
        submitReached: false,
        failedStep: 'preflight:api-credentials',
      },
    });
    expect(mocks.openOrFocusTab).not.toHaveBeenCalled();
    expect(mocks.sendPostMessageWhenReady).not.toHaveBeenCalled();
  });

  it('opens certified background real-post flows as inactive tabs', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'mastodon',
      success: true,
      confirmed: true,
      url: 'https://social.example/@alice/123',
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'mastodon',
      'hello',
      undefined,
      undefined,
      undefined,
      true,
      {
        forceBackground: true,
        transportPolicy: 'dom-only',
      },
    );

    expect(result.success).toBe(true);
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    const openCalls = mocks.openOrFocusTab.mock.calls as unknown as Array<
      [string, (url: string) => boolean, boolean]
    >;
    expect(openCalls[0]?.[2]).toBe(false);
  });

  it('stabilizes the YouTube Studio channel document before dispatching media', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.resolveAdapter.mockResolvedValue({
      ...adapter('youtube'),
      kinds: ['shortVideo'],
      videoConstraints: { maxDurationS: 60, maxBytes: 1024 * 1024 },
    });
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'youtube',
      success: true,
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'youtube',
      'video caption',
      [{ name: 'clip.mp4', type: 'video/mp4', data: 'AA==' }],
      undefined,
      undefined,
      false,
    );

    expect(result.success).toBe(true);
    expect(mocks.waitForYouTubeStudioDispatchReady).toHaveBeenCalledWith(42);
    expect(mocks.waitForYouTubeStudioDispatchReady.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.sendPostMessageWhenReady.mock.invocationCallOrder[0]!);
  });

  it('stops after one real-post dispatch when the content response times out', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockRejectedValue(
      new Error('mastodon content script response timed out after 240000ms'),
    );

    const result = await createPoster().postToPlatform('mastodon', 'hello', undefined, undefined, undefined, true);

    expect(result).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: {
        submitReached: true,
        failedStep: 'capture-url',
      },
    });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
    expect(mocks.capturePostUrlFromTabWithRetry).toHaveBeenCalledOnce();
  });

  it('stops after one real-post attempt when content reports submitReached', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'mastodon',
      success: false,
      flow: {
        mode: 'post',
        submitReached: true,
        failedStep: 'post-submit-check',
      },
      error: 'post completion could not be confirmed',
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform('mastodon', 'hello', undefined, undefined, undefined, true);

    expect(result).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: {
        submitReached: true,
        failedStep: 'post-submit-check',
      },
    });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
  });

  it('keeps the sign-in action after pre-submit retries are exhausted', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'mastodon',
      success: false,
      userAction: 'sign-in',
      flow: {
        mode: 'post',
        submitReached: false,
        failedStep: 'verify-login',
      },
      error: 'You may need to sign in',
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform('mastodon', 'hello', undefined, undefined, undefined, true);

    expect(result).toMatchObject({
      success: false,
      userAction: 'sign-in',
      flow: { failedStep: 'verify-login' },
    });
    expect(result.uncertain).toBeUndefined();
  });

  it('refuses long text on a media-only platform before posting any part', async () => {
    mocks.resolveAdapter.mockResolvedValue({ ...adapter('pixiv'), charLimit: 10, kinds: ['image'] });
    mocks.tryApiPath.mockResolvedValue('no-credentials');

    const result = await createPoster().postToPlatform('pixiv', 'a'.repeat(30), undefined, undefined, undefined, true);

    expect(result).toMatchObject({
      success: false,
      userAction: 'fix-media',
      flow: { submitReached: false, failedStep: 'preflight:text-length' },
    });
    expect(mocks.openOrFocusTab).not.toHaveBeenCalled();
    expect(mocks.sendPostMessageWhenReady).not.toHaveBeenCalled();
  });

  it('confirms an uncertain submit when the post can be found', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'mastodon',
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: { mode: 'post', submitReached: true, failedStep: 'confirm-post' },
      error: 'composer kept open',
    } satisfies PostResultMessage);
    mocks.capturePostUrlFromTabWithRetry.mockResolvedValueOnce('https://social.example/@me/1' as never);

    const result = await createPoster().postToPlatform('mastodon', 'hello', undefined, undefined, undefined, true);

    expect(result).toMatchObject({ success: true, confirmed: true, url: 'https://social.example/@me/1' });
    expect(result.uncertain).toBeUndefined();
    expect(result.userAction).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
  });

  it('keeps an uncertain submit uncertain when the post cannot be found', async () => {
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'mastodon',
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: { mode: 'post', submitReached: true, failedStep: 'confirm-post' },
      error: 'composer kept open',
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform('mastodon', 'hello', undefined, undefined, undefined, true);

    expect(result).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: { failedStep: 'confirm-post' },
    });
    expect(mocks.capturePostUrlFromTabWithRetry).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
  });

  it('does not repeat a failed real media upload before submit', async () => {
    const x = adapter('x');
    mocks.resolveAdapter.mockResolvedValue(x);
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'x',
      success: false,
      flow: {
        mode: 'post',
        submitReached: false,
        failedStep: 'wait-submit',
      },
      error: 'video did not become ready',
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'x',
      'hello',
      [{
        name: 'clip.mp4',
        type: 'video/mp4',
        data: 'AA==',
        bytes: 1,
        durationS: 1,
      }],
      undefined,
      undefined,
      true,
    );

    expect(result).toMatchObject({
      success: false,
      flow: {
        submitReached: false,
        failedStep: 'wait-submit',
      },
      error: 'video did not become ready',
    });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
    expect(mocks.closeTabSafely).not.toHaveBeenCalled();
  });

  it('retries a media post in a fresh composer when the page never loaded', async () => {
    const x = adapter('x');
    mocks.resolveAdapter.mockResolvedValue(x);
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.openOrFocusTab
      .mockRejectedValueOnce(new PageLoadTimeoutError())
      .mockResolvedValueOnce({
        tab: { id: 43, url: 'https://social.example/compose' },
        wasCreated: true,
      });
    mocks.sendPostMessageWhenReady.mockResolvedValueOnce({
      type: 'POST_RESULT',
      platform: 'x',
      success: true,
      url: 'https://x.com/test/status/1',
      flow: { mode: 'post', submitReached: true },
    } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'x',
      'hello',
      [{
        name: 'clip.mp4',
        type: 'video/mp4',
        data: 'AA==',
        bytes: 1,
        durationS: 1,
      }],
      undefined,
      undefined,
      true,
    );

    expect(result).toMatchObject({ success: true });
    expect(mocks.openOrFocusTab).toHaveBeenCalledTimes(2);
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
  });

  it('does not reset a failed preview media processor in a fresh composer', async () => {
    const x = adapter('x');
    mocks.resolveAdapter.mockResolvedValue(x);
    mocks.sendPostMessageWhenReady.mockResolvedValue({
      type: 'POST_RESULT',
      platform: 'x',
      success: false,
      flow: {
        mode: 'preview',
        submitReached: false,
        failedStep: 'wait-submit',
      },
      error: 'video did not become ready',
    } satisfies PostResultMessage);

    await expect(createPoster().postToPlatform(
      'x',
      '',
      [{
        name: 'clip.mp4',
        type: 'video/mp4',
        data: 'AA==',
        bytes: 1,
        durationS: 1,
      }],
      undefined,
      undefined,
      false,
    )).resolves.toMatchObject({
      success: false,
      error: 'video did not become ready',
    });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
    expect(mocks.closeTabSafely).toHaveBeenCalledOnce();
  });

  it('explains a preview whose reply was lost to a page reload', async () => {
    mocks.resolveAdapter.mockResolvedValue(adapter('bluesky'));
    mocks.sendPostMessageWhenReady.mockRejectedValue(new Error(
      'A listener indicated an asynchronous response by returning true, ' +
      'but the message channel closed before a response was received',
    ));

    const result = await createPoster().postToPlatform(
      'bluesky',
      'hello',
      [{ name: 'a.jpg', type: 'image/jpeg', data: 'AA==', bytes: 1 }],
      undefined,
      undefined,
      false,
    );

    expect(result).toMatchObject({
      success: false,
      error: 'runtimeSnsPageNoResponse',
      flow: { submitReached: false, failedStep: 'dispatch-reply-lost' },
    });
    expect(result.uncertain).toBeUndefined();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
  });

  it('still retries a text-only pre-submit failure', async () => {
    const x = adapter('x');
    mocks.resolveAdapter.mockResolvedValue(x);
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.sendPostMessageWhenReady
      .mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'x',
        success: false,
        flow: {
          mode: 'post',
          submitReached: false,
          failedStep: 'wait-submit',
        },
        error: 'video did not become ready',
      } satisfies PostResultMessage)
      .mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'x',
        success: true,
        url: 'https://x.com/test/status/1',
        flow: {
          mode: 'post',
          submitReached: true,
        },
      } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'x',
      'hello',
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(result).toMatchObject({ success: true });
    expect(mocks.openOrFocusTab).toHaveBeenCalledTimes(2);
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledTimes(2);
    expect(mocks.closeTabSafely).toHaveBeenCalledOnce();
  });

  it('does not open a new composer after the request was cancelled', async () => {
    mocks.resolveAdapter.mockResolvedValue(adapter('x'));
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    const cancellation = new AbortController();
    mocks.sendPostMessageWhenReady.mockImplementation(async () => {
      cancellation.abort(new Error('cancelled'));
      return {
        type: 'POST_RESULT',
        platform: 'x',
        success: false,
        flow: { mode: 'post', submitReached: false, failedStep: 'wait-submit' },
        error: 'button did not become ready',
      } satisfies PostResultMessage;
    });

    const result = await createPoster().postToPlatform(
      'x',
      'hello',
      undefined,
      undefined,
      undefined,
      true,
      { signal: cancellation.signal, deadlineAt: 12_345 },
    );

    expect(result).toMatchObject({ success: false, error: 'cancelled' });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ deadlineAt: 12_345 }),
      cancellation.signal,
    );
    expect(mocks.tryApiPath.mock.calls[0]?.at(-1)).toBe(cancellation.signal);
  });

  it('knows whether a page may have posted, and refuses it after the cancel', async () => {
    mocks.resolveAdapter.mockResolvedValue(adapter('x'));
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    const router = createBackgroundMessageRouter({} as never);
    const askPermit = () => {
      const reply = vi.fn();
      router({ type: 'POST_SUBMIT_PERMIT' }, { tab: { id: 42 } }, reply);
      return reply.mock.calls[0]?.[0];
    };
    const submission: PostSubmission = { state: 'unknown' };
    const cancellation = new AbortController();
    const seen: unknown[] = [];
    mocks.sendPostMessageWhenReady.mockImplementation(async () => {
      seen.push(submission.state, askPermit(), submission.state);
      cancellation.abort(new Error('cancelled'));
      return { type: 'POST_RESULT', platform: 'x', success: false, uncertain: true };
    });

    await createPoster().postToPlatform(
      'x', 'hello', undefined, undefined, undefined, true,
      { signal: cancellation.signal, submission },
    );

    expect(seen).toEqual(['ruled-out', { ok: true }, 'possible']);
    expect(askPermit()).toEqual({ ok: false });
  });

  it.each([
    ['single post', 'hello', mocks.tryApiPath],
    ['inline thread', 'word '.repeat(200), mocks.tryApiThreadPath],
  ])('counts a running API %s as possibly sent', async (_label, text, api) => {
    mocks.resolveAdapter.mockResolvedValue(adapter('bluesky'));
    const submission: PostSubmission = { state: 'unknown' };
    let duringCall: string | undefined;
    api.mockImplementationOnce(async () => {
      duringCall = submission.state;
      return { success: false, error: 'rejected' };
    });

    await createPoster().postToPlatform(
      'bluesky', text, undefined, undefined, undefined, true, { submission },
    );

    expect(duringCall).toBe('possible');
  });

  it('does not open a composer when the API lookup ends after the cancel', async () => {
    mocks.resolveAdapter.mockResolvedValue(adapter('mastodon'));
    const cancellation = new AbortController();
    mocks.tryApiPath.mockImplementation(async () => {
      cancellation.abort(new Error('cancelled'));
      return 'no-credentials';
    });

    const result = await createPoster().postToPlatform(
      'mastodon', 'hello', undefined, undefined, undefined, true,
      { signal: cancellation.signal },
    );

    expect(result).toMatchObject({ success: false, error: 'cancelled' });
    expect(mocks.openOrFocusTab).not.toHaveBeenCalled();
  });

  it('moves an image preview to a fresh tab when an earlier post still runs in the page', async () => {
    mocks.resolveAdapter.mockResolvedValue(adapter('mastodon'));
    mocks.sendPostMessageWhenReady
      .mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'mastodon',
        success: false,
        flow: { mode: 'preview', submitReached: false, failedStep: 'previous-post-running' },
        error: 'busy',
      } satisfies PostResultMessage)
      .mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'mastodon',
        success: true,
      } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'mastodon', 'hello', [{ name: 'a.png', type: 'image/png', data: 'AA==' }],
      undefined, undefined, false,
    );

    expect(result).toMatchObject({ success: true });
    expect(mocks.openOrFocusTab).toHaveBeenCalledTimes(2);
    expect(mocks.openOrFocusTab).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(), expect.anything(),
      expect.objectContaining({ reuseExistingTab: false }),
    );
  });

  // tutti-issues#154: nothing was uploaded yet, so a fresh page is safe.
  it.each([
    ['retries', 'verify-compose', 'verify-login', 2],
    ['retries', 'verify-compose', undefined, 2],
    ['does not retry', 'verify-compose', 'verify-media', 1],
    ['does not retry', 'verify-compose', 'prepare-composer', 1],
    ['does not retry', 'attach-media', 'verify-compose', 1],
  ] as const)(
    '%s an image post that failed at %s after %s',
    async (_label, failedStep, lastCompletedStep, opened) => {
      mocks.resolveAdapter.mockResolvedValue(adapter('mastodon'));
      mocks.sendPostMessageWhenReady.mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'mastodon',
        success: false,
        flow: { mode: 'post', submitReached: false, lastCompletedStep, failedStep },
        error: 'failed',
      } satisfies PostResultMessage);
      if (opened === 2) {
        mocks.sendPostMessageWhenReady.mockResolvedValueOnce({
          type: 'POST_RESULT',
          platform: 'mastodon',
          success: true,
          confirmed: true,
          url: 'https://mastodon.social/@mock/1',
        } satisfies PostResultMessage);
      }

      const result = await createPoster().postToPlatform(
        'mastodon', '', [{ name: 'a.png', type: 'image/png', data: 'AA==' }],
        undefined, undefined, true,
      );

      expect(result.success).toBe(opened === 2);
      expect(mocks.openOrFocusTab).toHaveBeenCalledTimes(opened);
      expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledTimes(opened);
    },
  );

  it('closes a failed text-only preview tab before opening the retry', async () => {
    const x = adapter('x');
    mocks.resolveAdapter.mockResolvedValue(x);
    mocks.sendPostMessageWhenReady
      .mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'x',
        success: false,
        flow: {
          mode: 'preview',
          submitReached: false,
          failedStep: 'wait-submit',
        },
        error: 'video did not become ready',
      } satisfies PostResultMessage)
      .mockResolvedValueOnce({
        type: 'POST_RESULT',
        platform: 'x',
        success: true,
      } satisfies PostResultMessage);

    const result = await createPoster().postToPlatform(
      'x',
      'hello',
      undefined,
      undefined,
      undefined,
      false,
    );

    expect(result).toMatchObject({ success: true, preview: true });
    expect(mocks.openOrFocusTab).toHaveBeenCalledTimes(2);
    expect(mocks.closeTabSafely).toHaveBeenCalledOnce();
    expect(mocks.closeTabSafely).toHaveBeenCalledWith(42);
  });
});
