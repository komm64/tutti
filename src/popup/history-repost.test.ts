import { describe, expect, it, vi } from 'vitest';
import type { PostRequestMessage } from '../messages';
import { t } from '../utils/i18n';
import { failedHistoryTargets, needsHistoryReview, submitHistoryRepost } from './history-repost';

const request: PostRequestMessage = {
  type: 'POST_REQUEST', requestId: 'again', intent: 'history-repost', sourceHistoryEntryId: 'item',
  text: 'caption', platforms: ['x'],
};
const ok = { type: 'POST_RESULT', platform: 'x', success: true, url: 'https://example.test/1' };

describe('History repost', () => {
  it('waits for the matching request instead of announcing success on acknowledgement', async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ accepted: true, requestId: 'again' })
      .mockResolvedValueOnce({ postingState: {
        requestId: 'again', done: true, results: [{ ...ok, success: false }],
      } });
    expect(await submitHistoryRepost(request, send)).toBe(t('historyRepostFailed', 'x'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ type: 'GET_BG_STATE' });
  });

  it('only reports durable success for all requested networks', async () => {
    const send = async () => ({ results: [ok] });
    expect(await submitHistoryRepost(request, send)).toBe(t('historyRepostAllOk'));
    expect(await submitHistoryRepost({ ...request, platforms: ['x', 'threads'] }, send))
      .toBe(t('progressUncertain'));
    expect(await submitHistoryRepost(request, async () => ({ results: [] }))).toBe(t('progressUncertain'));
  });

  it('distinguishes a preview, an uncertain receipt and a busy router', async () => {
    expect(await submitHistoryRepost(request, async () => ({
      results: [{ ...ok, url: undefined, preview: true }],
    }))).toBe(t('progressDryRunOk'));
    expect(await submitHistoryRepost(request, async () => ({
      results: [{ ...ok, url: undefined }],
    }))).toContain(t('progressUncertain'));
    expect(await submitHistoryRepost(request, async () => ({ accepted: false, error: 'busy' }))).toBe('busy');
    expect(await submitHistoryRepost(request, async () => ({ accepted: true, requestId: 'other' })))
      .toBe(t('progressUncertain'));
  });

  it('requires manual review when original payload or audience settings cannot be recovered', () => {
    const plain = { hasMedia: false, text: 'caption' };
    expect(needsHistoryReview(plain, ['x'])).toBe(false);
    expect(needsHistoryReview(plain, ['x', 'mastodon'])).toBe(true);
    expect(needsHistoryReview(plain, ['misskey'])).toBe(true);
    expect(needsHistoryReview({ hasMedia: true, text: 'caption' }, ['x'])).toBe(true);
    expect(needsHistoryReview({ hasMedia: false }, ['x'])).toBe(true);
  });

  it('selects only confirmed failures for failed-only retry', () => {
    expect(failedHistoryTargets({
      x: { success: true }, threads: { success: false }, bluesky: { success: false, uncertain: true },
    })).toEqual(['threads']);
  });
});
