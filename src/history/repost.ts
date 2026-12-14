import type { PlatformId, PostRequestMessage, PostResultMessage } from '../messages';
import { isDurablePostedResult, pollPostRequestResult, type RuntimeSendMessage } from '../popup/post-submit';
import type { HistoryEntry } from '../storage/history';
import { t } from '../utils/i18n';

/**
 * History can contain 480px JPEG thumbnails, a legacy text excerpt or
 * no information about CW/visibility. Never silently publish substitutes.
 * No additional personal data needs to be retained to support this rule.
 */
export function needsHistoryReview(
  entry: Pick<HistoryEntry, 'hasMedia' | 'text'>,
  targets: readonly PlatformId[],
): boolean {
  return entry.hasMedia || entry.text === undefined ||
    targets.includes('mastodon') || targets.includes('misskey');
}

export function failedHistoryTargets(
  results: HistoryEntry['results'],
): PlatformId[] {
  return (Object.keys(results) as PlatformId[]).filter((id) => {
    const result = results[id];
    return result?.success === false && !result.uncertain;
  });
}

export async function submitHistoryRepost(
  request: PostRequestMessage,
  send: RuntimeSendMessage,
): Promise<string> {
  const reply = await send(request) as {
    accepted?: boolean;
    error?: string;
    requestId?: string;
    results?: PostResultMessage[];
  } | undefined;
  if (reply?.error) return reply.error;
  if (!reply || reply.accepted === false ||
      (reply.accepted && reply.requestId !== request.requestId)) {
    return t('progressUncertain');
  }
  const response = reply.accepted
    ? await pollPostRequestResult(request.requestId, send)
    : reply;
  const results = response.results ?? [];
  const expected = request.platforms;
  if (!expected.length || results.length !== expected.length ||
      !expected.every((id) => results.some((r) => r.platform === id))) {
    return t('progressUncertain');
  }
  const failures = results.filter((r) => !r.success && !r.uncertain);
  const uncertain = results.filter((r) =>
    r.uncertain || (r.success && !r.preview && !isDurablePostedResult(r)));
  const details: string[] = [];
  if (failures.length) details.push(t('historyRepostFailed', failures.map((r) => r.platform).join(', ')));
  if (uncertain.length) details.push(t('progressUncertain') + ': ' + uncertain.map((r) => r.platform).join(', '));
  if (details.length) return details.join('\n');
  if (results.every((r) => r.preview)) return t('progressDryRunOk');
  return results.every(isDurablePostedResult) ? t('historyRepostAllOk') : t('progressUncertain');
}
