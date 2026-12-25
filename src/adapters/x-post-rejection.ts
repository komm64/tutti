/**
 * X answers a refused post with a toast and leaves the composer open. A toast
 * for an accepted post links to the new status instead.
 */
export function findXRejectionToast(root: ParentNode = document): string | null {
  for (const toast of root.querySelectorAll('[data-testid="toast"]')) {
    if (toast.querySelector('a[href*="/status/"]')) continue;
    const text = (toast.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 200);
  }
  return null;
}

const POLLS_BEFORE_REJECTION = 3;

/** Reports a rejection only when it holds for several polls in a row. */
export function createXRejectionMonitor(
  isDraftOpen: () => boolean,
  root: ParentNode = document,
): () => string | null {
  let polls = 0;
  return () => {
    const message = isDraftOpen() ? findXRejectionToast(root) : null;
    polls = message ? polls + 1 : 0;
    return polls >= POLLS_BEFORE_REJECTION ? message : null;
  };
}
