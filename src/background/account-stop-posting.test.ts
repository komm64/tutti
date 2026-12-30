import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAdapter } from '../adapters/types';
import type { ImageAttachment, PlatformId, PostResultMessage } from '../messages';
import { ACCOUNT_STOP_ACTIONS, type AccountStop } from '../utils/account-stop';

const mocks = vi.hoisted(() => ({
  openOrFocusTab: vi.fn(),
  sendPostMessageWhenReady: vi.fn(),
  tryApiPath: vi.fn(),
}));

vi.mock('../storage', () => ({
  getLastSeenUsers: vi.fn(async () => ({})),
  getSettings: vi.fn(async () => ({ autoOpenPostUrl: 'never' })),
}));
vi.mock('../utils/logger', () => ({ log: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('../utils/web-action-pacing', () => ({ waitForWebActionPacing: vi.fn(async () => 0) }));
vi.mock('./adapter-resolver', () => ({
  resolveAdapter: async (id: PlatformId): Promise<PlatformAdapter> => ({
    id,
    name: id,
    charLimit: 15,
    popupOrder: 1,
    defaultSelected: true,
    matchUrl: () => true,
    getComposeUrl: () => 'https://social.example/compose',
    prefillsViaUrl: false,
    imageConstraints: { maxBytesPerImage: 1024, maxImages: 4 },
    kinds: ['text', 'image'],
  }),
}));
vi.mock('./platform-media', () => ({
  prepareMediaForPlatform: async (_a: unknown, _p: unknown, images?: ImageAttachment[]) => (
    { ok: true, images }
  ),
}));
vi.mock('./platform-strategies', async (importOriginal) => ({
  ...await importOriginal<typeof import('./platform-strategies')>(),
  capturePostUrlFromTabWithRetry: vi.fn(async () => undefined),
  isVerifySupported: () => false,
  tryApiPath: mocks.tryApiPath,
}));
vi.mock('./content-dispatch', async (importOriginal) => ({
  ...await importOriginal<typeof import('./content-dispatch')>(),
  sendPostMessageWhenReady: mocks.sendPostMessageWhenReady,
}));
vi.mock('./tab-management', async (importOriginal) => ({
  ...await importOriginal<typeof import('./tab-management')>(),
  closeTabSafely: vi.fn(async () => undefined),
  openOrFocusTab: mocks.openOrFocusTab,
}));

import { createPlatformPoster } from './platform-poster';
import { runPostScheduler } from './post-scheduler';

const STOPS = Object.entries(ACCOUNT_STOP_ACTIONS) as [AccountStop, PostResultMessage['userAction']][];
const COMPOSE_URL = 'https://social.example/compose';
const PART_URL = 'https://social.example/@alice/1';
const THREAD = 'a'.repeat(40);

let tabUrl = COMPOSE_URL;

function stopped(platform: PlatformId, userAction: PostResultMessage['userAction']): PostResultMessage {
  return {
    type: 'POST_RESULT',
    platform,
    success: false,
    userAction,
    flow: { mode: 'post', submitReached: false },
    error: 'stopped',
  };
}

async function run<T>(work: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return await work;
}

function post(platform: PlatformId, text = 'hello', autoPost = true): Promise<PostResultMessage> {
  return createPlatformPoster({ openedTabs: { record: vi.fn(), forget: vi.fn() } })
    .postToPlatform(platform, text, undefined, undefined, undefined, autoPost);
}

describe('posting stops for a held-back account', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    tabUrl = COMPOSE_URL;
    mocks.tryApiPath.mockResolvedValue('no-credentials');
    mocks.openOrFocusTab.mockImplementation(async () => ({
      tab: { id: 42, url: COMPOSE_URL },
      wasCreated: true,
    }));
    vi.stubGlobal('browser', {
      ...(globalThis as { browser?: object }).browser,
      tabs: { get: async () => ({ id: 42, url: tabUrl }) },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('still retries an ordinary pre-submit failure', async () => {
    mocks.sendPostMessageWhenReady.mockResolvedValue(stopped('mastodon', undefined));

    await run(post('mastodon'));

    expect(mocks.openOrFocusTab.mock.calls.length).toBeGreaterThan(1);
  });

  it.each(STOPS)('%s: no automatic retry in a post or a preview', async (_stop, userAction) => {
    mocks.sendPostMessageWhenReady.mockResolvedValue(stopped('mastodon', userAction));

    for (const autoPost of [true, false]) {
      mocks.openOrFocusTab.mockClear();
      const result = await run(post('mastodon', 'hello', autoPost));
      expect(result).toMatchObject({ success: false, userAction });
      expect(result.uncertain).toBeUndefined();
      expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    }
  });

  it.each(STOPS)('%s: sends no further part of a thread', async (_stop, userAction) => {
    mocks.sendPostMessageWhenReady.mockResolvedValue(stopped('mastodon', userAction));

    await run(post('mastodon', THREAD));

    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledOnce();
  });

  it.each(STOPS)('%s: a thread stopped at part 2 stays uncertain', async (_stop, userAction) => {
    mocks.sendPostMessageWhenReady
      .mockResolvedValueOnce({ type: 'POST_RESULT', platform: 'mastodon', success: true, url: PART_URL })
      .mockResolvedValue(stopped('mastodon', userAction));

    const result = await run(post('mastodon', THREAD));

    expect(result).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      url: PART_URL,
    });
    expect(mocks.sendPostMessageWhenReady).toHaveBeenCalledTimes(2);
  });

  it.each(STOPS)('%s: the other networks still finish', async (_stop, userAction) => {
    mocks.sendPostMessageWhenReady.mockImplementation(async (
      _tabId: number,
      { platform }: { platform: PlatformId },
    ): Promise<PostResultMessage> => (platform === 'mastodon'
      ? stopped(platform, userAction)
      : { type: 'POST_RESULT', platform, success: true, url: PART_URL }));

    const results = await run(runPostScheduler({
      platforms: ['mastodon', 'misskey', 'threads'],
      autoPost: true,
      planOptions: { hasVideo: false, hasImages: false },
      post: (platform) => post(platform),
      onResult: vi.fn(),
    }));

    expect(Object.fromEntries(results.map((r) => [r.platform, r.success]))).toEqual({
      mastodon: false,
      misskey: true,
      threads: true,
    });
  });

  it.each([
    ['https://social.example/login', 'sign-in'],
    ['https://social.example/challenge/', 'complete-captcha'],
    ['https://social.example/accounts/suspended/', 'account-restricted'],
  ])('does not drive a tab that was sent to %s', async (url, userAction) => {
    tabUrl = url;

    expect(await run(post('mastodon'))).toMatchObject({ success: false, userAction });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
    expect(mocks.sendPostMessageWhenReady).not.toHaveBeenCalled();
  });

  it('checks the tab again when a step fails', async () => {
    mocks.sendPostMessageWhenReady.mockImplementation(async () => {
      tabUrl = 'https://social.example/challenge/';
      throw new Error('Receiving end does not exist');
    });

    expect(await run(post('mastodon'))).toMatchObject({ userAction: 'complete-captcha' });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
  });

  it('keeps the result uncertain when the tab is challenged after submit', async () => {
    mocks.sendPostMessageWhenReady.mockImplementation(async () => {
      tabUrl = 'https://social.example/challenge/';
      return { ...stopped('mastodon', undefined), flow: { submitReached: true } };
    });

    expect(await run(post('mastodon'))).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
    });
    expect(mocks.openOrFocusTab).toHaveBeenCalledOnce();
  });

  it('reports an API 429 once, without a DOM attempt', async () => {
    mocks.tryApiPath.mockResolvedValue({ success: false, error: 'statuses 429: slow down' });

    expect(await run(post('mastodon', THREAD))).toMatchObject({ success: false, userAction: 'wait' });
    expect(mocks.tryApiPath).toHaveBeenCalledOnce();
    expect(mocks.openOrFocusTab).not.toHaveBeenCalled();
  });
});
