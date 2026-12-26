import type { PostResultMessage } from '../messages';

/**
 * Reasons to stop driving an SNS for the current post: carrying on, or trying
 * again automatically, would only push an account the service is holding back.
 */
export type AccountStop = 'login' | 'challenge' | 'suspended' | 'rate-limited';

export interface AccountStopSignals {
  url?: string;
  hasPasswordField?: boolean;
  httpStatus?: number;
  /** Tutti's own error message, never the text of a post or a feed. */
  error?: string;
}

type AccountStopAction = NonNullable<PostResultMessage['userAction']>;

export const ACCOUNT_STOP_ACTIONS: Readonly<Record<AccountStop, AccountStopAction>> = {
  login: 'sign-in',
  challenge: 'complete-captcha',
  suspended: 'account-restricted',
  'rate-limited': 'wait',
};

export function isAccountStopAction(action: PostResultMessage['userAction']): boolean {
  return Object.values<PostResultMessage['userAction']>(ACCOUNT_STOP_ACTIONS).includes(action);
}

export function classifyAccountStop(signals: AccountStopSignals): AccountStop | undefined {
  const fromUrl = classifyUrl(signals.url);
  if (fromUrl) return fromUrl;

  const errorStatus = httpStatusFromError(signals.error);
  if (errorStatus !== undefined && SUSPENDED_API_ERROR.test(signals.error!)) return 'suspended';

  const statuses = [signals.httpStatus, errorStatus];
  if (statuses.includes(429)) return 'rate-limited';
  if (statuses.includes(401) || signals.hasPasswordField) return 'login';
  return undefined;
}

// Anchored to the start of the path (after an optional locale such as /ja), so
// /tag/login, /@login and ?text=login are ordinary pages.
const LOCALE = '^(?:/[a-z]{2}(?:-[a-z]{2,4})?)?';
const PATH_RULES: readonly [AccountStop, RegExp][] = [
  ['suspended', new RegExp(`${LOCALE}/accounts?/(?:suspended|disabled|locked|access)(?:/|$)`)],
  ['challenge', new RegExp(
    `${LOCALE}/(?:(?:accounts?/)?(?:challenge|checkpoint|captcha)|auth_platform)(?:/|$)`,
  )],
  ['login', new RegExp(
    `${LOCALE}/(?:(?:(?:i/flow|accounts?|auth|users?)/)?` +
    '(?:log[-_]?in|sign[-_]?in|accountchooser)|auth)(?:/|$)',
  )],
];

function classifyUrl(value: string | undefined): AccountStop | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.hostname === 'accounts.google.com') return 'login';
  const path = url.pathname.toLowerCase();
  return PATH_RULES.find(([, pattern]) => pattern.test(path))?.[0];
}

/** Exact values of the JSON `error` / `code` field, not words in a message. */
const SUSPENDED_API_ERROR = new RegExp(
  '"(?:error|code)"\\s*:\\s*"(?:' + [
    'AccountTakedown',
    'AccountSuspended',
    'AccountDeactivated',
    'RepoTakendown',
    'RepoSuspended',
    'RepoDeactivated',
    'YOUR_ACCOUNT_SUSPENDED',
    'Your login is currently disabled',
  ].join('|') + ')"',
);

/**
 * Reads the status from the two shapes Tutti itself writes: "<API call> 429:
 * <body>" at the start and "... (HTTP 429)." at the end. Anything between may
 * quote the user's post, so it is ignored.
 */
function httpStatusFromError(error: string | undefined): number | undefined {
  const match = error?.match(/^(?:Bluesky thread chunk \d+\/\d+ failed: )?[a-z][a-z/_ ]{0,40} (\d{3}):/i)
    ?? error?.match(/\(HTTP (\d{3})\)\.?$/);
  return match ? Number(match[1]) : undefined;
}
