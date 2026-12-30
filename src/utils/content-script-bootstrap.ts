/**
 * 11 SNS content script に共通する boilerplate を集約 (v0.4.79〜)。
 *
 * 各 content script は元々:
 *   - chrome.runtime.onMessage で POST_TO_PLATFORM / DIAGNOSE_PLATFORM を捌く
 *   - detectAndReportUser + initLogLevelFromSettings を呼ぶ
 *   - log.info で起動ログを出す
 *
 * という同じ shape を 11 個書いてた。 これを `bootstrapContentScript()` 1 つで
 * 共有して、 SNS 固有部分 (`runPost` / `detectUser` / `SELECTORS`) だけ渡せば
 * 同じ動作になるようにする。
 *
 * 使い方:
 * ```ts
 * import { bootstrapContentScript } from '../src/utils/content-script-bootstrap';
 * export default defineContentScript({
 *   matches: ['https://misskey.io/*'],
 *   main: () => bootstrapContentScript({
 *     platform: 'misskey',
 *     selectors: MISSKEY_SELECTORS,
 *     detectUser: detectMisskeyUser,
 *     runPost,
 *   }),
 * });
 * ```
 *
 * VERIFY_POST_DOM は全 SNS 共通 logic なので verify-helper.content.ts に
 * 集約済 (v0.4.77〜)。 ここでは扱わない。
 */

import type {
  ImageAttachment,
  Message,
  PlatformId,
  PostResultMessage,
} from '../messages';
import { PREVIOUS_POST_RUNNING_STEP } from '../messages/posting';
import { initLogLevelFromSettings, log } from './logger';
import { buildDiagnosis } from './diagnose';
import { detectAndReportUser } from './user-detect';
import { detectPageAccountStop, withPageAccountStop } from './account-stop-result';
import { t } from './i18n';
import { decodeMessage } from './message-decoder';
import {
  getPostSubmissionTrace,
  hasPostSubmissionStarted,
  markPostStepCompleted,
  markPostStepFailed,
  markPostStepStarted,
  resetPostSubmissionState,
} from './post-submission-state';
import { showPostingStatusBanner } from './posting-status-banner';

export interface BootstrapOptions<S extends Record<string, string>> {
  /** 'x' / 'bluesky' / etc */
  platform: PlatformId;
  /** User-facing SNS name for the in-page posting status banner. */
  displayName: string;
  /** 当 SNS の selector map (DIAGNOSE_PLATFORM で返す) */
  selectors: S;
  /** logged-in user 名検出 ('null' で未ログイン扱い)。 detectAndReportUser に渡す */
  detectUser: () => string | null | Promise<string | null>;
  /**
   * 投稿実行関数 (各 SNS で書く)。 sendResponse は bootstrap 側で叩く。
   * textChunks: multi-chunk inline thread mode (v0.4.94〜)。 指定時は X / Bluesky 等が
   * 1 つの compose modal に 全 chunks を 「+」 button で並べて 1 click で thread 投稿する。
   */
  runPost: (
    text: string,
    images: ImageAttachment[] | undefined,
    dryRun: boolean | undefined,
    textChunks: string[] | undefined,
    expectedUser: string | undefined,
  ) => Promise<PostResultMessage>;
  /**
   * 当 SNS 固有の追加 message handler (例: bluesky の GET_BLUESKY_SESSION)。
   * `true` を返すと bootstrap 標準の dispatch を skip して async sendResponse 待ち
   * 扱いになる。 `false` / `undefined` を返すと bootstrap が標準処理に進む。
   */
  extraHandler?: (
    msg: Message,
    sendResponse: (response?: unknown) => void,
  ) => boolean | undefined;
}

/**
 * The background injects the page script when no receiver answers. The page may
 * just have been loading, so the manifest's own copy can start as well. Both
 * would receive the same request and post it twice.
 * After an extension update Chrome starts a fresh script world without this
 * marker. Should a dead copy's marker ever remain, it has no runtime id.
 */
function claimPage(): boolean {
  const page = globalThis as { __tuttiPageScriptRuntime?: { id?: string } };
  if (page.__tuttiPageScriptRuntime?.id) return false;
  page.__tuttiPageScriptRuntime = browser.runtime;
  return true;
}

/** Without an answer the background may already have given up, so do not post. */
async function requestSubmitPermit(): Promise<boolean> {
  const reply = await browser.runtime.sendMessage({ type: 'POST_SUBMIT_PERMIT' })
    .catch(() => undefined) as { ok?: boolean } | undefined;
  return reply?.ok === true;
}

export function bootstrapContentScript<S extends Record<string, string>>(
  opts: BootstrapOptions<S>,
): void {
  const { platform, displayName, selectors, detectUser, runPost, extraHandler } = opts;
  if (!claimPage()) return;
  let realPostRunning = false;

  browser.runtime.onMessage.addListener((rawMsg, _sender, sendResponse) => {
    const msg = decodeMessage(rawMsg);
    if (!msg) return;

    // 当 SNS 固有の追加 handler (bluesky の GET_BLUESKY_SESSION 等)
    if (extraHandler) {
      const handled = extraHandler(msg, sendResponse);
      if (handled) return true;
    }

    // DIAGNOSE_PLATFORM: 当 SNS 宛のものを buildDiagnosis で返す
    if (msg.type === 'DIAGNOSE_PLATFORM' && msg.platform === platform) {
      sendResponse(buildDiagnosis(platform, selectors, detectUser));
      return true;
    }

    // REFRESH_USER (v0.4.83): popup が開かれたときに各 SNS tab の active user を
    // 即時 再検出して CURRENT_USER を送信。 multi-account 切替後の stale display
    // を防ぐ。 broadcast 形式なので platform フィルタ無し (どの SNS tab も応答する)。
    if (msg.type === 'REFRESH_USER') {
      void (async () => {
        try {
          const username = await Promise.resolve(detectUser());
          // v0.4.98: username が null でも CURRENT_USER を送る (= bg 側で
          // stale 値 を clear する)。 初回ロード時の detectAndReportUser とは
          // 違って、 REFRESH_USER は user が popup を開いたタイミングで「最新の状態」
          // を要求してるので、 検出失敗 = 「もう logged in じゃない / 古い値消す」 と
          // 解釈する方が正しい。
          void browser.runtime.sendMessage({ type: 'CURRENT_USER', platform, username });
        } catch { /* ignore */ }
      })();
      return; // sendResponse 不要 (CURRENT_USER で経由)
    }

    // POST_TO_PLATFORM: 当 SNS 宛のものを runPost で処理
    if (msg.type !== 'POST_TO_PLATFORM' || msg.platform !== platform) return;

    // A preview can reuse the tab of a real post that timed out. Starting it
    // would replace that post's deadline and let the old run click.
    if (realPostRunning) {
      sendResponse({
        type: 'POST_RESULT',
        platform,
        success: false,
        flow: {
          mode: msg.dryRun ? 'preview' : 'post',
          submitReached: false,
          failedStep: PREVIOUS_POST_RUNNING_STEP,
        },
        error: t('runtimeSnsPageNoResponse'),
      } satisfies PostResultMessage);
      return;
    }
    const isRealPost = msg.dryRun !== true;
    if (isRealPost) realPostRunning = true;

    void (async () => {
      resetPostSubmissionState(msg.deadlineAt, isRealPost ? requestSubmitPermit : undefined);
      const hideStatusBanner = showPostingStatusBanner(displayName, msg.dryRun === true);
      try {
        const stop = detectPageAccountStop();
        if (stop) {
          markPostStepFailed('verify-login');
          log.warn(`${platform}: page is not ready for posting: ${stop.error}`);
          sendResponse({
            type: 'POST_RESULT',
            platform,
            success: false,
            ...stop,
            flow: getPostSubmissionTrace({ mode: msg.dryRun ? 'preview' : 'post' }),
          } satisfies PostResultMessage);
          return;
        }
        // v0.4.83: multi-account 誤爆 guard。 popup が想定していた user
        // (msg.expectedUser) と post 直前の active user を比較し、 別 account に
        // 切替わってたら abort。 detection が null (= 未検出 / 検出失敗) の場合は
        // false-positive 防止のため check skip し post を続行。
        if (msg.expectedUser) {
          markPostStepStarted('verify-login');
          const current = await Promise.resolve(detectUser());
          if (current && current !== msg.expectedUser) {
            markPostStepFailed('verify-login');
            log.warn(`${platform}: account mismatch ${msg.expectedUser} → ${current}、 post abort`);
            sendResponse({
              type: 'POST_RESULT',
              platform,
              success: false,
              userAction: 'check-account',
              flow: getPostSubmissionTrace({
                mode: msg.dryRun ? 'preview' : 'post',
                failedStep: 'verify-login',
              }),
              error: t('runtimeAccountMismatch', platform, msg.expectedUser, current),
            } satisfies PostResultMessage);
            return;
          }
          markPostStepCompleted('verify-login');
        }
        log.info(
          `${platform}: POST_TO_PLATFORM received ` +
          `dryRun=${msg.dryRun === true} media=${msg.images?.length ?? 0} chunks=${msg.textChunks?.length ?? 1}`,
        );
        const result = await runPost(
          msg.text,
          msg.images,
          msg.dryRun,
          msg.textChunks,
          msg.expectedUser,
        );
        sendResponse(withPageAccountStop({
          ...result,
          flow: {
            ...getPostSubmissionTrace({
              mode: msg.dryRun ? 'preview' : 'post',
            }),
            ...result.flow,
            submitReached: result.flow?.submitReached ?? getPostSubmissionTrace().submitReached,
          },
        }));
      } catch (err) {
        markPostStepFailed();
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`${platform}: POST_TO_PLATFORM failed: ${message}`);
        sendResponse(withPageAccountStop({
          type: 'POST_RESULT',
          platform,
          success: false,
          uncertain: hasPostSubmissionStarted() || undefined,
          userAction: hasPostSubmissionStarted() ? 'check-post-before-retry' : undefined,
          flow: getPostSubmissionTrace({
            mode: msg.dryRun ? 'preview' : 'post',
          }),
          error: message,
        }));
      } finally {
        if (isRealPost) realPostRunning = false;
        hideStatusBanner();
      }
    })();
    return true;
  });

  void detectAndReportUser(platform, detectUser);
  void initLogLevelFromSettings();
  log.info(`${platform} content script ready`);
}
