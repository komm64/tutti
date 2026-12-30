/**
 * post URL → verify path 分岐 (v0.4.80〜、 元 background.ts から切り出し)。
 *
 * 経路:
 *   - Bluesky / Mastodon / Misskey: 公式 public API で post detail を fetch
 *   - X / IG / Threads / Tumblr / Pixiv / DA / TikTok / YouTube: HTML を fetch
 *     して og:description + og:image meta tag から本文 / 画像有無を抽出
 *   - og fetch が login wall で失敗した場合は logged-in tab を開いて
 *     content script (verify-helper) 経由で og:* を再取得
 *
 * verify 失敗時は VerifyResult.verified=false で warn を立てる (best-effort)。
 */

import type { PlatformId, VerifyPostDomResult } from '../messages';
import { verifyBlueskyPost as verifyBlueskyViaApi } from '../api/bluesky-verify';
import { verifyMastodonPost as verifyMastodonViaApi } from '../api/mastodon-verify';
import { verifyMisskeyPost as verifyMisskeyViaApi } from '../api/misskey-verify';
import {
  verifyViaOg,
  cleanInstagramDescription,
  cleanThreadsDescription,
  cleanXDescription,
  cleanYouTubeDescription,
  cleanGenericDescription,
  judgeInstagramImage,
  judgeInstagramVideo,
  isInstagramReelUrl,
  judgeTikTokVideo,
  judgeXImage,
} from '../utils/post-verify-og';
import { buildVerifyResult, type VerifyExpectation, type VerifyResult } from '../utils/post-verify';
import { extractHttpUrls } from '../utils/text-urls';
import { log } from '../utils/logger';
import { waitForWebActionPacing } from '../utils/web-action-pacing';
import { retryTransientTabAction } from './tab-action-retry';

export type VerificationStrategy = (
  postUrl: string,
  expected: VerifyExpectation,
) => Promise<VerifyResult>;

interface OgVerificationPolicy {
  cleanDescription: (description: string) => string;
  judgeImage?: (ogImage: string) => boolean;
  judgeVideo?: (html: string, postUrl: string) => boolean;
  forceDomFallback?: (initial: VerifyResult, expected: VerifyExpectation) => boolean;
  resolveDomHasImages?: (
    response: VerifyPostDomResult,
    expected: VerifyExpectation,
    ogImage: string,
  ) => boolean;
  resolveDomHasVideo?: (
    response: VerifyPostDomResult,
    expected: VerifyExpectation,
    postUrl: string,
  ) => boolean;
  acceptDomResult?: (result: VerifyResult) => boolean;
}

export const verifyBlueskyPost: VerificationStrategy = verifyBlueskyViaApi;
export const verifyMastodonPost: VerificationStrategy = verifyMastodonViaApi;
export const verifyMisskeyPost: VerificationStrategy = verifyMisskeyViaApi;

export const verifyXPost: VerificationStrategy = (postUrl, expected) => verifyOgPost(
  'x',
  postUrl,
  expected,
  {
    cleanDescription: cleanXDescription,
    judgeImage: judgeXImage,
    forceDomFallback: (initial) => initial.issues.length > 0,
    acceptDomResult: (result) => result.issues.length === 0,
  },
);

export const verifyInstagramPost: VerificationStrategy = (postUrl, expected) => verifyOgPost(
  'instagram',
  postUrl,
  expected,
  {
    cleanDescription: cleanInstagramDescription,
    judgeImage: judgeInstagramImage,
    judgeVideo: judgeInstagramVideo,
    resolveDomHasVideo: (response, expectation, url) => (
      expectation.hasVideo === true &&
      (response.hasVideo === true || isInstagramReelUrl(url))
    ),
  },
);

export const verifyThreadsPost: VerificationStrategy = (postUrl, expected) => verifyOgPost(
  'threads',
  postUrl,
  expected,
  {
    cleanDescription: cleanThreadsDescription,
    forceDomFallback: (_initial, expectation) => expectation.hasImages,
    resolveDomHasImages: (response, expectation, ogImage) => (
      expectation.hasImages && typeof response.hasImage === 'boolean'
        ? response.hasImage
        : !!ogImage
    ),
  },
);

export const verifyTumblrPost: VerificationStrategy = createGenericOgStrategy('tumblr');
export const verifyPixivPost: VerificationStrategy = (postUrl, expected) => verifyOgPost(
  'pixiv',
  postUrl,
  expected,
  {
    cleanDescription: cleanGenericDescription,
    // Pixiv truncates long artwork descriptions in OG metadata. Re-read the
    // hydrated page when the OG-only comparison reports any discrepancy.
    forceDomFallback: (initial) => initial.issues.length > 0,
  },
);
export const verifyDeviantArtPost: VerificationStrategy = createGenericOgStrategy('deviantart');

export const verifyTikTokPost: VerificationStrategy = (postUrl, expected) => verifyOgPost(
  'tiktok',
  postUrl,
  expected,
  {
    cleanDescription: cleanGenericDescription,
    judgeVideo: judgeTikTokVideo,
    forceDomFallback: (initial) => initial.issues.length > 0,
    resolveDomHasVideo: (response, expectation, url) => (
      expectation.hasVideo === true &&
      (
        response.hasVideo === true ||
        /^https:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/video\/\d+/i.test(url)
      )
    ),
  },
);

export const verifyYouTubePost: VerificationStrategy = (postUrl, expected) => verifyOgPost(
  'youtube',
  postUrl,
  expected,
  { cleanDescription: cleanYouTubeDescription },
);

function createGenericOgStrategy(platform: PlatformId): VerificationStrategy {
  return (postUrl, expected) => verifyOgPost(
    platform,
    postUrl,
    expected,
    { cleanDescription: cleanGenericDescription },
  );
}

async function verifyOgPost(
  platform: PlatformId,
  postUrl: string,
  expected: VerifyExpectation,
  policy: OgVerificationPolicy,
): Promise<VerifyResult> {
  // og:meta tag verify (8 SNS 共通) — まず server-side fetch で試す
  const r1 = await verifyViaOg(postUrl, expected, {
    cleanDescription: policy.cleanDescription,
    judgeImage: policy.judgeImage,
    judgeVideo: policy.judgeVideo,
  });
  const needsDomFallback =
    !r1.verified ||
    r1.issues.some((issue) => issue.severity === 'error') ||
    policy.forceDomFallback?.(r1, expected) === true;
  if (!needsDomFallback) return r1;

  // server-side fetch が失敗、 または public HTML が本文を省略した場合は DOM fallback。
  // X は未ログイン HTML を HTTP 200 で返すため、 verified=true でも caption-missing
  // になることがある。
  log.info(`${platform}: og fetch 不十分、 DOM verify に fallback`);
  return await verifyViaDomTab(platform, postUrl, expected, policy, r1);
}

/**
 * post URL を新タブで開いて、 verify-helper content script から og:* を read back。
 * tab は active=false で開いて user の作業を邪魔しない。 verify 完了後に close。
 */
async function verifyViaDomTab(
  platform: PlatformId,
  postUrl: string,
  expected: VerifyExpectation,
  policy: OgVerificationPolicy,
  first: VerifyResult,
): Promise<VerifyResult> {
  let verifyTab: Browser.tabs.Tab | undefined;
  try {
    verifyTab = await retryTransientTabAction('open verify tab', async () => {
      await waitForWebActionPacing('navigation');
      return await browser.tabs.create({ url: postUrl, active: false });
    });
    if (typeof verifyTab.id !== 'number') {
      return { verified: false, issues: [{ kind: 'verify-error', message: 'verify tab open 失敗', severity: 'warn' }] };
    }
    // tab load + content script ready を待つ (最大 15s polling)
    const tabId = verifyTab.id;
    const deadline = Date.now() + 15000;
    let resp: VerifyPostDomResult | undefined;
    let latestResult: VerifyResult | undefined;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 700));
      try {
        resp = await browser.tabs.sendMessage(tabId, { type: 'VERIFY_POST_DOM' }) as typeof resp;
        if (resp?.type !== 'VERIFY_POST_DOM_RESULT') continue;
        const desc = resp.ogDescription ?? '';
        const img = resp.ogImage ?? '';
        // public OG が一部だけ残る SNS がある。DOM fallback では body も結合し、
        // hydration 後の実本文を比較対象に含める。
        const text = [policy.cleanDescription(desc), resp.bodyExcerpt ?? ''].filter(Boolean).join('\n');
        const hasImages = policy.resolveDomHasImages
          ? policy.resolveDomHasImages(resp, expected, img)
          : policy.judgeImage ? policy.judgeImage(img) : !!img;
        const hasVideo = expected.hasVideo
          ? (
              policy.resolveDomHasVideo?.(resp, expected, postUrl) ??
              (resp.hasVideo === true)
            )
          : undefined;
        const result = buildVerifyResult(expected, {
          text,
          hasImages,
          hasVideo,
          links: expected.expectedUrls?.length ? extractHttpUrls(text) : undefined,
        });
        const hasHardIssue = result.issues.some((issue) => issue.severity === 'error');
        if (!hasHardIssue && (policy.acceptDomResult?.(result) ?? true)) {
          return result;
        }
        // A page without any text shows nothing yet, so nothing is missing from
        // the post because of it (tutti-issues#162).
        if (text.trim()) latestResult = result;
      } catch { /* content script not ready yet */ }
    }
    if (latestResult) return latestResult;
    if (!resp || resp.type !== 'VERIFY_POST_DOM_RESULT') {
      return { verified: false, issues: [{ kind: 'verify-error', message: 'verify tab content script 未応答', severity: 'warn' }] };
    }
    log.warn(`${platform}: verify tab stayed blank; the post could not be checked`);
    return {
      verified: false,
      issues: [
        ...firstCheckIssues(first),
        { kind: 'verify-error', message: 'The post page stayed blank, so its content could not be checked.', severity: 'warn' },
      ],
    };
  } catch (e) {
    return { verified: false, issues: [{ kind: 'verify-error', message: `verify tab 例外: ${e instanceof Error ? e.message : String(e)}`, severity: 'warn' }] };
  } finally {
    if (verifyTab && typeof verifyTab.id === 'number') {
      try { await browser.tabs.remove(verifyTab.id); } catch { /* ignore */ }
    }
  }
}

/** Hard issues of the first check, unless that page had no post text either. */
function firstCheckIssues(first: VerifyResult): VerifyResult['issues'] {
  if (first.issues.some((issue) => issue.kind === 'caption-missing')) return [];
  return first.issues.filter((issue) => issue.severity === 'error');
}
