import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/web-action-pacing', () => ({
  waitForWebActionPacing: vi.fn(async () => 0),
}));
import { verifyBlueskyPost } from '../api/bluesky-verify';
import { verifyMastodonPost } from '../api/mastodon-verify';
import { verifyMisskeyPost } from '../api/misskey-verify';
import {
  cleanGenericDescription,
  cleanInstagramDescription,
  cleanThreadsDescription,
  cleanXDescription,
  cleanYouTubeDescription,
  judgeInstagramImage,
  judgeInstagramVideo,
  judgeTikTokVideo,
  judgeXImage,
  verifyViaOg,
} from '../utils/post-verify-og';
import type { VerifyExpectation, VerifyResult } from '../utils/post-verify';
import type { PlatformId } from '../types/platform';
import type { PostResultMessage } from '../messages';
import { runVerify } from './platform-strategies';
import { attachVerifyResult } from './post-confirmation';
import { downgradeHardVerifyFailures } from './post-result-policy';

const mocks = vi.hoisted(() => {
  const ok = (): VerifyResult => ({ verified: true, issues: [] });
  return {
    verifyBluesky: vi.fn(async () => ok()),
    verifyMastodon: vi.fn(async () => ok()),
    verifyMisskey: vi.fn(async () => ok()),
    verifyViaOg: vi.fn(async () => ok()),
  };
});

vi.mock('../api/bluesky-verify', () => ({
  verifyBlueskyPost: mocks.verifyBluesky,
}));

vi.mock('../api/mastodon-verify', () => ({
  verifyMastodonPost: mocks.verifyMastodon,
}));

vi.mock('../api/misskey-verify', () => ({
  verifyMisskeyPost: mocks.verifyMisskey,
}));

vi.mock('../utils/post-verify-og', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/post-verify-og')>(),
  verifyViaOg: mocks.verifyViaOg,
}));

const expected: VerifyExpectation = {
  text: 'hello',
  hasImages: false,
};

describe('verification strategy routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('routes federated platforms to their public API verifiers', async () => {
    await runVerify('bluesky', 'https://example.test/bluesky', expected);
    await runVerify('mastodon', 'https://example.test/mastodon', expected);
    await runVerify('misskey', 'https://example.test/misskey', expected);

    expect(vi.mocked(verifyBlueskyPost)).toHaveBeenCalledOnce();
    expect(vi.mocked(verifyMastodonPost)).toHaveBeenCalledOnce();
    expect(vi.mocked(verifyMisskeyPost)).toHaveBeenCalledOnce();
    expect(vi.mocked(verifyViaOg)).not.toHaveBeenCalled();
  });

  it('preserves each OG platform cleaner and image judge', async () => {
    const cases: Array<[
      PlatformId,
      typeof cleanGenericDescription,
      typeof judgeXImage | undefined,
      typeof judgeTikTokVideo | undefined,
    ]> = [
      ['x', cleanXDescription, judgeXImage, undefined],
      ['instagram', cleanInstagramDescription, judgeInstagramImage, judgeInstagramVideo],
      ['threads', cleanThreadsDescription, undefined, undefined],
      ['tumblr', cleanGenericDescription, undefined, undefined],
      ['pixiv', cleanGenericDescription, undefined, undefined],
      ['deviantart', cleanGenericDescription, undefined, undefined],
      ['tiktok', cleanGenericDescription, undefined, judgeTikTokVideo],
      ['youtube', cleanYouTubeDescription, undefined, undefined],
    ];

    for (const [platform, cleanDescription, judgeImage, judgeVideo] of cases) {
      await runVerify(platform, `https://example.test/${platform}`, expected);
      expect(vi.mocked(verifyViaOg)).toHaveBeenLastCalledWith(
        `https://example.test/${platform}`,
        expected,
        { cleanDescription, judgeImage, judgeVideo },
      );
    }

    expect(vi.mocked(verifyViaOg)).toHaveBeenCalledTimes(cases.length);
  });

  it.each([
    ['x', { ...expected }, true],
    ['pixiv', { ...expected }, true],
    ['tiktok', { ...expected }, true],
    ['threads', { ...expected, hasImages: true }, false],
  ] as const)('preserves forced DOM fallback policy for %s', async (platform, expectation, withWarning) => {
    vi.useFakeTimers();
    vi.mocked(verifyViaOg).mockResolvedValueOnce({
      verified: true,
      issues: withWarning
        ? [{ kind: 'caption-missing', message: 'warning', severity: 'warn' }]
        : [],
    });
    const create = vi.fn(async () => ({ id: 42 }));
    const sendMessage = vi.fn(async () => ({
      type: 'VERIFY_POST_DOM_RESULT',
      ogDescription: 'hello',
      bodyExcerpt: 'hello',
      ogImage: '',
      hasImage: true,
    }));
    const remove = vi.fn(async () => undefined);
    vi.stubGlobal('browser', { tabs: { create, sendMessage, remove } });

    const pending = runVerify(platform, `https://example.test/${platform}`, expectation);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ verified: true });
    expect(create).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(42);
  });

  // tutti-issues#162: the tab opened for the check never showed anything.
  const blankPage = { ogDescription: '', ogImage: '', hasImage: false, hasVideo: false, bodyExcerpt: ' \n' };
  const loadedPage = {
    ...blankPage,
    bodyExcerpt: 'hello world',
    ogImage: 'https://pbs.twimg.com/profile_images/1/a.jpg',
  };
  const profileImage = 'https://pbs.twimg.com/profile_images/1/a.jpg';
  it.each([
    ['a page that stayed blank', 'caption-missing', [blankPage], true, 'verify-error'],
    ['a blank page with only an image tag', 'caption-missing',
      [{ ...blankPage, ogImage: profileImage }], true, 'verify-error'],
    ['a blank page after a first check that missed the image', 'image-missing',
      [blankPage], false, 'image-missing'],
    ['a loaded page without the image', 'caption-missing', [loadedPage], false, 'image-missing'],
    ['a page that loads late', 'caption-missing', [blankPage, loadedPage], false, 'image-missing'],
    ['a page that goes blank later', 'caption-missing', [loadedPage, blankPage], false, 'image-missing'],
  ] as const)('judges %s', async (_label, firstIssue, pages, success, issue) => {
    vi.useFakeTimers();
    vi.mocked(verifyViaOg).mockResolvedValueOnce({
      verified: true,
      issues: [{ kind: firstIssue, message: 'missing', severity: 'error' }],
    });
    let answers = 0;
    const remove = vi.fn(async () => undefined);
    vi.stubGlobal('browser', { tabs: {
      create: vi.fn(async () => ({ id: 42 })),
      sendMessage: vi.fn(async () => ({
        type: 'VERIFY_POST_DOM_RESULT', ...pages[Math.min(answers++, pages.length - 1)],
      })),
      remove,
    } });
    const url = 'https://x.com/mock/status/1';
    const result: PostResultMessage = {
      type: 'POST_RESULT', platform: 'x', success: true, confirmed: true, url,
    };

    const pending = attachVerifyResult(
      result, 'x', url, ['hello world'], 'hello world',
      [{ name: 'a.png', type: 'image/png', data: 'AA==' }],
    );
    await vi.runAllTimersAsync();
    await pending;

    expect(downgradeHardVerifyFailures(result)).toMatchObject({ success, url });
    expect(result.verify?.issues.map(({ kind }) => kind)).toContain(issue);
    expect(remove).toHaveBeenCalledWith(42);
  });

  it('passes TikTok hydrated JSON video evidence to the OG verifier', async () => {
    vi.mocked(verifyViaOg).mockImplementationOnce(async (url, expectation, options) => {
      const hasVideo = options?.judgeVideo?.(
        '<script>{"playAddr":"https://cdn.example/video.mp4"}</script>',
        url,
      );
      return {
        verified: true,
        issues: hasVideo || !expectation.hasVideo
          ? []
          : [{ kind: 'video-missing', message: 'missing', severity: 'error' }],
      };
    });

    await expect(runVerify(
      'tiktok',
      'https://www.tiktok.com/@tester/video/1234567890',
      { ...expected, hasVideo: true },
    )).resolves.toMatchObject({ verified: true, issues: [] });
    expect(vi.mocked(verifyViaOg)).toHaveBeenCalledWith(
      'https://www.tiktok.com/@tester/video/1234567890',
      { ...expected, hasVideo: true },
      expect.objectContaining({ judgeVideo: judgeTikTokVideo }),
    );
  });
});
