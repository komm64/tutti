// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PostResultMessage, PostToPlatformMessage } from '../messages';

vi.mock('./user-detect', () => ({ detectAndReportUser: vi.fn() }));
vi.mock('./posting-status-banner', () => ({ showPostingStatusBanner: () => () => undefined }));
vi.mock('./logger', () => ({
  initLogLevelFromSettings: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn() },
}));

import { bootstrapContentScript } from './content-script-bootstrap';
import { maybeConfirmDialog } from './flow-finalization';
import { clickElementInMainWorld } from './image';
import { executePostFlow } from './post-flow';
import {
  acquireSubmitPermit,
  hasPostSubmissionStarted,
  markPostSubmissionStarted,
  resetPostSubmissionState,
} from './post-submission-state';
import { waitForUserAction } from './user-action-wait';
import { clickElementWithPacing } from './web-action-pacing';

const originalBrowser = (globalThis as { browser?: object }).browser;
const RESULT: PostResultMessage = { type: 'POST_RESULT', platform: 'mastodon', success: true };

function startPage(
  runPost: () => Promise<PostResultMessage>,
  askPermit: () => Promise<unknown> = async () => ({ ok: true }),
) {
  let listener!: (message: unknown, sender: unknown, reply: (value: unknown) => void) => unknown;
  vi.stubGlobal('browser', {
    ...originalBrowser,
    runtime: {
      onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
      sendMessage: askPermit,
    },
  });
  bootstrapContentScript({
    platform: 'mastodon',
    displayName: 'Mastodon',
    selectors: {},
    detectUser: () => null,
    runPost,
  });
  return (message: Partial<PostToPlatformMessage>) => new Promise<PostResultMessage>((resolve) => {
    listener(
      { type: 'POST_TO_PLATFORM', platform: 'mastodon', text: 'hello', ...message },
      {},
      (value) => resolve(value as PostResultMessage),
    );
  });
}

/** Adds a Post button that the site enables only after `enabledAfterMs`. */
function addPostButton(enabledAfterMs: number) {
  document.body.innerHTML = '<button id="post" disabled>Post</button>';
  const button = document.querySelector('button')!;
  const clicked = vi.fn();
  button.addEventListener('click', clicked);
  setTimeout(() => { button.disabled = false; }, enabledAfterMs);
  return clicked;
}

const submit = async () => {
  await executePostFlow({ prefillsViaUrl: true, postButtonSelector: '#post', text: '' });
  return RESULT;
};

describe('page work after the post deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    resetPostSubmissionState();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['clicks Post before', 60_000, 1],
    ['never clicks Post after', 5_000, 0],
  ])('%s the deadline', async (_label, budgetMs, clicks) => {
    const clicked = addPostButton(8_000);
    const reply = startPage(submit)({ deadlineAt: Date.now() + budgetMs });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await reply).toMatchObject({
      success: clicks === 1,
      flow: { submitReached: clicks === 1 },
    });
    expect(clicked).toHaveBeenCalledTimes(clicks);
  });

  it.each([
    ['the background gave up', async () => ({ ok: false })],
    ['the background does not answer', async () => { throw new Error('no receiver'); }],
  ])('never clicks Post when %s', async (_label, askPermit) => {
    const clicked = addPostButton(0);
    const reply = startPage(submit, askPermit)({ deadlineAt: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await reply).toMatchObject({ success: false, flow: { submitReached: false } });
    expect(clicked).not.toHaveBeenCalled();
  });

  it('refuses a final click that skipped the permit', async () => {
    resetPostSubmissionState(Infinity, async () => true);
    expect(() => markPostSubmissionStarted()).toThrow('acquireSubmitPermit');
    await acquireSubmitPermit();
    expect(() => markPostSubmissionStarted()).not.toThrow();
  });

  it('keeps the old deadline when a preview reaches the same tab', async () => {
    const clicked = addPostButton(8_000);
    const send = startPage(submit);
    const late = send({ deadlineAt: Date.now() + 5_000 });
    await vi.advanceTimersByTimeAsync(6_000);

    expect(await send({ dryRun: true, deadlineAt: Date.now() + 120_000 })).toMatchObject({
      success: false,
      flow: { submitReached: false, failedStep: 'previous-post-running' },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await late).toMatchObject({ success: false });
    expect(clicked).not.toHaveBeenCalled();

    // The page is usable again once the old run has ended.
    const preview = send({ dryRun: true, deadlineAt: Date.now() + 120_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await preview).toMatchObject({ success: true });
  });

  it.each([
    ['ignores a second copy of the page script', 'extension-id', 1],
    ['ignores the marker of a dead copy', undefined, 2],
  ])('%s', (_label, id, listeners) => {
    vi.stubGlobal('__tuttiPageScriptRuntime', undefined);
    const addListener = vi.fn();
    const start = () => bootstrapContentScript({
      platform: 'mastodon',
      displayName: 'Mastodon',
      selectors: {},
      detectUser: () => null,
      runPost: submit,
    });
    vi.stubGlobal('browser', { ...originalBrowser, runtime: { id, onMessage: { addListener } } });
    start();
    start();
    expect(addListener).toHaveBeenCalledTimes(listeners);
  });

  it('does not count a refused click as a submit', () => {
    resetPostSubmissionState(Date.now());
    expect(() => markPostSubmissionStarted()).toThrow();
    expect(hasPostSubmissionStarted()).toBe(false);
  });

  it('refuses paced and page-world clicks once the pause ends too late', async () => {
    resetPostSubmissionState(Date.now() + 100);
    const button = document.createElement('button');
    const clicked = vi.fn();
    button.addEventListener('click', clicked);
    const posted = vi.spyOn(window, 'postMessage');

    const paced = expect(clickElementWithPacing(button)).rejects.toThrow();
    const pageWorld = expect(clickElementInMainWorld('button')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([paced, pageWorld]);

    expect(clicked).not.toHaveBeenCalled();
    expect(posted).not.toHaveBeenCalled();
  });

  it.each([
    ['resumes when the user finishes in time', 60_000, 20_000, true],
    ['gives up at the deadline, not at the longer wait', 10_000, 20_000, false],
  ])('user action: %s', async (_label, budgetMs, doneAfterMs, resumed) => {
    const startedAt = Date.now();
    resetPostSubmissionState(startedAt + budgetMs);
    let endedAt = 0;
    const waiting = waitForUserAction(() => Date.now() - startedAt >= doneAfterMs, 300_000)
      .finally(() => { endedAt = Date.now(); });
    await vi.advanceTimersByTimeAsync(300_000);

    expect(await waiting).toBe(resumed);
    expect(endedAt - startedAt).toBeLessThanOrEqual(Math.min(budgetMs, doneAfterMs) + 1_000);
  });

  it('does not accept a confirmation dialog after the deadline', async () => {
    resetPostSubmissionState(Date.now() + 100);
    document.body.innerHTML = '<div role="dialog"><button>Post anyway</button></div>';
    const clicked = vi.fn();
    document.querySelector('button')!.addEventListener('click', clicked);

    const confirm = expect(maybeConfirmDialog(['Post anyway'])).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    await confirm;
    expect(clicked).not.toHaveBeenCalled();
  });
});
