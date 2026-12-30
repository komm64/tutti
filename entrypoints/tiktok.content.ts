import { log } from '../src/utils/logger';
import type {
  ImageAttachment,
  PostResultMessage,
} from '../src/messages';
import { TIKTOK_SELECTORS, buildTikTokCaption, tiktokAdapter } from '../src/adapters/tiktok';
import {
  pollComposerSettlement,
  runComposerEngine,
  type ComposerDriver,
  type ComposerRunInput,
} from '../src/utils/composer-engine';
import { executeMultiStepFlow, type Step } from '../src/utils/step-runner';
import { injectImages, injectTextIntoElement } from '../src/utils/image';
import { waitForCondition, waitForElement } from '../src/utils/dom';
import { hashCaptureText } from '../src/utils/post-capture-record';
import { findTikTokPostUrl, isTikTokContentListUrl } from '../src/utils/tiktok-post-receipt';
import { resolveSelectors } from '../src/utils/selector-overrides';
import { bootstrapContentScript } from '../src/utils/content-script-bootstrap';
import { t } from '../src/utils/i18n';

const TIKTOK_FILE_INPUT_TIMEOUT_MS = 90_000;

/**
 * TikTok のログイン中ユーザー検出。
 *
 * **For You feed / Following feed の page でも `a[href*="/@"]` が大量にあって**
 * 「first match wins」で他クリエイターの handle を拾ってしまう (「全然違う人の
 * 名前が出る」 bug の典型)。 logged-in user 固有の data-e2e 経由のみ採用、
 * 全 anchor 走査の fallback は廃止。 検出できなければ null を返す方が誤検出より
 * マシ。
 */
function detectTikTokUser(): string | null {
  // 戦略 1: TikTok Studio の logged-in user 表示 (`data-e2e="profile-username"`
  // 等は own profile / studio user-info 系のみで使われる)
  const own = document.querySelector<HTMLElement>(
    '[data-e2e="profile-username"], [data-e2e="user-info"] [data-e2e*="username" i]',
  );
  const ownTxt = own?.textContent?.trim();
  if (ownTxt && ownTxt.length > 0 && ownTxt.length <= 30) {
    return ownTxt.startsWith('@') ? ownTxt : '@' + ownTxt;
  }
  // 戦略 2: header の avatar trigger 内に own profile への link がある場合のみ
  const RESERVED = new Set(['login', 'logout', 'settings', 'help', 'studio', 'tiktokstudio']);
  const headerProfile = document.querySelector<HTMLAnchorElement>(
    'header a[href*="/@"], [data-e2e*="profile-icon" i] a[href*="/@"]',
  );
  const m = headerProfile?.getAttribute('href')?.match(/\/@([\w.-]{2,30})/);
  if (m && m[1] && !RESERVED.has(m[1].toLowerCase())) return '@' + m[1];
  return null;
}

export default defineContentScript({
  matches: ['https://www.tiktok.com/*', 'https://tiktok.com/*'],
  main: () => bootstrapContentScript({
    platform: 'tiktok',
    displayName: tiktokAdapter.name,
    selectors: TIKTOK_SELECTORS,
    detectUser: detectTikTokUser,
    runPost,
  }),
});

interface TikTokComposerContext {
  sel: typeof TIKTOK_SELECTORS;
  caption: string;
  video: ImageAttachment;
}

function createTikTokComposerDriver(): ComposerDriver<TikTokComposerContext> {
  return {
    platform: 'tiktok',
    prepare: async ({ text, images, dryRun }) => {
      log.info(`TikTok runPost: dryRun=${dryRun} media=${images?.length ?? 0}`);
      const video = images?.find((m) => m.type.startsWith('video/'));
      if (!video) {
        throw new Error(t('runtimeTikTokVideoRequired'));
      }
      const sel = await resolveSelectors('tiktok', TIKTOK_SELECTORS);
      if (!dryRun) {
        const postingUser = detectTikTokUser()?.match(/^@([\w.-]+)$/)?.[1];
        try {
          localStorage.removeItem('tutti:tiktok-latest-post');
          // background も元の本文で照合するので、整形後の caption ではなく text を使う
          localStorage.setItem('tutti:tiktok-pending-text-hash', hashCaptureText(text));
          if (postingUser) localStorage.setItem('tutti:tiktok-pending-user', postingUser);
          else localStorage.removeItem('tutti:tiktok-pending-user');
        } catch { /* ignore storage failures */ }
      }
      return { sel, caption: buildTikTokCaption(text), video };
    },
    customCompose: composeTikTokPost,
    settle: async (_ctx, { text }) => {
      // 個別の post URL への遷移か、投稿 API から捕捉した URL を待つ。
      // Studio の /tiktokstudio/content は投稿一覧であり、履歴の deep link として
      // 保存してはいけない。一覧へ遷移した場合は 60s 待ち切らず、background が
      // thumbnail link から /@user/video/<id> を補完する。
      const settlement = await pollComposerSettlement({
        timeoutMs: 60000,
        intervalMs: 250,
        findReceipt: () => findTikTokPostUrl(location.href, readTikTokCaptureRecord(), text),
        isSettled: () => isTikTokContentListUrl(location.href),
        timeoutErrorMessage: t('runtimePostUncertain'),
      });
      // v0.5.7: redirect 検知失敗時に throw しない (実投稿は landing しているケースあり)
      return settlement.status === 'confirmed' ? settlement : { status: 'settled' };
    },
  };
}

async function runPost(
  text: string,
  images?: ImageAttachment[],
  dryRun?: boolean,
): Promise<PostResultMessage> {
  return await runComposerEngine(createTikTokComposerDriver(), { text, images, dryRun });
}

function readTikTokCaptureRecord(): string | null {
  try {
    return localStorage.getItem('tutti:tiktok-latest-post');
  } catch {
    return null;
  }
}

async function composeTikTokPost(
  { sel, caption, video }: TikTokComposerContext,
  { dryRun }: ComposerRunInput,
): Promise<void> {
  const steps: Step[] = [
    {
      // 動画 file input に inject。upload が始まり caption form が mount される
      name: 'inject-video',
      action: async () => {
        // TikTok Studio can leave the authenticated upload route blank while
        // its heavy SPA hydrates, especially on a second immediate open. Wait
        // for the same page to finish mounting; do not reload or re-open it,
        // because that could start a duplicate media workflow.
        const input = await waitForCondition<HTMLInputElement>(
          () => document.querySelector<HTMLInputElement>(sel.fileInput),
          {
            timeoutMs: TIKTOK_FILE_INPUT_TIMEOUT_MS,
            intervalMs: 250,
            root: document.body,
            observerInit: {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['accept', 'type', 'class', 'style'],
            },
            pauseTimeoutWhile: () => document.hidden,
          },
        );
        if (!input) {
          const buttons = dumpVisibleButtons();
          const buttonHint = buttons ? ` [visible buttons: ${buttons}]` : '';
          throw new Error(`file input not found on ${location.pathname}${buttonHint}`);
        }
        await injectImages([video], sel.fileInput);
      },
      // upload + caption form 描画。30s 程度かかることもあるので長め
      settleMs: 200,
      waitAfterAction: async () => {},
    },
    {
      // caption 入力。動画 upload 完了を待ってから fill (waitForElement で出現確認)
      name: 'fill-caption',
      action: async () => {
        const el = await waitForElement<HTMLElement>(sel.captionEditor, 30000);
        if (!el) {
          throw new Error(t('runtimeTikTokCaptionMissing'));
        }
        await setTikTokCaption(
          caption,
          sel.captionEditor,
        );
      },
      settleMs: 500,
      waitAfterAction: async () => {},
    },
  ];

  await executeMultiStepFlow({
    steps,
    finalize: {
      // Post button は言語非依存の data-e2e を優先し、無い variant だけ text マッチ
      // (tutti-issues#111: アラビア語 UI で text マッチが外れた)
      finder: () => {
        const byAttr = Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-e2e="post_video_button"]'));
        const all = byAttr.length > 0 ? byAttr : Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
          .filter((b) => /^Post$|^投稿$|^公開$/i.test((b.textContent ?? '').trim()));
        const enabled = all.find((b) => !b.disabled);
        const target = enabled ?? all[0] ?? null;
        if (target) {
          try { target.scrollIntoView({ block: 'center' }); } catch { /* ignore */ }
        }
        return target;
      },
      texts: ['Post', '投稿', '公開'],
      timeoutMs: 30000, // 動画処理 + 各種 toggle 反映
      afterClickDelayMs: 250,
    },
    dryRun,
  });
}

async function setTikTokCaption(
  caption: string,
  selector: string,
): Promise<void> {
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await injectTextIntoElement(caption, selector);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }

    await waitForCondition<boolean>(
      () => captionMatches(readTikTokCaption(selector), caption) || null,
      { timeoutMs: 500, intervalMs: 25 },
    );
    const visible = readTikTokCaption(selector);
    if (captionMatches(visible, caption)) return;

    lastError = caption
      ? `caption mismatch after inject attempt ${attempt}: "${visible.slice(0, 80)}"`
      : `caption was not cleared after inject attempt ${attempt}: "${visible.slice(0, 80)}"`;
    log.warn(`TikTok: ${lastError}`);
    await injectTextIntoElement('', selector).catch(() => {});
    await waitForCondition<boolean>(
      () => captionMatches(readTikTokCaption(selector), '') || null,
      { timeoutMs: 300, intervalMs: 25 },
    );
  }
  throw new Error(lastError ?? 'TikTok caption injection failed');
}

function readTikTokCaption(selector: string): string {
  const el = document.querySelector<HTMLElement>(selector);
  return (el?.innerText ?? el?.textContent ?? '').trim();
}

function captionMatches(visible: string, expected: string): boolean {
  const actual = visible.replace(/\s+/g, ' ').trim();
  const normalizedExpected = expected.replace(/\s+/g, ' ').trim();
  if (!normalizedExpected) return actual.length === 0;
  const snippet = normalizedExpected.slice(0, Math.min(20, normalizedExpected.length));
  return actual.includes(snippet);
}

function dumpVisibleButtons(): string {
  return Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], a[href]'))
    .map((el) => (
      el.getAttribute('aria-label') ??
      el.textContent ??
      ''
    ).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 12)
    .join(' | ');
}
