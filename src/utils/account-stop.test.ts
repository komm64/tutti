import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_STOP_ACTIONS,
  classifyAccountStop,
  isAccountStopAction,
  type AccountStop,
  type AccountStopSignals,
} from './account-stop';

describe('classifyAccountStop', () => {
  it.each<[AccountStop, AccountStopSignals]>([
    ['login', { url: 'https://social.example/login' }],
    ['login', { url: 'https://social.example/auth/sign_in' }],
    ['login', { url: 'https://social.example/i/flow/login?redirect_after_login=%2Fcompose' }],
    ['login', { url: 'https://social.example/accounts/login/?next=%2F' }],
    ['login', { url: 'https://social.example/ja-JP/login' }],
    ['login', { url: 'https://accounts.google.com/v3/signin/challenge/pwd' }],
    ['login', { url: 'https://social.example/', hasPasswordField: true }],
    ['login', { error: 'statuses 401: {"error":"The access token is invalid"}' }],
    ['challenge', { url: 'https://social.example/challenge/?next=/' }],
    ['challenge', { url: 'https://social.example/checkpoint/1501/' }],
    ['challenge', { url: 'https://social.example/auth_platform/codeentry/' }],
    ['challenge', { url: 'https://social.example/challenge/', hasPasswordField: true }],
    ['suspended', { url: 'https://social.example/accounts/suspended/' }],
    ['suspended', { url: 'https://social.example/accounts/disabled/' }],
    ['suspended', { url: 'https://social.example/account/access' }],
    ['suspended', { error: 'createSession 401: {"error":"AccountTakedown","message":"x"}' }],
    ['suspended', { error: 'notes/create 403: {"error":{"message":"x","code":"YOUR_ACCOUNT_SUSPENDED"}}' }],
    ['rate-limited', { httpStatus: 429 }],
    ['rate-limited', { httpStatus: 200, error: 'Media upload failed (HTTP 429).' }],
    ['rate-limited', { error: 'Step "inject-video" action failed: Media upload failed (HTTP 429).' }],
    ['rate-limited', { error: 'media processing 429: slow down' }],
    ['rate-limited', { error: 'Bluesky thread chunk 1/3 failed: createRecord 429: slow down' }],
  ])('returns %s for %o', (stop, signals) => {
    expect(classifyAccountStop(signals)).toBe(stop);
  });

  it.each<[AccountStopSignals]>([
    [{}],
    [{ url: 'not a url' }],
    [{ url: 'https://social.example/compose?text=login', hasPasswordField: false, httpStatus: 200 }],
    [{ url: 'https://social.example/intent/post?next=/login/&text=captcha' }],
    [{ url: 'https://social.example/compose#/login' }],
    [{ url: 'https://social.example/tag/login' }],
    [{ url: 'https://social.example/hashtag/challenge' }],
    [{ url: 'https://social.example/@login/429' }],
    [{ url: 'https://social.example/login-tips' }],
    [{ url: 'https://social.example/author/new' }],
    [{ url: 'https://social.example/accounts/access_tool/' }],
    [{ url: 'https://login.example/compose' }],
    [{ httpStatus: 403 }],
    [{ httpStatus: 503 }],
    [{ error: 'Media upload failed (HTTP 500).' }],
    [{ error: 'Post editor not found. Confirm that you are signed in.' }],
    [{ error: 'statuses 422: "login captcha suspended 429 (HTTP 429)."' }],
    [{ error: 'caption mismatch after inject attempt 1: "too many requests (HTTP 429)"' }],
    [{ error: 'notes/create 400: {"message":"{\\"code\\":\\"YOUR_ACCOUNT_SUSPENDED\\"}"}' }],
  ])('ignores %o', (signals) => {
    expect(classifyAccountStop(signals)).toBeUndefined();
  });

  it('maps every stop to a result action, and no other action to a stop', () => {
    for (const action of Object.values(ACCOUNT_STOP_ACTIONS)) {
      expect(isAccountStopAction(action)).toBe(true);
    }
    expect(isAccountStopAction('check-account')).toBe(false);
    expect(isAccountStopAction('check-post-before-retry')).toBe(false);
    expect(isAccountStopAction(undefined)).toBe(false);
  });
});
