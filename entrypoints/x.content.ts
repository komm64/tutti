import { log } from '../src/utils/logger';
import type {
  ImageAttachment,
  PostResultMessage,
} from '../src/messages';
import {
  X_SELECTORS,
  X_VIDEO_MEDIA_READY_TIMEOUT_MS,
  xAdapter,
} from '../src/adapters/x';
import { resolvePostButtonTimeoutMs } from '../src/utils/post-flow';
import { resolveSelectors } from '../src/utils/selector-overrides';
import { bootstrapContentScript } from '../src/utils/content-script-bootstrap';
import {
  sleep,
  waitForCondition,
  waitForStableCondition,
  waitForStableEditableText,
} from '../src/utils/dom';
import {
  clickElementInMainWorld,
  getLatestXPostUrlInMainWorld,
  injectImages,
  injectTextIntoElement,
} from '../src/utils/image';
import {
  getXComposeRoot,
  getLiveXMediaComposeRoot,
  getXMediaComposeRoot,
  getXThreadAddPostTarget,
  getXThreadTextarea,
  getXThreadTextareas as getExactXThreadTextareas,
  hasExactXDraftText,
  hasXDraftAttachment,
  hasXMediaAttachment,
  readXEditableText,
} from '../src/adapters/x-compose-dom';
import { t } from '../src/utils/i18n';
import { acquireSubmitPermit, markPostSubmissionStarted } from '../src/utils/post-submission-state';
import { waitForWebActionPacing } from '../src/utils/web-action-pacing';
import { resolveXOwnHandle } from '../src/adapters/x-user';
import { createXRejectionMonitor } from '../src/adapters/x-post-rejection';

// Text and image posts share a two-minute budget with the background URL lookup
// that follows a miss here, so the wait must leave room for it (tutti-issues#147).
const X_POST_URL_TIMEOUT_MS = 30000;
const X_VIDEO_POST_URL_TIMEOUT_MS = 60000;
const X_THREAD_TEXTAREA_TIMEOUT_MS = 15000;
const X_THREAD_COMPOSE_READY_TIMEOUT_MS = 30000;
const X_THREAD_POST_BUTTON_TIMEOUT_MS = 10000;
const X_SINGLE_COMPOSE_READY_TIMEOUT_MS = 30000;
const X_SINGLE_POST_BUTTON_TIMEOUT_MS = 30000;
const X_SINGLE_MEDIA_SETTLE_MS = 2500;
const X_COMPOSE_DIALOG_GRACE_MS = 3000;
const X_VIDEO_ATTACHMENT_LOST_GRACE_MS = 5000;
const X_COMPOSE_TEXTAREA_SELECTOR = [
  '[data-testid="tweetTextarea_0"][role="textbox"]',
  '[data-testid="tweetTextarea_0"][contenteditable="true"]',
].join(', ');
const X_COMPOSE_FILE_INPUT_SELECTOR = 'input[data-testid="fileInput"]';
const X_COMPOSE_POST_BUTTON_SELECTOR = [
  '[data-testid="tweetButton"]',
  '[data-testid="tweetButtonInline"]',
].join(', ');
const X_THREAD_DIALOG_TEXTAREA_SELECTOR = [
  '[role="dialog"] [data-testid="tweetTextarea_0"][role="textbox"]',
  '[role="dialog"] [data-testid="tweetTextarea_0"][contenteditable="true"]',
].join(', ');

const X_RESERVED_PATHS = new Set([
  'home', 'explore', 'notifications', 'messages', 'i', 'compose',
  'settings', 'search', 'bookmarks', 'lists', 'communities',
]);

function detectXUser(): string | null {
  // 戦略 0: compact side nav では profile link が省略されるが、account menu の
  // avatar test id に handle が残る。
  const accountAvatar = document.querySelector<HTMLElement>(
    '[data-testid="SideNav_AccountSwitcher_Button"] [data-testid^="UserAvatar-Container-"]',
  );
  const avatarHandle = accountAvatar?.getAttribute('data-testid')?.match(/^UserAvatar-Container-(.+)$/)?.[1];
  if (avatarHandle) return '@' + avatarHandle;

  // 戦略 1: data-testid 経由(モバイル / 一部レイアウト)
  for (const sel of [
    'a[data-testid="AppTabBar_Profile_Link"]',
    'a[data-testid="DashButton_ProfileIcon_Link"]',
  ]) {
    const link = document.querySelector<HTMLAnchorElement>(sel);
    const m = link?.getAttribute('href')?.match(/^\/([^/?#]+)$/);
    if (m && m[1] && !X_RESERVED_PATHS.has(m[1])) return '@' + m[1];
  }

  // 戦略 2: side nav の Profile リンク(aria-label = "Profile")
  const ariaLink = document.querySelector<HTMLAnchorElement>(
    'a[aria-label="Profile"][href^="/"]',
  );
  const m2 = ariaLink?.getAttribute('href')?.match(/^\/([^/?#]+)$/);
  if (m2 && m2[1] && !X_RESERVED_PATHS.has(m2[1])) return '@' + m2[1];

  // 戦略 3: side nav nav 配下の profile っぽい anchor。
  // primary nav (`[role="navigation"]`) 内の self-link を探す
  const navLinks = document.querySelectorAll<HTMLAnchorElement>(
    'header nav a[role="link"][href^="/"], nav[role="navigation"] a[href^="/"]',
  );
  for (const a of navLinks) {
    const m = a.getAttribute('href')?.match(/^\/([^/?#]+)$/);
    if (m && m[1] && !X_RESERVED_PATHS.has(m[1])) return '@' + m[1];
  }
  return null;
}

export default defineContentScript({
  matches: ['https://x.com/*', 'https://twitter.com/*'],
  main: () => bootstrapContentScript({
    platform: 'x',
    displayName: xAdapter.name,
    selectors: X_SELECTORS,
    detectUser: detectXUser,
    runPost,
  }),
});

async function runPost(
  text: string,
  images?: ImageAttachment[],
  dryRun?: boolean,
  textChunks?: string[],
  expectedUser?: string,
): Promise<PostResultMessage> {
  const sel = await resolveSelectors('x', X_SELECTORS);

  // post 前に own user の既存 status link を記録 (post 後の new status を識別する用)
  const handle = detectXUser();
  let cleanHandle = resolveXOwnHandle(handle, expectedUser);
  const beforeIds = new Set<string>();
  if (cleanHandle) {
    for (const link of document.querySelectorAll<HTMLAnchorElement>(`a[href*="/${cleanHandle}/status/"]`)) {
      const m = link.getAttribute('href')?.match(new RegExp(`/${cleanHandle}/status/(\\d+)`));
      if (m && m[1]) beforeIds.add(m[1]);
    }
  }

  const findRejection = createXRejectionMonitor(isXDraftOpen);

  // v0.4.94: textChunks > 1 のとき X の inline thread compose UI ("+" Add post
  // button) を使って 1 つの compose に全 chunks を並べる。
  // preview mode は post button を click せずに highlight、 user が確認後に押す。
  let submittedAt: number | undefined;
  if (textChunks && textChunks.length > 1) {
    submittedAt = await executeXInlineThread(
      sel,
      textChunks,
      images,
      dryRun,
    );
  } else {
    submittedAt = await executeXSinglePost(
      text,
      images,
      dryRun,
    );
  }

  // dryRun でなければ post URL を capture (= 本当の完了)。 reply chain の連結
  // 元として background が tweet_id を抽出するために必要。
  let url: string | undefined;
  if (!dryRun) {
    const detectedAfterSubmit = detectXUser();
    cleanHandle ??= resolveXOwnHandle(detectedAfterSubmit, expectedUser);
    if (!cleanHandle) {
      throw new Error(t('runtimeXOwnHandleMissing'));
    }
    const hasVideo = images?.some((image) => image.type.startsWith('video/')) === true;
    const outcome = await captureNewXPostUrl(
      cleanHandle,
      beforeIds,
      hasVideo ? X_VIDEO_POST_URL_TIMEOUT_MS : X_POST_URL_TIMEOUT_MS,
      submittedAt,
      findRejection,
    );
    if (outcome?.rejection) {
      // Not marked `uncertain`: that would start a profile lookup by text, and X
      // refuses a duplicate because the same text is already there.
      return {
        type: 'POST_RESULT',
        platform: 'x',
        success: false,
        userAction: 'check-post-before-retry',
        flow: {
          mode: 'post',
          submitReached: true,
          submissionStartedAt: submittedAt,
          lastCompletedStep: 'click-submit',
          failedStep: 'confirm-post',
        },
        error: `X: ${outcome.rejection}`,
      };
    }
    if (!outcome?.url) {
      throw new Error(t('runtimeXPostUrlTimeout'));
    }
    url = outcome.url;
  }

  return {
    type: 'POST_RESULT',
    platform: 'x',
    success: true,
    url,
  };
}

async function executeXSinglePost(
  text: string,
  images: ImageAttachment[] | undefined,
  dryRun: boolean | undefined,
): Promise<number | undefined> {
  const initialTextarea = await waitForXInitialTextarea(
    X_SINGLE_COMPOSE_READY_TIMEOUT_MS,
  );
  if (!initialTextarea) {
    throw new Error(t(
      'runtimeXTextareaTimeout',
      1,
      1,
      1,
      getXThreadTextareas(document).length,
      describeXComposeState(document),
    ));
  }
  let composeRoot = getXComposeRoot(initialTextarea);
  const hasMedia = (images?.length ?? 0) > 0;
  const hasVideo = (images ?? []).some((image) => image.type.startsWith('video/'));

  let rootMarker = markXComposeRoot(composeRoot, 'single');
  try {
    let textareaSelector = scopedXComposeSelector(rootMarker, X_COMPOSE_TEXTAREA_SELECTOR);
    const textarea0 = await waitForXScopedElement(composeRoot, X_COMPOSE_TEXTAREA_SELECTOR, X_SINGLE_COMPOSE_READY_TIMEOUT_MS);
    if (!textarea0) {
      throw new Error(t(
        'runtimeXTextareaTimeout',
        1,
        1,
        1,
        getXThreadTextareas(composeRoot).length,
        describeXComposeState(composeRoot),
      ));
    }

    // X は media attach 時に Lexical editor を remount することがあるので、
    // media → settle → text の順で dialog 内に限定して注入する。
    if (images && images.length > 0) {
      await injectImages(images, scopedXComposeSelector(rootMarker, X_COMPOSE_FILE_INPUT_SELECTOR), {
        requireMediaAccepted: true,
        requireMediaPreview: true,
        requireUploadComplete: true,
        requestPostingWindowMediaFocus: dryRun !== true,
      });
      if (hasVideo) {
        // Switching browser windows can make X replace the entire compose
        // subtree. Observe readiness from document, then bind the remaining
        // work to the current root instead of the detached pre-upload node.
        const mediaReady = await waitForXMediaReady(X_VIDEO_MEDIA_READY_TIMEOUT_MS);
        if (mediaReady === 'lost') {
          throw new Error(t('runtimeXVideoAttachmentLost'));
        }
        if (mediaReady === 'timeout') {
          throw new Error(t('runtimePostButtonDisabled'));
        }
      }
      ({ root: composeRoot, marker: rootMarker } = await reacquireXComposeRoot(
        composeRoot,
        rootMarker,
        'single',
        X_SINGLE_COMPOSE_READY_TIMEOUT_MS,
        hasMedia,
      ));
      textareaSelector = scopedXComposeSelector(rootMarker, X_COMPOSE_TEXTAREA_SELECTOR);
      await settleXEditorAfterMedia(
        composeRoot,
        0,
        X_SINGLE_MEDIA_SETTLE_MS,
      );
    }

    const sawAttachment = hasMedia && hasXDraftAttachment(composeRoot, isVisible);
    const currentTextarea = getXThreadTextarea(composeRoot, 0, isVisible);
    if (
      text &&
      normalizeXEditableText(readXEditableText(currentTextarea)) !==
        normalizeXEditableText(text)
    ) {
      await injectTextWithRetry(
        text,
        textareaSelector,
        text,
        images && images.length > 0 ? 4 : 3,
      );
    }

    const postButtonTimeoutMs = resolvePostButtonTimeoutMs(
      X_SINGLE_POST_BUTTON_TIMEOUT_MS,
      hasVideo,
    );
    const postBtn = hasVideo
      ? await waitForXStableVideoPostButton(
          composeRoot,
          postButtonTimeoutMs,
          (liveRoot) => findXSinglePostButton(liveRoot),
        )
      : await waitForXSinglePostButton(composeRoot, postButtonTimeoutMs);
    if (!postBtn) {
      if (hasVideo && !hasXMediaAttachment(document, isVisible)) {
        throw new Error(t('runtimeXVideoAttachmentLost'));
      }
      throw new Error(t('runtimePostButtonDisabled'));
    }

    if (dryRun) {
      const orig = postBtn.style.outline;
      postBtn.style.outline = '3px dashed #f59e0b';
      setTimeout(() => { postBtn.style.outline = orig; }, 5000);
      return;
    }

    const pacedSubmit = await resolveXSubmitAfterPacing({
      root: composeRoot,
      marker: rootMarker,
      label: 'single',
      reacquireTimeoutMs: X_SINGLE_COMPOSE_READY_TIMEOUT_MS,
      buttonTimeoutMs: postButtonTimeoutMs,
      hasMedia,
      hasVideo,
      findButton: findXSinglePostButton,
      waitForButton: waitForXSinglePostButton,
    });
    composeRoot = pacedSubmit.root;
    rootMarker = pacedSubmit.marker;
    const livePostBtn = pacedSubmit.button;
    if (!livePostBtn) {
      throw new Error(t('runtimePostButtonDisabled'));
    }
    await acquireSubmitPermit();
    // A late character or a cleared editor can change the draft after the
    // insertion check, so look once more right before the click. X may be
    // replacing the editor or preview at this moment, so allow it 2 seconds.
    const checkedRoot = composeRoot;
    const textIsExact = () => !text || hasExactXDraftText(checkedRoot, text, isVisible);
    const draftIsIntact = await waitForCondition(
      () => textIsExact() && (!sawAttachment || hasXDraftAttachment(checkedRoot, isVisible)),
      { timeoutMs: 2_000, intervalMs: 100 },
    );
    if (!draftIsIntact) {
      if (!textIsExact()) throw new Error(t('runtimeTextInjectFailed'));
      throw new Error(t(hasVideo ? 'runtimeXVideoAttachmentLost' : 'runtimeImageAttachFailed'));
    }

    const submittedAt = Date.now();
    markPostSubmissionStarted(submittedAt);
    await clickElementMarkedInMainWorld(
      findXSinglePostButton(composeRoot) ?? livePostBtn,
      'tutti-x-post',
      false,
    );
    return submittedAt;
  } finally {
    unmarkXComposeRoot(composeRoot, rootMarker);
  }
}

/**
 * post 後の new tweet URL を timeline / compose 領域から拾う。
 *
 * 戦略: own handle の `/status/<id>` を含む anchor を全 page で scan し、
 * beforeIds に無い ID = 新規 post → URL 化。 30s 上限。
 *
 * X home inline compose で post 後、 X は SPA で home feed の上部に new tweet を
 * 挿入する。 そこから URL が拾える。 modal compose (reply) の場合は modal が
 * 閉じて元 thread page or home に戻り、 そこに new reply tweet が表示される。
 */
/**
 * v0.4.94: X の inline thread compose UI を組み立てる。
 *
 * UI flow:
 *   1. textarea_0 に chunk 0 を inject (画像も最初に attach)
 *   2. "Add post" ボタン (X の "+" / 「ポストを追加」) を click → textarea_1 出現
 *   3. chunk 1 を textarea_1 へ inject。 繰り返し
 *   4. 全 chunks 完了後、 Post button を click (preview なら highlight 止め)
 *
 * X の thread compose ボタンは aria-label が言語依存 ("Add post" / "ポストを追加" 等)、
 * data-testid="addButton" も存在する case あり。 多段 fallback で拾う。
 */
async function executeXInlineThread(
  sel: typeof X_SELECTORS,
  chunks: string[],
  images: ImageAttachment[] | undefined,
  dryRun: boolean | undefined,
): Promise<number | undefined> {
  // X renders /compose/post either as a modal or as a full-page composer,
  // depending on viewport/experiment state. The route guard excludes the
  // unstable home inline composer while accepting both official surfaces.
  const textarea0 = await waitForXInitialTextarea(
    X_THREAD_COMPOSE_READY_TIMEOUT_MS,
  );
  if (!textarea0) {
    throw new Error(t(
      'runtimeXTextareaTimeout',
      1,
      chunks.length,
      1,
      getXThreadTextareas(document).length,
      describeXComposeState(document),
    ));
  }
  let composeRoot = getXComposeRoot(textarea0);
  const hasMedia = (images?.length ?? 0) > 0;
  const hasVideo = (images ?? []).some((image) => image.type.startsWith('video/'));
  let rootMarker = markXComposeRoot(composeRoot, 'thread');

  try {
    // v0.4.97: 画像 → text の順序が重要。 旧 (text→image) は X の Lexical が
    // image 追加時に compose を re-mount して chunk 0 text を失う事故があった。
    // v0.4.100: image upload 完了後の thumbnail render に時間がかかる real X だと
    // 800ms wait では足りず、 後発の Lexical re-mount で chunk 0 が flush されて
    // 「画像だけ表示」 になっていた (user 報告 2026-05-23)。 wait を 2500ms に
    // 拡張 + injectTextWithRetry で多段 verify+re-inject。
    // Images still go first because X can remount Draft.js while creating a
    // thumbnail. Video threads are the inverse: decorating a later hashtag
    // after the video has finished processing consistently removes the video
    // attachment. Build the complete text thread first and attach its video to
    // textarea_0 below, after every Draft entity has settled.
    if (images && images.length > 0 && !hasVideo) {
      await injectImages(images, scopedXComposeSelector(rootMarker, X_COMPOSE_FILE_INPUT_SELECTOR), {
        requireMediaAccepted: true,
        requireMediaPreview: true,
        // Adding the next post while X is still uploading can strand the
        // video progress at 0% in an unfocused posting window.
        requireUploadComplete: true,
        requestPostingWindowMediaFocus: dryRun !== true,
      });
      ({ root: composeRoot, marker: rootMarker } = await reacquireXComposeRoot(
        composeRoot,
        rootMarker,
        'thread',
        X_THREAD_COMPOSE_READY_TIMEOUT_MS,
        true,
      ));
      await settleXEditorAfterMedia(
        composeRoot,
        0,
        X_SINGLE_MEDIA_SETTLE_MS,
      );
    }

    // chunk 0 を retry 付きで inject
    await injectTextIntoXThreadTextarea(
      composeRoot,
      0,
      chunks[0]!,
      4,
    );

    // 各 chunk を「+」 click → wait → inject の繰り返し。
    for (let i = 1; i < chunks.length; i++) {
      // X may remount the entire compose dialog after the previous Lexical
      // editor settles. Always resolve the live root before looking for the
      // next add button instead of querying a detached dialog subtree.
      ({ root: composeRoot, marker: rootMarker } = await reacquireXComposeRoot(
        composeRoot,
        rootMarker,
        'thread',
        X_THREAD_TEXTAREA_TIMEOUT_MS,
        hasMedia && !hasVideo,
      ));
      const addTarget = await waitForXAddPostTarget(
        chunks[0]!,
        { index: i - 1, text: chunks[i - 1]! },
        X_THREAD_TEXTAREA_TIMEOUT_MS,
      );
      if (!addTarget) {
        throw new Error(
          `${t('runtimeXAddButtonMissing', i + 1, chunks.length, i)}; ` +
          describeXComposeState(composeRoot),
        );
      }
      ({ root: composeRoot, marker: rootMarker } = adoptXComposeRoot(
        composeRoot,
        rootMarker,
        addTarget.textarea,
        'thread',
      ));
      await clickElementMarkedInMainWorld(addTarget.button, 'tutti-x-add-post');

      // Adding an editor can itself remount the dialog. Wait at document scope
      // for the exact textarea id, then adopt the root that owns that live
      // editor before injecting text or looking for later controls.
      const target = await waitForXThreadTextarea(document, i, X_THREAD_TEXTAREA_TIMEOUT_MS);
      if (!target) {
        const got = getXThreadTextareas(document).length;
        throw new Error(t(
          'runtimeXTextareaTimeout',
          i + 1,
          chunks.length,
          i + 1,
          got,
          describeXComposeState(document),
        ));
      }
      ({ root: composeRoot, marker: rootMarker } = adoptXComposeRoot(
        composeRoot,
        rootMarker,
        target,
        'thread',
      ));
      await injectTextIntoXThreadTextarea(
        composeRoot,
        i,
        chunks[i]!,
        4,
      );
    }

    // 全 inject 完了後の最終 verify (上記 retry でも残った orphan を救う)。
    // 各 chunk が textarea[i].textContent と prefix 一致するか確認、 ダメなら 1 回 retry。
    for (let i = 0; i < chunks.length; i++) {
      const target = getXThreadTextarea(composeRoot, i, isVisible);
      if (!target) continue;
      const currentText = (target.textContent ?? '').trim();
      const expected = chunks[i]!.trim();
      // text 内容比較: prefix 一致 + 全長 60% 以上 を OK 判定
      const prefixOk = currentText.length > 0 && expected.startsWith(currentText.slice(0, Math.min(20, currentText.length)));
      const lenOk = currentText.length >= Math.min(20, expected.length * 0.6);
      if (!prefixOk || !lenOk) {
        log.warn(`X: chunk ${i + 1} final verify failed (got "${currentText.slice(0, 30)}"), re-injecting`);
        await injectTextIntoXThreadTextarea(
          composeRoot,
          i,
          chunks[i]!,
          2,
        );
      }
    }

    if (images && images.length > 0 && hasVideo) {
      const activeEditor = await waitForXThreadTextarea(
        document,
        chunks.length - 1,
        X_THREAD_TEXTAREA_TIMEOUT_MS,
      );
      if (!activeEditor) {
        throw new Error(t(
          'runtimeXTextareaTimeout',
          chunks.length,
          chunks.length,
          chunks.length,
          getXThreadTextareas(document).length,
          describeXComposeState(document),
        ));
      }
      ({ root: composeRoot, marker: rootMarker } = adoptXComposeRoot(
        composeRoot,
        rootMarker,
        activeEditor,
        'thread',
      ));
      // X virtualizes earlier thread items after the active editor settles and
      // exposes one file input for that active item. Attach only after the
      // complete thread text is in Draft state; otherwise decorating a later
      // hashtag remounts the composer and drops an already-processed video.
      await clickElementMarkedInMainWorld(activeEditor, 'tutti-x-video-owner', false);
      await sleep(250);
      await injectImages(images, scopedXComposeSelector(rootMarker, X_COMPOSE_FILE_INPUT_SELECTOR), {
        requireMediaAccepted: true,
        requireMediaPreview: true,
        requireUploadComplete: true,
        requestPostingWindowMediaFocus: dryRun !== true,
      });
      const mediaReady = await waitForXMediaReady(X_VIDEO_MEDIA_READY_TIMEOUT_MS);
      if (mediaReady === 'lost') {
        throw new Error(t('runtimeXVideoAttachmentLost'));
      }
      if (mediaReady === 'timeout') {
        throw new Error(t('runtimePostButtonDisabled'));
      }
      ({ root: composeRoot, marker: rootMarker } = await reacquireXComposeRoot(
        composeRoot,
        rootMarker,
        'thread',
        X_THREAD_COMPOSE_READY_TIMEOUT_MS,
        true,
      ));
      await settleXEditorAfterMedia(
        composeRoot,
        0,
        X_SINGLE_MEDIA_SETTLE_MS,
      );
      for (let i = 0; i < chunks.length; i++) {
        const editor = getXThreadTextarea(composeRoot, i, isVisible);
        if (
          editor &&
          normalizeXEditableText(readXEditableText(editor)) !==
            normalizeXEditableText(chunks[i])
        ) {
          throw new Error(`X: chunk ${i + 1} editor lost text while attaching video`);
        }
      }
      const retainedActive = getXThreadTextarea(
        composeRoot,
        chunks.length - 1,
        isVisible,
      );
      if (!retainedActive) {
        throw new Error(`X: active chunk editor disappeared while attaching video`);
      }
    }

    // Post button (preview なら highlight だけ、 autoPost なら click)
    const postButtonTimeoutMs = resolvePostButtonTimeoutMs(
      X_THREAD_POST_BUTTON_TIMEOUT_MS,
      hasVideo,
    );
    const postBtn = hasVideo
      ? await waitForXStableVideoPostButton(
          composeRoot,
          postButtonTimeoutMs,
          (liveRoot) => findXPostAllButton(sel, liveRoot),
        )
      : await waitForXPostAllButton(sel, composeRoot, postButtonTimeoutMs);
    if (!postBtn) {
      if (hasVideo && !hasXMediaAttachment(document, isVisible)) {
        throw new Error(t('runtimeXVideoAttachmentLost'));
      }
      throw new Error(
        `${t('runtimeXPostAllButtonMissing')}; ${describeXComposeState(composeRoot)}`,
      );
    }
    if (dryRun) {
      const orig = postBtn.style.outline;
      postBtn.style.outline = '3px dashed #f59e0b';
      setTimeout(() => { postBtn.style.outline = orig; }, 5000);
      return;
    }
    const pacedSubmit = await resolveXSubmitAfterPacing({
      root: composeRoot,
      marker: rootMarker,
      label: 'thread',
      reacquireTimeoutMs: X_THREAD_TEXTAREA_TIMEOUT_MS,
      buttonTimeoutMs: postButtonTimeoutMs,
      hasMedia,
      hasVideo,
      findButton: (root) => findXPostAllButton(sel, root),
      waitForButton: (root, timeoutMs) => waitForXPostAllButton(sel, root, timeoutMs),
    });
    composeRoot = pacedSubmit.root;
    rootMarker = pacedSubmit.marker;
    const livePostBtn = pacedSubmit.button;
    if (!livePostBtn) {
      throw new Error(
        `${t('runtimeXPostAllButtonMissing')}; ${describeXComposeState(composeRoot)}`,
      );
    }
    await acquireSubmitPermit();
    const submittedAt = Date.now();
    markPostSubmissionStarted(submittedAt);
    await clickElementMarkedInMainWorld(livePostBtn, 'tutti-x-post-all', false);
    return submittedAt;
  } finally {
    unmarkXComposeRoot(composeRoot, rootMarker);
  }
}

/**
 * X の Lexical editor に text を inject して、 反映されたか verify、 ダメなら retry。
 *
 * v0.4.100: real X は image upload 完了後にも Lexical state を re-mount することが
 * あり、 inject 直後の text が flush される (= 「画像だけ表示」 bug)。
 * 多段 retry (最大 3 回、 各 attempt 後に 500-800ms の verify wait) で堅牢化。
 */
async function injectTextWithRetry(
  text: string,
  selector: string,
  expectedSnippet: string,
  maxAttempts = 3,
): Promise<void> {
  const expectedPrefix = expectedSnippet.slice(0, 20).trim();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await injectTextIntoElement(text, selector);
    } catch (e) {
      // The next attempt resumes from a correct prefix or clears wrong text
      // first, as for thread chunks (tutti-issues#153).
      if (attempt >= maxAttempts) throw e;
      log.warn(
        `X: text inject attempt ${attempt}/${maxAttempts} failed ` +
        `(${e instanceof Error ? e.message : String(e)}), retrying`,
      );
      await sleep(250 + attempt * 150);
      continue;
    }
    await waitForStableEditableText(selector, expectedSnippet, {
      timeoutMs: 500 + attempt * 200,
      quietMs: 125,
      intervalMs: 25,
    });
    const el = document.querySelector(selector);
    const got = readXEditableText(el instanceof HTMLElement ? el : undefined).trim();
    // prefix 一致 + 一定長 で OK 判定
    if (got.length > 0 && got.startsWith(expectedPrefix.slice(0, Math.min(10, expectedPrefix.length)))) {
      if (attempt > 1) log.info(`X: text inject attempt ${attempt}/${maxAttempts} 成功 ("${got.slice(0, 20)}")`);
      return;
    }
    if (attempt < maxAttempts) {
      log.warn(`X: text inject attempt ${attempt}/${maxAttempts} 失敗 (got "${got.slice(0, 30)}", expected prefix "${expectedPrefix.slice(0, 20)}"), retry`);
    }
  }
  throw new Error(t('runtimeTextInjectFailed'));
}

async function injectTextIntoXThreadTextarea(
  scope: ParentNode,
  index: number,
  text: string,
  maxAttempts = 4,
): Promise<void> {
  let lastError: unknown;
  const expected = normalizeXEditableText(text);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const target = getXThreadTextarea(scope, index, isVisible);
    if (!target) {
      lastError = new Error(`X: textarea index ${index} missing`);
      await sleep(250 + attempt * 150);
      continue;
    }
    if (normalizeXEditableText(readXEditableText(target)) === expected) return;
    const marker = `tutti-x-chunk-${index}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    target.setAttribute('data-tutti-marker', marker);
    try {
      await injectTextIntoElement(text, `[data-tutti-marker="${marker}"]`);
    } catch (e) {
      lastError = e;
      const reason = e instanceof Error ? e.message : String(e);
      log.warn(`X: chunk ${index + 1} inject failed (${reason}), retrying with the current editor (${attempt}/${maxAttempts})`);
      await sleep(250 + attempt * 150);
      continue;
    } finally {
      target.removeAttribute('data-tutti-marker');
    }

    const bridgeCurrent = getXThreadTextarea(scope, index, isVisible);
    const bridgeText = readXEditableText(bridgeCurrent);
    log.info(
      `X: chunk ${index + 1} bridge returned ` +
      `(targetConnected=${target.isConnected}, currentFound=${!!bridgeCurrent}, ` +
      `got=${JSON.stringify(bridgeText.slice(0, 180))}, length=${bridgeText.length})`,
    );

    const stable = await waitForStableCondition<HTMLElement>(
      () => {
        const current = getXThreadTextarea(scope, index, isVisible);
        return current && normalizeXEditableText(readXEditableText(current)) === expected
          ? current
          : null;
      },
      {
        timeoutMs: 700 + attempt * 250,
        quietMs: 125,
        intervalMs: 25,
        root: scope instanceof Document ? scope.body : scope,
      },
    );
    if (stable) {
      if (attempt > 1) {
        log.info(`X: chunk ${index + 1} inject attempt ${attempt}/${maxAttempts} succeeded`);
      }
      return;
    }
    const current = getXThreadTextarea(scope, index, isVisible);
    // X can replace the Lexical element repeatedly while preserving its
    // editor state. Element-identity stability is useful, but exact text on
    // the latest editor is sufficient and must not trigger an append retry.
    if (current && normalizeXEditableText(readXEditableText(current)) === expected) {
      return;
    }

    const got = normalizeXEditableText(readXEditableText(current));
    lastError = new Error(`X: chunk ${index + 1} editor remounted or lost injected text`);
    log.warn(
      `X: chunk ${index + 1} verification failed ` +
      `(got=${got.length}:${JSON.stringify(got.slice(0, 100))}, expected=${expected.length}), ` +
      `retrying with the current editor (${attempt}/${maxAttempts})`,
    );
  }
  throw lastError instanceof Error ? lastError : new Error(t('runtimeTextInjectFailed'));
}

function normalizeXEditableText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

async function settleXEditorAfterMedia(
  scope: ParentNode,
  index: number,
  timeoutMs: number,
): Promise<void> {
  await waitForStableCondition<HTMLElement>(
    () => getXThreadTextarea(scope, index, isVisible) ?? null,
    {
      timeoutMs,
      quietMs: 350,
      intervalMs: 50,
      root: scope,
    },
  );
}

function isVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  return rect.width > 0 &&
    rect.height > 0 &&
    el.getClientRects().length > 0 &&
    style.display !== 'none' &&
    style.visibility !== 'hidden';
}

function isDisabled(el: HTMLElement): boolean {
  return el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled;
}

function getXThreadTextareas(scope: ParentNode = document): HTMLElement[] {
  return getExactXThreadTextareas(scope, isVisible);
}

function waitForXScopedElement(
  scope: ParentNode,
  selector: string,
  timeoutMs: number,
): Promise<HTMLElement | undefined> {
  return waitForCondition<HTMLElement>(
    () => Array.from(scope.querySelectorAll<HTMLElement>(selector)).find(isVisible),
    {
      timeoutMs,
      intervalMs: 150,
      root: scope instanceof Document ? scope.body : scope,
      observerInit: {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-testid', 'contenteditable', 'role', 'aria-disabled', 'style', 'class'],
      },
    },
  ).then((el) => el ?? undefined);
}

function markXComposeRoot(root: HTMLElement, label: string): string {
  const marker = `tutti-x-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  root.setAttribute('data-tutti-x-compose-root', marker);
  return marker;
}

async function reacquireXComposeRoot(
  previousRoot: HTMLElement,
  previousMarker: string,
  label: string,
  timeoutMs: number,
  preferMediaAttachment = false,
): Promise<{ root: HTMLElement; marker: string }> {
  const currentTextarea = await waitForXInitialTextarea(
    timeoutMs,
    preferMediaAttachment,
  );
  if (!currentTextarea) {
    throw new Error(t(
      'runtimeXTextareaTimeout',
      1,
      1,
      1,
      getXThreadTextareas(document).length,
      describeXComposeState(document),
    ));
  }
  return adoptXComposeRoot(
    previousRoot,
    previousMarker,
    currentTextarea,
    label,
  );
}

function adoptXComposeRoot(
  previousRoot: HTMLElement,
  previousMarker: string,
  currentTextarea: HTMLElement,
  label: string,
): { root: HTMLElement; marker: string } {
  const currentRoot = getXComposeRoot(currentTextarea);
  if (currentRoot === previousRoot) {
    return { root: previousRoot, marker: previousMarker };
  }
  unmarkXComposeRoot(previousRoot, previousMarker);
  return {
    root: currentRoot,
    marker: markXComposeRoot(currentRoot, label),
  };
}

function unmarkXComposeRoot(root: HTMLElement, marker: string): void {
  if (root.getAttribute('data-tutti-x-compose-root') === marker) {
    root.removeAttribute('data-tutti-x-compose-root');
  }
}

async function resolveXSubmitAfterPacing(options: {
  root: HTMLElement;
  marker: string;
  label: string;
  reacquireTimeoutMs: number;
  buttonTimeoutMs: number;
  hasMedia: boolean;
  hasVideo: boolean;
  findButton: (root: HTMLElement) => HTMLElement | null;
  waitForButton: (root: HTMLElement, timeoutMs: number) => Promise<HTMLElement | null>;
}): Promise<{ root: HTMLElement; marker: string; button: HTMLElement | null }> {
  await waitForWebActionPacing('submit');
  const { root, marker } = await reacquireXComposeRoot(
    options.root,
    options.marker,
    options.label,
    options.reacquireTimeoutMs,
    options.hasMedia,
  );
  const timeoutMs = Math.min(options.buttonTimeoutMs, 5000);
  const button = options.hasVideo
    ? await waitForXStableVideoPostButton(
        root,
        timeoutMs,
        (liveRoot) => options.findButton(liveRoot),
      )
    : await options.waitForButton(root, timeoutMs);
  return { root, marker, button };
}

function scopedXComposeSelector(rootMarker: string, selector: string): string {
  return selector
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `[data-tutti-x-compose-root="${rootMarker}"] ${part}`)
    .join(', ');
}

function waitForXThreadTextarea(
  scope: ParentNode,
  index: number,
  timeoutMs: number,
): Promise<HTMLElement | undefined> {
  return waitForCondition<HTMLElement>(
    () => getXThreadTextarea(scope, index, isVisible),
    {
      timeoutMs,
      intervalMs: 150,
      root: scope instanceof Document ? scope.body : scope,
      observerInit: {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-testid', 'contenteditable', 'role', 'aria-disabled', 'style', 'class'],
      },
    },
  ).then((el) => el ?? undefined);
}

async function waitForXSinglePostButton(
  scope: ParentNode,
  timeoutMs: number,
): Promise<HTMLElement | null> {
  return await waitForCondition<HTMLElement>(() => findXSinglePostButton(scope), {
    timeoutMs,
    intervalMs: 250,
    root: scope instanceof Document ? scope.body : scope,
    observerInit: {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['data-testid', 'aria-disabled', 'disabled', 'style', 'class'],
    },
  });
}

function findXSinglePostButton(scope: ParentNode): HTMLElement | null {
  for (const part of X_COMPOSE_POST_BUTTON_SELECTOR.split(',').map((s) => s.trim()).filter(Boolean)) {
    for (const el of scope.querySelectorAll<HTMLElement>(part)) {
      if (isVisible(el) && !isDisabled(el)) return el;
    }
  }
  for (const el of scope.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    const text = (el.textContent ?? '').trim();
    const aria = el.getAttribute('aria-label') ?? '';
    if (
      (/^(Post|Tweet|Reply|投稿する|ポスト|返信)$/.test(text) || /^(Post|Tweet|Reply|投稿する|ポスト|返信)$/.test(aria)) &&
      isVisible(el) &&
      !isDisabled(el)
    ) {
      return el;
    }
  }
  return null;
}

async function waitForXInitialTextarea(
  timeoutMs: number,
  preferMediaAttachment = false,
): Promise<HTMLElement | undefined> {
  const startedAt = Date.now();
  const initial = await waitForCondition<HTMLElement>(
    () => findXInitialTextarea(preferMediaAttachment),
    {
      timeoutMs,
      intervalMs: 150,
      root: document.body,
      observerInit: {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-testid', 'contenteditable', 'role', 'style', 'class'],
      },
    },
  );
  if (!initial) return undefined;
  if (
    preferMediaAttachment ||
    initial.closest('[role="dialog"]') ||
    !isXComposeRoute()
  ) {
    return initial;
  }

  // X initially exposes the home inline composer on /compose/post, then mounts
  // the actual compose dialog a moment later. Give the dialog a short chance to
  // appear so media is not attached behind an empty modal. Full-page composer
  // variants still fall back to the connected inline root after this grace.
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
  const dialog = await waitForCondition<HTMLElement>(findXDialogTextarea, {
    timeoutMs: Math.min(X_COMPOSE_DIALOG_GRACE_MS, remainingMs),
    intervalMs: 100,
    root: document.body,
    observerInit: {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-testid', 'contenteditable', 'role', 'style', 'class'],
    },
  });
  if (dialog) return dialog;
  if (initial.isConnected && isVisible(initial)) return initial;
  return findXInitialTextarea(preferMediaAttachment) ?? undefined;
}

function findXInitialTextarea(preferMediaAttachment = false): HTMLElement | null {
  if (preferMediaAttachment) {
    const mediaRoot = getXMediaComposeRoot(document, isVisible);
    const mediaTextarea = mediaRoot
      ? getXThreadTextarea(mediaRoot, 0, isVisible)
      : undefined;
    if (mediaTextarea) return mediaTextarea;
  }
  const dialogTextarea = findXDialogTextarea();
  if (dialogTextarea) return dialogTextarea;
  if (!isXComposeRoute()) return null;
  return getXThreadTextareas(document)[0] ?? null;
}

function findXDialogTextarea(): HTMLElement | null {
  return Array
    .from(document.querySelectorAll<HTMLElement>(X_THREAD_DIALOG_TEXTAREA_SELECTOR))
    .find(isVisible) ?? null;
}

function isXComposeRoute(): boolean {
  return /^\/(?:compose\/post|intent\/post)(?:\/|$)/.test(location.pathname);
}

async function waitForXMediaReady(
  timeoutMs: number,
): Promise<'ready' | 'lost' | 'timeout'> {
  // injectImages has already observed a real media preview. If X later
  // replaces the compose subtree and the preview does not return after focus
  // is restored, stop before submit instead of waiting five minutes and
  // reporting an unrelated disabled-button error.
  let missingSince: number | undefined;
  const result = await waitForCondition<'ready' | 'lost'>(
    () => {
      const currentCompose = findXInitialTextarea();
      if (!currentCompose) {
        missingSince = undefined;
        return null;
      }
      const mediaRoot = getXMediaComposeRoot(document, isVisible);
      if (mediaRoot) {
        missingSince = undefined;
        return findXSinglePostButton(mediaRoot) ? 'ready' : null;
      }
      if (!document.hasFocus()) {
        missingSince = undefined;
        return null;
      }
      missingSince ??= Date.now();
      return Date.now() - missingSince >= X_VIDEO_ATTACHMENT_LOST_GRACE_MS
        ? 'lost'
        : null;
    },
    {
      timeoutMs,
      intervalMs: 300,
      root: document.body,
      observerInit: {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-disabled', 'disabled', 'data-testid', 'style', 'class'],
      },
      // This is a real-time ceiling. The dedicated video window reclaims focus
      // after interruptions, while a hard bound prevents an abandoned X
      // composer from outliving the platform-level timeout.
    },
  );
  return result ?? 'timeout';
}

async function waitForXStableVideoPostButton(
  scope: HTMLElement,
  timeoutMs: number,
  findButton: (root: HTMLElement) => HTMLElement | null,
): Promise<HTMLElement | null> {
  const attachmentLost = Symbol('x-video-attachment-lost');
  let missingSince: number | undefined;
  let buttonCandidate: HTMLElement | undefined;
  let buttonCandidateSince: number | undefined;
  const result = await waitForCondition<HTMLElement | typeof attachmentLost>(
    () => {
      const liveRoot = getLiveXMediaComposeRoot(document, scope, isVisible);
      const now = Date.now();
      if (!liveRoot) {
        buttonCandidate = undefined;
        buttonCandidateSince = undefined;
        // The foreground-video window manager immediately reclaims focus
        // after an interruption. Only classify a missing attachment while the
        // compose document is actually focused; otherwise let the real-time
        // timeout below end the wait without guessing.
        if (!document.hasFocus()) {
          missingSince = undefined;
          return null;
        }
        missingSince ??= now;
        return now - missingSince >= X_VIDEO_ATTACHMENT_LOST_GRACE_MS
          ? attachmentLost
          : null;
      }

      missingSince = undefined;
      const button = findButton(liveRoot);
      if (!button) {
        buttonCandidate = undefined;
        buttonCandidateSince = undefined;
        return null;
      }
      if (button !== buttonCandidate) {
        buttonCandidate = button;
        buttonCandidateSince = now;
        return null;
      }
      return now - (buttonCandidateSince ?? now) >= 750
        ? button
        : null;
    },
    {
      timeoutMs,
      intervalMs: 100,
      root: document.body,
      observerInit: {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-disabled', 'disabled', 'data-testid', 'style', 'class'],
      },
    },
  );
  if (result === attachmentLost) {
    throw new Error(t('runtimeXVideoAttachmentLost'));
  }
  return result;
}

async function clickElementMarkedInMainWorld(
  el: HTMLElement,
  prefix: string,
  pacing: 'interaction' | false = 'interaction',
): Promise<void> {
  const marker = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  el.setAttribute('data-tutti-click-marker', marker);
  try {
    await clickElementInMainWorld(
      `[data-tutti-click-marker="${marker}"]`,
      undefined,
      { pacing },
    );
  } finally {
    el.removeAttribute('data-tutti-click-marker');
  }
}

async function waitForXAddPostTarget(
  expectedFirstChunk: string,
  previousChunk: { index: number; text: string },
  timeoutMs: number,
): Promise<ReturnType<typeof getXThreadAddPostTarget>> {
  const target = await waitForCondition<NonNullable<ReturnType<typeof getXThreadAddPostTarget>>>(() => {
    return getXThreadAddPostTarget(
      document,
      expectedFirstChunk,
      isVisible,
      isDisabled,
      previousChunk,
    ) ?? null;
  }, {
    timeoutMs,
    intervalMs: 200,
    root: document.body,
    observerInit: {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-testid', 'aria-label', 'aria-disabled', 'disabled', 'style', 'class'],
    },
  });
  return target ?? undefined;
}

async function waitForXPostAllButton(
  sel: typeof X_SELECTORS,
  scope: ParentNode,
  timeoutMs: number,
): Promise<HTMLElement | null> {
  return await waitForCondition<HTMLElement>(() => findXPostAllButton(sel, scope), {
    timeoutMs,
    intervalMs: 200,
    root: scope instanceof Document ? scope.body : scope,
    observerInit: {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['data-testid', 'aria-disabled', 'disabled', 'style', 'class'],
    },
  });
}

function describeButton(el: HTMLElement): string {
  const testId = el.getAttribute('data-testid');
  const aria = el.getAttribute('aria-label');
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
  const rect = el.getBoundingClientRect();
  return [
    testId ? `testid=${testId}` : null,
    aria ? `aria=${aria.slice(0, 40)}` : null,
    text ? `text=${text}` : null,
    `disabled=${isDisabled(el)}`,
    `visible=${isVisible(el)}`,
    `rect=${Math.round(rect.width)}x${Math.round(rect.height)}`,
  ].filter(Boolean).join('/');
}

function describeXComposeState(scope: ParentNode): string {
  const visibleTextareas = getXThreadTextareas(scope);
  const allTextareas = Array.from(scope.querySelectorAll<HTMLElement>('[data-testid^="tweetTextarea_"]'));
  const dialogCount = document.querySelectorAll('[role="dialog"]').length;
  const addButtons = Array
    .from(scope.querySelectorAll<HTMLElement>('[data-testid="addButton"], button[aria-label], [role="button"][aria-label]'))
    .filter((el) => {
      const aria = el.getAttribute('aria-label') ?? '';
      return el.getAttribute('data-testid') === 'addButton' ||
        /add post|add tweet|ポストを追加|ツイートを追加/i.test(aria);
    })
    .slice(0, 6)
    .map(describeButton);
  const postButtons = Array
    .from(scope.querySelectorAll<HTMLElement>('[data-testid="tweetButton"], [data-testid="tweetButtonInline"]'))
    .slice(0, 4)
    .map(describeButton);
  const active = document.activeElement instanceof HTMLElement
    ? describeButton(document.activeElement)
    : 'none';
  return [
    `url=${location.href}`,
    `dialogs=${dialogCount}`,
    `visibility=${document.visibilityState}`,
    `textareas visible/all=${visibleTextareas.length}/${allTextareas.length}`,
    `addButtons=[${addButtons.join(' | ') || 'none'}]`,
    `postButtons=[${postButtons.join(' | ') || 'none'}]`,
    `active=${active}`,
  ].join('; ').slice(0, 900);
}

/** X の inline thread 全送信 button (= 全 chunks を 1 click で thread 投稿)。 */
function findXPostAllButton(sel: typeof X_SELECTORS, scope: ParentNode = document): HTMLElement | null {
  // inline thread の Post button は 「Post all」 / 「すべてポスト」 等の text を持つ
  // ことがある (X UI バージョン依存)。 通常の Post button selector も fallback で
  // 扱う。thread compose では modal 側 tweetButton を先に選ぶ。ホーム画面側の
  // tweetButtonInline を先に押すと、追加 chunk だけが投稿される。
  for (const part of (sel.postButton + ',' + sel.postButtonInline).split(',').map((s) => s.trim()).filter(Boolean)) {
    const el = scope.querySelector<HTMLElement>(part);
    if (el && isVisible(el) && !isDisabled(el)) return el;
  }
  // text fallback
  for (const el of scope.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    const text = (el.textContent ?? '').trim();
    if (/^Post( all)?$|^すべてポスト$|^投稿$|^Tweet( all)?$/.test(text) && isVisible(el) && !isDisabled(el)) {
      return el;
    }
  }
  return null;
}

function isXDraftOpen(): boolean {
  return getXThreadTextareas().some((textarea) => readXEditableText(textarea).trim() !== '') ||
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="attachments"]')).some(isVisible);
}

async function captureNewXPostUrl(
  handle: string,
  before: Set<string>,
  timeoutMs: number,
  minCapturedAt: number | undefined,
  findRejection: () => string | null,
): Promise<{ url?: string; rejection?: string } | null> {
  const deadline = Date.now() + timeoutMs;
  const re = new RegExp(`/${handle}/status/(\\d+)`);
  while (Date.now() < deadline) {
    const captured = await getLatestXPostUrlInMainWorld(handle, minCapturedAt);
    if (captured) return { url: captured };
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(`a[href*="/${handle}/status/"]`));
    for (const link of links) {
      const m = link.getAttribute('href')?.match(re);
      if (m && m[1] && !before.has(m[1]) && isXStatusLinkAfter(link, minCapturedAt)) {
        return { url: `https://x.com/${handle}/status/${m[1]}` };
      }
    }
    const rejection = findRejection();
    if (rejection) return { rejection };
    await sleep(500);
  }
  return null;
}

function isXStatusLinkAfter(link: HTMLAnchorElement, minCapturedAt: number | undefined): boolean {
  if (!minCapturedAt) return true;
  const time = link.closest('article')?.querySelector<HTMLTimeElement>('time[datetime]');
  const timestamp = Date.parse(time?.dateTime ?? time?.getAttribute('datetime') ?? '');
  if (!Number.isFinite(timestamp)) return false;
  return timestamp >= minCapturedAt - 5000;
}
