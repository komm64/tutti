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

/**
 * Reports a rejection only when the same message holds for several polls in a
 * row. Create it before the submit click: toasts already on the page are ignored.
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
  return () => {
    const message = isDraftOpen() ? findXRejectionToast(root, shownBefore) : null;
    polls = message ? (message === last ? polls + 1 : 1) : 0;
    last = message;
    return polls >= POLLS_BEFORE_REJECTION ? message : null;
  };
}
