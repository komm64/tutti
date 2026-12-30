/**
 * X answers a refused post with a toast and leaves the composer open. A toast
 * for an accepted post links to the new status instead.
 */
export function findXRejectionToast(
  root: ParentNode = document,
  shownBefore?: ReadonlyMap<Element, string>,
): string | null {
  for (const toast of root.querySelectorAll('[data-testid="toast"]')) {
    if (toast.querySelector('a[href*="/status/"]')) continue;
    const text = toastText(toast);
    if (text && shownBefore?.get(toast) !== text) return text.slice(0, 200);
  }
  return null;
}

function toastText(toast: Element): string {
  return (toast.textContent ?? '').replace(/\s+/g, ' ').trim();
}

const POLLS_BEFORE_REJECTION = 3;
/** About ten seconds of half-second polls. */
export const POLLS_AFTER_REJECTION = 20;

/**
 * Notes a message that holds for several polls in a row, and reports it as the
 * rejection only if the draft then stays open: the message may be unrelated, so
 * the caller gets time to find the post. Toasts present at creation are ignored.
 */
export function createXRejectionMonitor(
  isDraftOpen: () => boolean,
  root: ParentNode = document,
): () => string | null {
  const shownBefore = new Map(
    Array.from(root.querySelectorAll('[data-testid="toast"]'), (toast) => [toast, toastText(toast)]),
  );
  let polls = 0;
  let last: string | null = null;
  let rejection: string | null = null;
  let pollsAfter = 0;
  return () => {
    if (!isDraftOpen()) {
      polls = pollsAfter = 0;
      last = rejection = null;
      return null;
    }
    if (rejection) {
      pollsAfter += 1;
      return pollsAfter >= POLLS_AFTER_REJECTION ? rejection : null;
    }
    const message = findXRejectionToast(root, shownBefore);
    polls = message ? (message === last ? polls + 1 : 1) : 0;
    last = message;
    if (polls >= POLLS_BEFORE_REJECTION) rejection = message;
    return null;
  };
}
