import type { PostResultMessage } from '../messages';
import {
  ACCOUNT_STOP_ACTIONS,
  classifyAccountStop,
  type AccountStop,
} from './account-stop';
import { t } from './i18n';

export type AccountStopFailure = Required<Pick<PostResultMessage, 'userAction' | 'error'>>;

const REASON_KEYS: Readonly<Record<AccountStop, string>> = {
  login: 'failureReasonLogin',
  challenge: 'failureReasonCaptcha',
  suspended: 'failureReasonAccountRestricted',
  'rate-limited': 'failureReasonDuplicate',
};

export function accountStopFailure(stop: AccountStop, detail: string): AccountStopFailure {
  return {
    userAction: ACCOUNT_STOP_ACTIONS[stop],
    error: `${t(REASON_KEYS[stop])} (${detail})`,
  };
}

/** Checks the page this content script runs in. */
export function detectPageAccountStop(error?: string): AccountStopFailure | undefined {
  if (typeof document === 'undefined') return undefined;
  const stop = classifyAccountStop({
    url: location.href,
    hasPasswordField: hasVisiblePasswordField(),
    httpStatus: readPageHttpStatus(),
    error,
  });
  if (!stop) return undefined;
  return accountStopFailure(
    stop,
    stop === 'rate-limited' ? error ?? 'HTTP 429' : location.hostname,
  );
}

/**
 * Names the account stop behind a failed step. A result that may already have
 * been submitted is returned as is: it must stay uncertain.
 */
export function withPageAccountStop(result: PostResultMessage): PostResultMessage {
  if (result.success || result.uncertain || result.flow?.submitReached) return result;
  return { ...result, ...detectPageAccountStop(result.error) };
}

function hasVisiblePasswordField(): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>('input[type="password"]'))
    .some((field) => field.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false);
}

function readPageHttpStatus(): number | undefined {
  const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  return navigation?.responseStatus;
}
