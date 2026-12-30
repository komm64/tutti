import { waitForCondition } from './dom';
import { getRemainingPostTimeMs } from './post-submission-state';

/**
 * Wait for the user (e.g. a captcha), but never past the post deadline: the page
 * must not promise to continue a post that the background already gave up on.
 */
export async function waitForUserAction(
  isDone: () => boolean,
  maxWaitMs: number,
): Promise<boolean> {
  const done = await waitForCondition<boolean>(() => isDone() || null, {
    timeoutMs: Math.min(maxWaitMs, getRemainingPostTimeMs()),
    intervalMs: 1000,
  });
  return done === true && getRemainingPostTimeMs() > 0;
}
