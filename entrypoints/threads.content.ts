import { log } from '../src/utils/logger';
import type {
  ImageAttachment,
  PostResultMessage,
} from '../src/messages';
import { THREADS_SELECTORS, threadsAdapter } from '../src/adapters/threads';
import { findClickableByText, sleep, waitForCondition } from '../src/utils/dom';
import { runComposerEngine, type ComposerDriver } from '../src/utils/composer-engine';
import { clickElementInMainWorld } from '../src/utils/image';
import { resolveSelectors } from '../src/utils/selector-overrides';
import { bootstrapContentScript } from '../src/utils/content-script-bootstrap';
import { hashCaptureText, readFreshCapturedPost } from '../src/utils/post-capture-record';
import { openReplyComposerIfOnPostPage } from '../src/utils/reply-compose';
import { detectThreadsUserFromDocument } from '../src/utils/threads-user-detect';
import { findThreadsMediaRejection, hasThreadsMediaPreview } from '../src/utils/threads-media-preview';
import { resolveThreadsPostEvidenceUrl } from '../src/utils/threads-post-evidence';
import { retryDetachedClick } from '../src/utils/retry-detached-click';
import { settleThreadsPost } from '../src/utils/threads-post-settlement';
import { fetchLatestThreadsPostUrl, normalizeThreadsPostUrl } from '../src/utils/threads-profile';
import { waitForWebActionPacing } from '../src/utils/web-action-pacing';
import {
  THREADS_POST_BUTTON_TEXTS,
  findThreadsComposerTrigger,
  findThreadsDialogPostButton,
  findThreadsInlineComposerPrompt,
} from '../src/utils/threads-composer-selectors';

const THREADS_COMPOSER_PROMPT_WAIT_MS = 3_000;
const THREADS_URL_CAPTURE_TIMEOUT_MS = 25_000;

function detectThreadsUser(): string | null {
  return detectThreadsUserFromDocument(document);
}

export default defineContentScript({
  matches: ['https://www.threads.net/*', 'https://www.threads.com/*'],
  main: () => bootstrapContentScript({
    platform: 'threads',
    displayName: threadsAdapter.name,
    selectors: THREADS_SELECTORS,
    detectUser: detectThreadsUser,
    runPost,
  }),
});

interface ThreadsComposerContext {
  sel: typeof THREADS_SELECTORS;
  postingUser: string | null;
  hasMedia: boolean;
  hasVideo: boolean;
  postSettleTimeoutMs: number;
  preSubmitPostUrl: string | undefined;
  preSubmitProfilePostUrl: string | undefined;
  replyContinuation: boolean;
  textareaSelector: string;
  dropTargetSelector: string | undefined;
}

const threadsComposerDriver: ComposerDriver<ThreadsComposerContext> = {
  platform: 'threads',
  prepare: async ({ text, images, dryRun }) => {
    const sel = await resolveSelectors('threads', THREADS_SELECTORS);
    const postingUser = detectThreadsUser()?.replace(/^@/, '') ?? null;
    const hasMedia = !!images?.length;
    const hasVideo = !!images?.some((image) => image.type.startsWith('video/'));
    const postSettleTimeoutMs = hasVideo ? 90_000 : hasMedia ? 35_000 : 25_000;
    const preSubmitPostUrl = normalizeThreadsPostUrl(location.href, location.origin);
    const preSubmitProfilePostUrl = !dryRun && postingUser
      ? await fetchLatestThreadsPostUrl(postingUser)
      : undefined;
    if (!dryRun) {
      try {
        localStorage.removeItem('tutti:threads-latest-post');
        localStorage.setItem('tutti:threads-pending-text-hash', hashCaptureText(text));
        if (postingUser) localStorage.setItem('tutti:threads-pending-user', postingUser);
        else localStorage.removeItem('tutti:threads-pending-user');
      } catch { /* ignore storage failures */ }
    }
    const replyTextareaSelector =
      '[role="dialog"] div[contenteditable="true"][role="textbox"], [role="dialog"] div[contenteditable="plaintext-only"]';
    const replyContinuation = await openReplyComposerIfOnPostPage('threads', replyTextareaSelector, {
      timeoutMs: 20_000,
      clickInMainWorld: true,
    });
    if (!replyContinuation) {
      await ensureThreadsComposerOpen(sel.textarea, postingUser);
    }
    return {
      sel,
      postingUser,
      hasMedia,
      hasVideo,
      postSettleTimeoutMs,
      preSubmitPostUrl,
      preSubmitProfilePostUrl,
      replyContinuation,
      textareaSelector: replyContinuation ? replyTextareaSelector : sel.textarea,
      dropTargetSelector: replyContinuation
        ? '[role="dialog"] [role="textbox"]'
        : sel.dropTarget,
    };
  },
  buildPostFlowOptions: (ctx, { text, images, dryRun }) => ({
    prefillsViaUrl: ctx.replyContinuation ? false : threadsAdapter.prefillsViaUrl,
    textareaSelector: ctx.textareaSelector,
    // Threads の post button は React Native Web で aria-label / data-testid が
    // 不安定。テキスト「投稿」「Post」で探す finder を使う。
    postButtonFinder: findThreadsPostButton,
    fileInputSelector: ctx.sel.fileInput,
    dropTargetSelector: ctx.dropTargetSelector,
    mediaAttachOrder: ['input', 'drop'],
    text,
    images,
    postButtonTimeoutMs: 12000,
    dryRun,
    requireMediaAccepted: ctx.hasMedia,
    requireMediaPreview: ctx.hasMedia,
    beforeDropDelayMs: ctx.hasMedia ? 5000 : undefined,
    clickPostButton: () => clickLiveThreadsElement(
      () => findThreadsDialogPostButton(document, { requireEnabled: true }),
      false,
    ),
  }),
  mediaProof: (ctx) => ({
    timeoutMs: ctx.hasVideo ? 30_000 : 10_000,
    intervalMs: 250,
    hasPreview: () => hasThreadsMediaPreview(document),
    findRejection: () => {
      const rejection = findThreadsMediaRejection(document);
      return rejection ? `Threads rejected the media: ${rejection}` : null;
    },
    missingErrorMessage: 'Threads did not show the attached media preview before submit.',
  }),
  settle: async (ctx, { text }) => {
    const capturedPost = captureThreadsPostUrlWithinBudget(
      text,
      ctx.postingUser,
      ctx.preSubmitProfilePostUrl,
      ctx.preSubmitPostUrl,
      THREADS_URL_CAPTURE_TIMEOUT_MS,
    );
    const settlement = await settleThreadsPost({
      timeoutMs: ctx.postSettleTimeoutMs,
      isDraftOpen: () => isThreadsDraftOpen(text, ctx.textareaSelector),
      findPostEvidence: () => findThreadsPostEvidenceUrl(text, ctx.preSubmitPostUrl),
      findRejection: () => findThreadsMediaRejection(document),
    });
    if (settlement.outcome === 'rejected') {
      return {
        status: 'rejected',
        error: `Threads rejected the post: ${settlement.rejection}`,
      };
    }
    if (settlement.outcome === 'confirmed') {
      log.info('Threads: post evidence observed after the initial submit');
    } else if (settlement.outcome === 'closed') {
      log.info('Threads: composer closed after the initial submit');
    }
    const captured = settlement.url ?? await capturedPost;
    if (captured) {
      return { status: 'confirmed', url: captured };
    }
    if (settlement.outcome === 'uncertain') {
      return {
        status: 'uncertain',
        error:
          'Threads kept the original composer open and no post evidence appeared ' +
          'after one submit attempt. Check Threads before retrying.',
      };
    }
    return { status: 'settled' };
  },
};

async function runPost(
  text: string,
  images?: ImageAttachment[],
  dryRun?: boolean,
): Promise<PostResultMessage> {
  return await runComposerEngine(threadsComposerDriver, { text, images, dryRun });
}

async function ensureThreadsComposerOpen(
  textareaSelector: string,
  postingUser?: string | null,
): Promise<void> {
  if (document.querySelector(textareaSelector)) return;

  // The wide layout's sidebar Create can open a floating composer that is not a
  // dialog. Give the inline prompt a moment to render before falling back to
  // Create, which the compact layout needs (it has no inline prompt).
  await waitForCondition<HTMLElement>(
    () => findThreadsInlineComposerPrompt(document, postingUser),
    { timeoutMs: THREADS_COMPOSER_PROMPT_WAIT_MS, intervalMs: 100 },
  );
  await retryDetachedClick(
    () => clickLiveThreadsElement(() => findThreadsComposerTrigger(document, postingUser)),
    () => sleep(150),
  );
  const textarea = await waitForCondition<HTMLElement>(
    () => document.querySelector<HTMLElement>(textareaSelector),
    { timeoutMs: 12_000 },
  );
  if (!textarea) {
    throw new Error('Threads composer dialog did not open from the authenticated home page.');
  }
}

async function clickLiveThreadsElement(
  finder: () => HTMLElement | null,
  pace = true,
): Promise<void> {
  if (pace) {
    await waitForWebActionPacing('interaction');
  }
  const target = await waitForCondition<HTMLElement>(
    finder,
    { timeoutMs: 12_000, intervalMs: 100 },
  );
  if (!target) throw new Error('Threads click target not found');

  const marker = `tutti-threads-click-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  target.setAttribute('data-tutti-click-marker', marker);
  try {
    await clickElementInMainWorld(
      `[data-tutti-click-marker="${marker}"]`,
      undefined,
      { pacing: false },
    );
  } finally {
    target.removeAttribute('data-tutti-click-marker');
  }
}

async function captureThreadsPostUrlWithinBudget(
  text: string,
  username: string | null,
  preSubmitProfilePostUrl: string | undefined,
  preSubmitPostUrl: string | undefined,
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let nextProfileFetchAt = 0;
  while (Date.now() < deadline) {
    const trustedEvidence = findThreadsPostEvidenceUrl(text, preSubmitPostUrl);
    if (trustedEvidence) return trustedEvidence;

    if (username && preSubmitProfilePostUrl && Date.now() >= nextProfileFetchAt) {
      const currentProfilePostUrl = await fetchLatestThreadsPostUrl(
        username,
        Math.min(5_000, Math.max(1, deadline - Date.now())),
      );
      // The exact capture may have arrived while the profile was loading.
      const captured = findThreadsPostEvidenceUrl(text, preSubmitPostUrl) ??
        resolveThreadsPostEvidenceUrl({ preSubmitProfilePostUrl, currentProfilePostUrl });
      if (captured) return captured;
      nextProfileFetchAt = Date.now() + 2_000;
    }
    await sleep(250);
  }
  return null;
}

/**
 * Threads の post button を見つける。
 *   1. aria-label "Post"/"投稿" の完全一致
 *   2. テキスト内容 "Post"/"投稿"/"投稿する" の完全一致(複数あれば最後)
 */
function findThreadsPostButton(): HTMLElement | null {
  const dialogButton = findThreadsDialogPostButton(document);
  if (dialogButton) return dialogButton;
  for (const sel of [
    '[aria-label="Post"]',
    '[aria-label="投稿"]',
    '[aria-label="Post now"]',
  ]) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) return el;
  }
  return findClickableByText([...THREADS_POST_BUTTON_TEXTS]);
}

function isThreadsDraftOpen(text: string, textareaSelector: string): boolean {
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]'));
  if (text.trim()) {
    return dialogs.some((dialog) => (dialog.textContent ?? '').includes(text));
  }
  return dialogs.some((dialog) => !!dialog.querySelector(textareaSelector));
}

function findThreadsPostEvidenceUrl(text: string, preSubmitPostUrl?: string): string | undefined {
  const direct = normalizeThreadsPostUrl(location.href, location.origin);
  let exactCapturedPostUrl: string | undefined;
  try {
    exactCapturedPostUrl = readMatchingThreadsCapturedPostUrl(text);
  } catch {
    // Durable capture remains unavailable until the API/profile path resolves.
  }
  // Do not infer confirmation from arbitrary rendered feed links. The open
  // composer and unrelated posts share high-level ancestors on Threads, which
  // can make short text such as hashtags appear to belong to the first stale
  // post link in the document.
  return resolveThreadsPostEvidenceUrl({
    currentPostUrl: direct,
    preSubmitPostUrl,
    exactCapturedPostUrl,
  });
}

function readMatchingThreadsCapturedPostUrl(text: string): string | undefined {
  const record = readFreshCapturedPost(
    localStorage.getItem('tutti:threads-latest-post'),
    text,
    120_000,
  );
  return record?.url && record.textHash === hashCaptureText(text)
    ? record.url
    : undefined;
}
