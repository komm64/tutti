import type { MISSKEY_SELECTORS } from '../adapters/misskey';
import { hasVisibleMediaAttachment } from './composer-media-proof';
import { isElementDisabled } from './dom';

export type MisskeyComposerSelectors = Record<
  keyof Pick<typeof MISSKEY_SELECTORS, 'textarea' | 'postButton'>,
  string
>;

/**
 * The post form: the smallest ancestor of the editor that also owns submit.
 * Falls back to the page when a fork's submit button does not match.
 */
export function findMisskeyPostForm(
  selectors: MisskeyComposerSelectors,
  root: ParentNode = document,
): HTMLElement | null {
  const textarea = root.querySelector<HTMLElement>(selectors.textarea);
  if (!textarea) return null;
  let current = textarea.parentElement;
  while (current) {
    if (current.querySelector(selectors.postButton)) return current;
    current = current.parentElement;
  }
  return textarea.ownerDocument.body;
}

/**
 * True once every file is attached to the form.
 *
 * Current Misskey only stages dropped files in the form (an uploader row that
 * shows the MIME type) and uploads them after submit. Older versions upload on
 * drop and then show a drive thumbnail (`data-id`). Class names are hashed CSS
 * modules, so neither can be matched by class.
 */
export function hasMisskeyAttachments(
  form: ParentNode,
  mimeTypes: readonly string[],
): boolean {
  const types = new Set(mimeTypes);
  const staged = Array.from(form.querySelectorAll('span')).filter((span) => (
    span.childElementCount === 0 && types.has((span.textContent ?? '').trim())
  )).length;
  const uploaded = form.querySelectorAll('[data-id]').length;
  if (staged + uploaded >= mimeTypes.length) return true;
  return mimeTypes.length === 1 && hasVisibleMediaAttachment([form]);
}

export interface MisskeySubmitMonitor {
  /** The share page removes the form only after notes/create succeeded. */
  isSettled: () => boolean;
  /**
   * True when the form went back to idle without ever sending the note, i.e.
   * the upload failed. Once the editor was locked the note may have been
   * created, so that case is left to the uncertain timeout instead.
   */
  isUploadAborted: () => boolean;
}

const IDLE_POLLS_BEFORE_ABORT = 3;

export function createMisskeySubmitMonitor(
  selectors: MisskeyComposerSelectors,
  root: ParentNode = document,
): MisskeySubmitMonitor {
  let sawUploading = false;
  let sawSending = false;
  let idlePolls = 0;
  return {
    isSettled: () => findMisskeyPostForm(selectors, root) === null,
    isUploadAborted: () => {
      const form = findMisskeyPostForm(selectors, root);
      const editor = form?.querySelector<HTMLElement>(selectors.textarea);
      const button = form?.querySelector<HTMLElement>(selectors.postButton);
      if (!editor || !button) return false;
      if (isElementDisabled(editor)) {
        sawSending = true;
      } else if (isElementDisabled(button)) {
        sawUploading = true;
        idlePolls = 0;
      } else {
        idlePolls += 1;
      }
      return sawUploading && !sawSending && idlePolls >= IDLE_POLLS_BEFORE_ABORT;
    },
  };
}
