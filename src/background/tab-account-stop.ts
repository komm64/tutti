import type { PlatformId } from '../messages';
import { classifyAccountStop } from '../utils/account-stop';
import { accountStopFailure, type AccountStopFailure } from '../utils/account-stop-result';

export function accountStopForUrl(url: string | undefined): AccountStopFailure | undefined {
  const stop = classifyAccountStop({ url });
  return stop && accountStopFailure(stop, new URL(url!).hostname);
}

export async function readTabAccountStop(
  tabId: number,
  platform?: PlatformId,
): Promise<AccountStopFailure | undefined> {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  const url = tab?.url ?? tab?.pendingUrl;
  // YouTube sign-in can redirect to accounts.google.com. Tutti intentionally
  // avoids requesting that host permission, so tabs.get() cannot reveal the URL.
  if (tab && !url && platform === 'youtube') return accountStopFailure('login', 'YouTube / Google');
  return accountStopForUrl(url);
}
