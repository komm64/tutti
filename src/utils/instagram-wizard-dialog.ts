const CREATE_DIALOG_RE = /create|投稿|إنشاء|منشور/i;
const MEDIA_PREVIEW_SELECTOR = 'video, canvas, img[src^="blob:"]';

export function isInstagramCreateDialog(dialog: Element): boolean {
  return CREATE_DIALOG_RE.test(dialog.getAttribute('aria-label') ?? '');
}

/** The photo Crop step shows the attachment as a CSS background, not an <img>. */
function showsAttachedMedia(dialog: HTMLElement): boolean {
  if (dialog.querySelector(MEDIA_PREVIEW_SELECTOR)) return true;
  const view = dialog.ownerDocument.defaultView;
  return Array.from(dialog.querySelectorAll<HTMLElement>('*'))
    .some((el) => view?.getComputedStyle(el).backgroundImage.includes('blob:'));
}

/**
 * Dialogs to search for a wizard button, in priority order.
 *
 * Create dialogs come first so an unrelated overlay's button is not picked.
 * Instagram can leave an empty "Create new post" picker mounted while
 * the Crop / Edit step opens as a separate dialog, so dialogs showing the
 * attached media are searched as well.
 */
export function instagramWizardDialogs(doc: Document = document): HTMLElement[] {
  const dialogs = Array.from(doc.querySelectorAll<HTMLElement>('[role="dialog"]'));
  const create = dialogs.filter(isInstagramCreateDialog);
  if (create.length === 0) return dialogs;
  const media = dialogs.filter(
    (dialog) => !create.includes(dialog) && showsAttachedMedia(dialog),
  );
  return [...create, ...media];
}
