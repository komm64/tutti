import { sleep } from './dom';

const UPLOAD_TRIGGER_LABEL_RE =
  /\b(?:upload|add|attach|choose|select)\s+(?:a\s+)?(?:photo|photos|image|images|media|video|videos|gif)\b|動画を選択|画像を選択|メディアを追加|上传视频|上傳影片|동영상 업로드/i;

const REMOVE_MEDIA_LABEL_RE =
  /\b(?:remove|delete|clear)\s+(?:this\s+)?(?:photo|image|media|video|attachment|gif)\b|画像を削除|動画を削除|メディアを削除|添付を削除|删除|移除|삭제/i;

const AVATAR_HINT_RE = /\b(?:avatar|profile|icon|emoji)\b/i;

export interface MediaProofScopeOptions {
  /** Additional selectors that unambiguously represent an attached preview. */
  extraPreviewSelectors?: readonly string[];
  /** Whether a video attachment is expected. */
  expectVideo?: boolean;
}

export interface WaitForMediaProofOptions {
  timeoutMs: number;
  intervalMs?: number;
  hasPreview: () => boolean;
  findRejection?: () => string | null;
  missingErrorMessage?: string;
}

/**
 * Returns true if an element is an interactive composer toolbar button or file
 * picker trigger rather than an attached media preview.
 *
 * This structurally prevents regressions like tutti-issues#139 where
 * `[aria-label*="video"]` matched a toolbar "Upload video" button.
 */
export function isInteractiveUploadTrigger(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') return true;
  const role = el.getAttribute('role')?.toLowerCase() ?? '';
  const isButton = tag === 'button' || role === 'button';
  if (!isButton) return false;
  const label = [
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('title') ?? '',
    el.getAttribute('data-testid') ?? '',
    el.textContent ?? '',
  ].join(' ');
  if (REMOVE_MEDIA_LABEL_RE.test(label)) return false;
  return UPLOAD_TRIGGER_LABEL_RE.test(label) || /open(?:video|gallery|image|media)btn/i.test(label);
}

function isLikelyAvatarImage(img: Element): boolean {
  const hints = [
    img.getAttribute('alt') ?? '',
    img.getAttribute('class') ?? '',
    img.getAttribute('data-testid') ?? '',
  ].join(' ');
  if (AVATAR_HINT_RE.test(hints)) return true;
  const src = img.getAttribute('src') ?? '';
  if (/avatar|profile_images|emoji/i.test(src)) return true;
  return false;
}

/**
 * Inspects one or more composer scopes for genuine attached media previews
 * while structurally excluding toolbar upload buttons and profile avatars.
 */
export function hasVisibleMediaAttachment(
  scopes: readonly ParentNode[],
  options: MediaProofScopeOptions = {},
): boolean {
  const { extraPreviewSelectors = [], expectVideo = false } = options;
  for (const scope of scopes) {
    // 1. Native <video> element inside composer
    if (scope.querySelector('video')) return true;

    // 2. Explicit remove-attachment button inside composer
    for (const btn of Array.from(scope.querySelectorAll('button, [role="button"]'))) {
      if (isInteractiveUploadTrigger(btn)) continue;
      const label = [
        btn.getAttribute('aria-label') ?? '',
        btn.getAttribute('title') ?? '',
        btn.getAttribute('data-testid') ?? '',
      ].join(' ');
      if (REMOVE_MEDIA_LABEL_RE.test(label)) return true;
    }

    // 3. Extra platform-specific preview selectors (always filtering triggers)
    for (const selector of extraPreviewSelectors) {
      for (const candidate of Array.from(scope.querySelectorAll(selector))) {
        if (!isInteractiveUploadTrigger(candidate)) return true;
      }
    }

    // 4. Attached blob:/data: preview images (unless video-only without poster)
    if (!expectVideo) {
      for (const img of Array.from(scope.querySelectorAll('img[src]'))) {
        if (isLikelyAvatarImage(img)) continue;
        const src = img.getAttribute('src') ?? '';
        if (src.startsWith('blob:') || src.startsWith('data:image/')) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Waits until either attached media preview is proven or a platform rejection
 * message is detected. Throws immediately on rejection or timeout so the
 * composer never submits a media-less post.
 */
export async function waitForMediaProof(
  options: WaitForMediaProofOptions,
): Promise<void> {
  const {
    timeoutMs,
    intervalMs = 200,
    hasPreview,
    findRejection,
    missingErrorMessage = 'Attached media preview did not appear before submit.',
  } = options;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const rejection = findRejection?.();
    if (rejection) {
      throw new Error(rejection);
    }
    if (hasPreview()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(missingErrorMessage);
    }
    await sleep(intervalMs);
  }
}
