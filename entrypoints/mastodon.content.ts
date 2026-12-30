import { log } from '../src/utils/logger';
import type {
  ImageAttachment,
  PostResultMessage,
} from '../src/messages';
import {
  MASTODON_SELECTORS,
  mastodonAdapter,
} from '../src/adapters/mastodon';
import {
  pollComposerSettlement,
  runComposerEngine,
  type ComposerDriver,
} from '../src/utils/composer-engine';
import { resolveSelectors } from '../src/utils/selector-overrides';
import { bootstrapContentScript } from '../src/utils/content-script-bootstrap';
import {
  hashCaptureText,
  readFreshCapturedPost,
} from '../src/utils/post-capture-record';
import { openReplyComposerIfOnPostPage } from '../src/utils/reply-compose';
import { waitForCondition } from '../src/utils/dom';
import { t } from '../src/utils/i18n';
import { hasPostSubmissionStarted } from '../src/utils/post-submission-state';

/**
 * GIF / 動画は upload API が 202 を返したあと server 側で変換処理が続く。処理中も
 * Publish は押せてしまい、押すと media 抜きで本文だけ投稿される。
 * 旧 UI は .upload-progress が処理中表示。redesign の attachments__mediaUpload は
 * 処理後も残るが、処理中は中身が空で ALT ボタンが無い。CSS module 接頭辞は
 * `_compose_redesign_` → `_compose_components_` (2026-10-30) と変わるので
 * `_attachments__` 以降だけで照合する。
 */
const MASTODON_MEDIA_PROCESSING_TIMEOUT_MS = 180_000;

function isMastodonMediaProcessing(): boolean {
  if (document.querySelector('.upload-progress')) return true;
  return Array.from(document.querySelectorAll('[class*="_attachments__mediaUpload"]'))
    .some((el) => !el.querySelector('[class*="_attachments__mediaMenuAltButton"]'));
}

async function waitForMastodonMediaProcessed(): Promise<void> {
  const done = await waitForCondition(
    () => (isMastodonMediaProcessing() ? null : true),
    { timeoutMs: MASTODON_MEDIA_PROCESSING_TIMEOUT_MS, intervalMs: 250 },
  );
  if (!done) throw new Error('Mastodon: media is still processing; the post was not submitted');
}

/** Counts and flags only: this line ends up in user reports. */
function logMissingComposer(): void {
  const mount = document.querySelector('#mastodon-compose');
  log.warn(
    `mastodon: no composer (sharePage=${location.pathname === '/share'}, ` +
    `visibility=${document.visibilityState}, ready=${document.readyState}, ` +
    `mount=${!!mount}, mountChildren=${mount?.childElementCount ?? 0}, ` +
    `forms=${document.forms.length}, textareas=${document.querySelectorAll('textarea').length})`,
  );
}

function detectMastodonUser(): string | null {
  type Strategy = { name: string; fn: () => string | null };
  const strategies: Strategy[] = [
    {
      name: 'meta initialState (verify_credentials)',
      fn: () => {
        const meta = document.querySelector<HTMLMetaElement>('div[data-component="Compose"], #initial-state');
        // Mastodon Web は #initial-state スクリプトに JSON を埋める
        const script = document.querySelector<HTMLScriptElement>('script#initial-state');
        if (script) {
          try {
            const data = JSON.parse(script.textContent ?? '{}') as {
              meta?: { me?: string };
              accounts?: Record<string, { acct?: string }>;
            };
            const me = data.meta?.me;
            const acct = me ? data.accounts?.[me]?.acct : null;
            if (acct) return acct;
          } catch { /* ignore */ }
        }
        void meta;
        return null;
      },
    },
    {
      name: 'compose-form display-name',
      fn: () => {
        const acc = document.querySelector(
          '.compose-form .display-name__account, .compose-form .account__display-name',
        );
        const t = acc?.textContent?.trim();
        return t || null;
      },
    },
    {
      name: '.display-name__account anywhere',
      fn: () => {
        const t = document.querySelector('.display-name__account')?.textContent?.trim();
        return t || null;
      },
    },
    {
      name: 'navigation column-link',
      fn: () => {
        const link = document.querySelector<HTMLAnchorElement>(
          'a.column-link[href*="/@"], a[href*="/@"][role="link"]',
        );
        const m = link?.getAttribute('href')?.match(/@([\w.]+)/);
        return m?.[1] ?? null;
      },
    },
    {
      name: 'meta tag with site_username',
      fn: () => {
        const m = document
          .querySelector<HTMLMetaElement>('meta[property="profile:username"]')
          ?.content;
        return m || null;
      },
    },
  ];

  for (const s of strategies) {
    try {
      const r = s.fn();
      if (r) {
        const handle = r.startsWith('@') ? r : '@' + r;
        log.info(`mastodon detection succeeded via "${s.name}"`);
        return handle;
      }
    } catch (e) {
      log.warn(`mastodon strategy "${s.name}" threw:`, e);
    }
  }

  console.warn(
    '[Tutti] mastodon: 全戦略失敗。利用可能な手がかり:',
    {
      hasInitialState: !!document.querySelector('script#initial-state'),
      composeForm: !!document.querySelector('.compose-form'),
      displayNameAccount: !!document.querySelector('.display-name__account'),
    },
  );
  return null;
}

export default defineContentScript({
  matches: ['https://mastodon.social/*'],
  main: () => bootstrapContentScript({
    platform: 'mastodon',
    displayName: mastodonAdapter.name,
    selectors: MASTODON_SELECTORS,
    detectUser: detectMastodonUser,
    runPost,
  }),
});

interface MastodonComposerContext {
  sel: typeof MASTODON_SELECTORS;
}

function createMastodonComposerDriver(): ComposerDriver<MastodonComposerContext> {
  return {
    platform: 'mastodon',
    prepare: async ({ text, dryRun }) => {
      const sel = await resolveSelectors('mastodon', MASTODON_SELECTORS);
      if (!dryRun) {
        try {
          localStorage.removeItem('tutti:mastodon-latest-post');
          localStorage.setItem('tutti:mastodon-pending-text-hash', hashCaptureText(text));
        } catch { /* ignore storage failures */ }
      }

      await openReplyComposerIfOnPostPage('mastodon', sel.textarea, {
        timeoutMs: 20_000,
      });
      return { sel };
    },
    buildPostFlowOptions: ({ sel }, { text, images, dryRun }) => ({
      // /share?text= の prefill は Mastodon Web の hydration 状態に左右される。
      // Compose URL は入口として使いつつ、本文は DOM に明示注入して preview/submit
      // の成功条件を安定させる。
      prefillsViaUrl: false,
      textareaSelector: sel.textarea,
      postButtonSelector: sel.postButton,
      postButtonTexts: ['Publish', 'Toot', 'Post', '投稿', 'トゥート'],
      fileInputSelector: sel.fileInput,
      // 画像に alt テキストが無いと出る "Add alt text?" ダイアログを自動承認
      confirmDialogButtonTexts: ['Post anyway', '投稿する', 'そのまま投稿'],
      text,
      images,
      dryRun,
      composeInputTimeoutMs: 30000,
      postButtonTimeoutMs: 30000,
      beforeSubmit: images?.length ? waitForMastodonMediaProcessed : undefined,
    }),
    settle: async (_ctx, { text }) => {
      const settlement = await pollComposerSettlement({
        timeoutMs: 5000,
        intervalMs: 250,
        findReceipt: () => readCapturedMastodonPostUrl(text),
        timeoutErrorMessage: t('runtimePostUncertain'),
      });
      if (settlement.status === 'confirmed') {
        log.info(`mastodon: URL captured via status API response: ${settlement.url}`);
        return settlement;
      }
      // URL がここで取れない場合は bg 側 capturePostUrl fallback が続けて試す。
      return { status: 'settled' };
    },
  };
}

async function runPost(
  text: string,
  images?: ImageAttachment[],
  dryRun?: boolean,
): Promise<PostResultMessage> {
  try {
    return await runComposerEngine(createMastodonComposerDriver(), { text, images, dryRun });
  } catch (error) {
    const { textarea } = await resolveSelectors('mastodon', MASTODON_SELECTORS)
      .catch(() => MASTODON_SELECTORS);
    if (!hasPostSubmissionStarted() && !document.querySelector(textarea)) logMissingComposer();
    throw error;
  }
}

function readCapturedMastodonPostUrl(text: string): string | undefined {
  try {
    return readFreshCapturedPost(
      localStorage.getItem('tutti:mastodon-latest-post'),
      text,
      120_000,
    )?.url;
  } catch {
    return undefined;
  }
}
