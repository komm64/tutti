import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PostResultMessage } from '../messages';
import { POST_MESSAGE_RESPONSE_TIMEOUT_MS } from './content-dispatch';
import type { PostExecutionOptions } from './posting-orchestrator-contract';
import { createPostRequestHandler } from './post-request-handler';
import { createPostingStateManager } from './posting-state';
import { createSubmissionGuard } from './submission-guard';
import {
  grantSubmitPermit,
  ruleOutSubmission,
  trackApiSubmission,
  watchSubmitPermit,
  type PostSubmission,
} from './submit-permit';

const TAB_ID = 90;
const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

function stubBrowser() {
  vi.stubGlobal('browser', {
    storage: {
      sync: { get: vi.fn(async () => ({ settings: { autoPost: true } })) },
      local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) },
    },
    windows: {
      getAll: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: 41, tabs: [{ id: 410, windowId: 41, url: 'about:blank' }] })),
      update: vi.fn(async () => undefined),
      get: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      onRemoved: event(),
      onFocusChanged: event(),
    },
    tabs: { query: vi.fn(async () => []), remove: vi.fn(async () => undefined) },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
    },
    notifications: { create: vi.fn(async () => undefined) },
    runtime: { getURL: (path: string) => `chrome-extension://test/${path}` },
    i18n: { getMessage: (key: string) => key },
  });
}

/** Runs a real post whose page gets the request and then never answers. */
async function postToSilentPage(whilePageRuns: () => unknown): Promise<PostResultMessage> {
  const platformPoster = {
    postToPlatform: vi.fn((...args: unknown[]) => {
      const options = args[6] as PostExecutionOptions;
      ruleOutSubmission(options.submission);
      watchSubmitPermit(TAB_ID, options);
      void whilePageRuns();
      return new Promise<PostResultMessage>(() => {});
    }),
  };
  const result = createPostRequestHandler({
    submissionGuard: createSubmissionGuard(),
    openedTabs: { clear: vi.fn(), record: vi.fn(), forget: vi.fn(), cleanup: vi.fn(async () => undefined) },
    postingState: createPostingStateManager(),
    platformPoster,
    appendBackgroundLog: vi.fn(),
    sendRuntimeMessage: vi.fn(async () => undefined),
  })({
    type: 'POST_REQUEST',
    requestId: 'silent-page',
    intent: 'new',
    text: '',
    platforms: ['x'],
    images: [{ name: 'a.png', type: 'image/png', data: 'AAAA' }],
  });
  await vi.waitFor(() => expect(platformPoster.postToPlatform).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(POST_MESSAGE_RESPONSE_TIMEOUT_MS);
  return (await result)[0]!;
}

describe('a real post whose page stops answering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubBrowser();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('is a plain failure when the page never reached its final click', async () => {
    const result = await postToSilentPage(() => undefined);

    expect(result).toMatchObject({
      platform: 'x',
      success: false,
      flow: { submitReached: false, failedStep: 'platform-timeout' },
      error: 'runtimeSnsPageNoResponse',
    });
    expect(result.uncertain).toBeUndefined();
    expect(result.userAction).toBeUndefined();
    // The page may wake up later; the user may have retried by then.
    expect(grantSubmitPermit(TAB_ID)).toBe(false);
  });

  it('asks the user to check the network when the page was allowed to click', async () => {
    expect(await postToSilentPage(() => grantSubmitPermit(TAB_ID))).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: { submitReached: true, failedStep: 'platform-timeout' },
      error: 'failureGuidancePostUncertain',
    });
  });
});

describe('submission tracking', () => {
  it('never rules out a post that an earlier part or an API call may have sent', async () => {
    const submission: PostSubmission = { state: 'unknown' };
    expect(await trackApiSubmission(submission, async () => 'no-credentials')).toBe('no-credentials');
    ruleOutSubmission(submission);
    expect(submission.state).toBe('ruled-out');

    let duringCall: string | undefined;
    await trackApiSubmission(submission, async () => {
      duringCall = submission.state;
      return { success: true };
    });
    ruleOutSubmission(submission);
    expect([duringCall, submission.state]).toEqual(['possible', 'possible']);
  });

  it('forgets a finished request and lets unknown tabs decide by their deadline', () => {
    const submission: PostSubmission = { state: 'ruled-out' };
    watchSubmitPermit(7, { submission })();
    expect(grantSubmitPermit(7)).toBe(true);
    expect(grantSubmitPermit(undefined)).toBe(true);
    expect(submission.state).toBe('ruled-out');
  });

  it('stops ruling out a running post when an unknown tab gets a permit', () => {
    const submission: PostSubmission = { state: 'ruled-out' };
    const stop = watchSubmitPermit(8, { submission });
    expect(grantSubmitPermit(9)).toBe(true);
    stop();
    expect(submission.state).toBe('possible');
  });
});
