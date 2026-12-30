/**
 * What the background knows about one real post while its page still runs.
 * A page asks for a permit right before its final click, so a page that timed
 * out without one has not posted. `unknown` must be treated as `possible`.
 */
export interface PostSubmission {
  state: 'unknown' | 'ruled-out' | 'possible';
}

interface PermitRequest {
  signal?: AbortSignal;
  submission?: PostSubmission;
}

const requests = new Map<number, PermitRequest>();

/** Watches the tab until the returned function is called. */
export function watchSubmitPermit(tabId: number, request: PermitRequest): () => void {
  requests.set(tabId, request);
  return () => {
    // Keep an abandoned request, so that its page is still refused later.
    if (!request.signal?.aborted && requests.get(tabId) === request) requests.delete(tabId);
  };
}

export function grantSubmitPermit(tabId: number | undefined): boolean {
  const request = tabId === undefined ? undefined : requests.get(tabId);
  if (!request) {
    // Unknown after a service worker restart: the page's own deadline decides.
    // Should Chrome have replaced a tab, any running post may be the one.
    for (const { signal, submission } of requests.values()) {
      if (submission && !signal?.aborted) submission.state = 'possible';
    }
    return true;
  }
  if (request.signal?.aborted) return false;
  if (request.submission) request.submission.state = 'possible';
  return true;
}

/** Call before a page gets the post. Earlier parts of a thread may be out already. */
export function ruleOutSubmission(submission: PostSubmission | undefined): void {
  if (submission?.state === 'unknown') submission.state = 'ruled-out';
}

/** An API call posts without asking for a permit. */
export async function trackApiSubmission<T>(
  submission: PostSubmission | undefined,
  post: () => Promise<T | 'no-credentials'>,
): Promise<T | 'no-credentials'> {
  if (!submission) return await post();
  const before = submission.state;
  submission.state = 'possible';
  const result = await post();
  if (result === 'no-credentials') submission.state = before;
  return result;
}
