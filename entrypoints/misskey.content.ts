import { log } from '../src/utils/logger';
import type {
  ImageAttachment,
  PostResultMessage,
} from '../src/messages';
import { MISSKEY_SELECTORS, misskeyAdapter } from '../src/adapters/misskey';
import {
  pollComposerSettlement,
  runComposerEngine,
  type ComposerDriver,
} from '../src/utils/composer-engine';
import { waitForCondition } from '../src/utils/dom';
import { clickElementInMainWorld } from '../src/utils/image';
import { resolveSelectors } from '../src/utils/selector-overrides';
import { bootstrapContentScript } from '../src/utils/content-script-bootstrap';
import { getPostSubmissionStartedAt } from '../src/utils/post-submission-state';
import { isMisskeyComposePresent, isMisskeySignInRequiredPage } from '../src/utils/misskey-page-state';
import { t } from '../src/utils/i18n';
import { fetchMisskeyRecentNoteUrl } from '../src/utils/misskey-recent-note-url';
import {
  createMisskeySubmitMonitor,
  findMisskeyPostForm,
  hasMisskeyAttachments,
  type MisskeyComposerSelectors,
} from '../src/utils/misskey-composer';
import { hashCaptureText, readFreshCapturedPost } from '../src/utils/post-capture-record';

const LATEST_POST_KEY = 'tutti:misskey-latest-post';
const POST_BUTTON_TEXTS = ['投稿', 'ノート', 'Note', 'Post', 'Submit'];

function detectMisskeyUser(): string | null {
  type Strategy = { name: string; fn: () => string | null };
  const strategies: Strategy[] = [
    {
      name: 'localStorage account',
      fn: () => {
        try {
          const raw = localStorage.getItem('account');
          if (raw) {
            const data = JSON.parse(raw) as { username?: string; host?: string };
            if (data.username) return data.username + (data.host ? '@' + data.host : '');
          }
        } catch { /* ignore */ }
        return null;
      },
    },
    {
      name: 'header username',
      fn: () => {
        const t = document.querySelector('header .username, .username[data-cy-username]')?.textContent?.trim();
        return t || null;
      },
    },
    {
      name: 'meta og:url',
      fn: () => {
        const m = document
          .querySelector<HTMLMetaElement>('meta[property="og:url"]')
          ?.content?.match(/misskey[^/]+\/@([\w.-]+)/);
        return m?.[1] ?? null;
      },
    },
  ];
  for (const s of strategies) {
    try {
      const r = s.fn();
      if (r) {
        const handle = r.startsWith('@') ? r : '@' + r;
        log.info(`misskey detection succeeded via "${s.name}"`);
        return handle;
      }
    } catch (e) {
      log.warn(`misskey strategy "${s.name}" threw:`, e);
    }
  }
  log.warn('misskey: 全戦略失敗。localStorage keys =',
    (() => { const ks: string[] = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k) ks.push(k); } return ks; })(),
  );
  return null;
}

export default defineContentScript({
  matches: ['https://misskey.io/*'],
  main: () => bootstrapContentScript({
    platform: 'misskey',
    displayName: misskeyAdapter.name,
    selectors: MISSKEY_SELECTORS,
    detectUser: detectMisskeyUser,
    runPost,
  }),
});

async function runPost(
  text: string,
  images?: ImageAttachment[],
  dryRun?: boolean,
): Promise<PostResultMessage> {
  const sel = await resolveSelectors('misskey', MISSKEY_SELECTORS);
  const initialPageState = await waitForCondition<'compose' | 'sign-in'>(() => {
    if (isMisskeyComposePresent(document, sel)) return 'compose';
    if (isMisskeySignInRequiredPage(document, sel)) return 'sign-in';
    return null;
  }, { timeoutMs: 5000, intervalMs: 200 });
  if (initialPageState === 'sign-in') {
    log.warn('misskey: sign-in required page detected before post flow');
    return buildMisskeySignInRequiredResult(dryRun);
  }

  return await runComposerEngine(createMisskeyComposerDriver(sel), {
    text,
    images,
    dryRun,
  });
}

function createMisskeyComposerDriver(
  sel: MisskeyComposerSelectors & { dropTarget: string },
): ComposerDriver<MisskeyComposerSelectors> {
  return {
    platform: 'misskey',
    prepare: async ({ text, dryRun }) => {
      if (!dryRun) {
        try {
          localStorage.removeItem(LATEST_POST_KEY);
          localStorage.setItem('tutti:misskey-pending-text-hash', hashCaptureText(text));
        } catch { /* ignore storage failures */ }
      }
      return sel;
    },
    buildPostFlowOptions: (_ctx, { text, images, dryRun }) => ({
      prefillsViaUrl: misskeyAdapter.prefillsViaUrl,
      textareaSelector: sel.textarea,
      postButtonSelector: sel.postButton,
      postButtonTexts: POST_BUTTON_TEXTS,
      dropTargetSelector: sel.dropTarget,
      // Misskey uploads after submit, so no upload can be observed here.
      // mediaProof below checks that the form holds the files instead.
      requireVideoAccepted: false,
      text,
      images,
      dryRun,
      clickPostButton: () => (
        document.querySelector(sel.postButton)
          ? clickElementInMainWorld(sel.postButton, undefined, { pacing: false })
          : clickElementInMainWorld('button, [role="button"]', POST_BUTTON_TEXTS, { pacing: false })
      ),
    }),
    mediaProof: (_ctx, { images = [] }) => ({
      timeoutMs: hasVideo(images) ? 120_000 : 30_000,
      hasPreview: () => {
        const form = findMisskeyPostForm(sel);
        return !!form && hasMisskeyAttachments(form, images.map(({ type }) => type));
      },
      missingErrorMessage: t('runtimeImageAttachFailed'),
    }),
    settle: async (_ctx, { text, images = [] }) => {
      const monitor = createMisskeySubmitMonitor(sel);
      const settlement = await pollComposerSettlement({
        timeoutMs: hasVideo(images) ? 5 * 60_000 : images.length > 0 ? 60_000 : 30_000,
        findReceipt: () => readCapturedNoteUrl(text),
        isSettled: () => location.pathname !== '/share' || monitor.isSettled(),
        findRejection: () => monitor.isUploadAborted() ? t('runtimeImageAttachFailed') : null,
        timeoutErrorMessage: t('runtimePostUncertain'),
      });
      if (settlement.status !== 'settled') return settlement;
      const url = await fetchMisskeyRecentNoteUrl(text, getPostSubmissionStartedAt());
      return url ? { status: 'confirmed', url } : settlement;
    },
  };
}

function hasVideo(images: readonly ImageAttachment[]): boolean {
  return images.some(({ type }) => type.startsWith('video/'));
}

function readCapturedNoteUrl(text: string): string | undefined {
  try {
    return readFreshCapturedPost(localStorage.getItem(LATEST_POST_KEY), text, 120_000)?.url;
  } catch {
    return undefined;
  }
}

function buildMisskeySignInRequiredResult(dryRun?: boolean): PostResultMessage {
  return {
    type: 'POST_RESULT',
    platform: 'misskey',
    success: false,
    userAction: 'sign-in',
    flow: {
      mode: dryRun ? 'preview' : 'post',
      submitReached: false,
      failedStep: 'verify-login',
    },
    error: `${t('failureReasonLogin')} (Misskey)`,
  };
}
