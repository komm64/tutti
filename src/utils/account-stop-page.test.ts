// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PostResultMessage } from '../messages';

const injectImages = vi.hoisted(() => vi.fn());
const dropImages = vi.hoisted(() => vi.fn());

vi.mock('./image', () => ({ injectImages, dropImages, injectTextIntoElement: vi.fn() }));
vi.mock('./user-detect', () => ({ detectAndReportUser: vi.fn() }));
vi.mock('./posting-status-banner', () => ({ showPostingStatusBanner: () => () => undefined }));
vi.mock('./logger', () => ({
  initLogLevelFromSettings: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn() },
}));

import { bootstrapContentScript } from './content-script-bootstrap';
import { executePostFlow } from './post-flow';
import { acquireSubmitPermit, markPostSubmissionStarted } from './post-submission-state';
import { retryDetachedClick } from './retry-detached-click';

const LOGIN_FORM = '<form><input type="password"></form>';
const originalBrowser = (globalThis as { browser?: object }).browser;

/** Sends one post to a content script whose page-specific part is `runPost`. */
function post(runPost: () => Promise<PostResultMessage>): Promise<PostResultMessage> {
  let listener!: (message: unknown, sender: unknown, reply: (value: unknown) => void) => unknown;
  vi.stubGlobal('browser', {
    ...originalBrowser,
    runtime: {
      onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
      sendMessage: async () => ({ ok: true }),
    },
  });
  bootstrapContentScript({
    platform: 'mastodon',
    displayName: 'Mastodon',
    selectors: {},
    detectUser: () => null,
    runPost,
  });
  return new Promise((resolve) => {
    listener(
      { type: 'POST_TO_PLATFORM', platform: 'mastodon', text: 'my login captcha 429 story' },
      {},
      (value) => resolve(value as PostResultMessage),
    );
  });
}

describe('account stop in the posting page', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not drive a page that shows a login form', async () => {
    document.body.innerHTML = LOGIN_FORM;
    const runPost = vi.fn();

    expect(await post(runPost)).toMatchObject({
      success: false,
      userAction: 'sign-in',
      flow: { submitReached: false, failedStep: 'verify-login' },
    });
    expect(runPost).not.toHaveBeenCalled();
  });

  it('does not drive a page that was served as HTTP 429', async () => {
    vi.spyOn(performance, 'getEntriesByType')
      .mockReturnValue([{ responseStatus: 429 }] as unknown as PerformanceEntryList);
    const runPost = vi.fn();

    expect(await post(runPost)).toMatchObject({ success: false, userAction: 'wait' });
    expect(runPost).not.toHaveBeenCalled();
  });

  it('ignores the same words in the post and in the feed', async () => {
    document.body.innerHTML = '<article>login captcha suspended too many requests 429</article>';
    const ok: PostResultMessage = { type: 'POST_RESULT', platform: 'mastodon', success: true };

    expect(await post(async () => ok)).toMatchObject({ success: true });
  });

  it('names the stop when a step fails on a login form that rendered late', async () => {
    expect(await post(async () => {
      document.body.innerHTML = LOGIN_FORM;
      throw new Error('editor not found');
    })).toMatchObject({ success: false, userAction: 'sign-in' });
  });

  it('names a rate-limited media upload', async () => {
    const result = await post(async () => {
      throw new Error('Media upload failed (HTTP 429).');
    });

    expect(result).toMatchObject({ success: false, userAction: 'wait' });
    expect(result.error).toContain('HTTP 429');
  });

  it('keeps a post uncertain when the stop appears after submit', async () => {
    expect(await post(async () => {
      await acquireSubmitPermit();
      markPostSubmissionStarted();
      document.body.innerHTML = LOGIN_FORM;
      throw new Error('Media upload failed (HTTP 429).');
    })).toMatchObject({
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      flow: { submitReached: true },
    });
  });

  it.each([
    ['tries', '', 2],
    ['does not try', LOGIN_FORM, 1],
  ])('%s the other attach method after a timeout', async (_label, html, attempts) => {
    document.body.innerHTML = html;
    const timeout = new Error('Timed out while waiting for the media upload or preview');
    injectImages.mockRejectedValue(timeout);
    dropImages.mockRejectedValue(timeout);

    await expect(executePostFlow({
      prefillsViaUrl: true,
      postButtonSelector: 'button',
      fileInputSelector: 'input',
      dropTargetSelector: 'body',
      text: '',
      images: [{ name: 'a.png', type: 'image/png', data: 'AA==' }],
    })).rejects.toThrow('Timed out');
    expect(injectImages.mock.calls.length + dropImages.mock.calls.length).toBe(attempts);
  });

  it('does not repeat a lost click on a login form', async () => {
    document.body.innerHTML = LOGIN_FORM;
    const click = vi.fn().mockRejectedValue(new Error('click target not found'));

    await expect(retryDetachedClick(click)).rejects.toThrow('click target not found');
    expect(click).toHaveBeenCalledOnce();
  });
});
