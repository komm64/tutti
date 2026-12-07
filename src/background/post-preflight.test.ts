import { describe, expect, it, vi } from 'vitest';
import { runPostPreflight } from './post-preflight';

const DEFAULT_SETTINGS = {
  mastodonInstance: 'https://mastodon.social',
  misskeyInstance: 'https://misskey.io',
};

describe('post-preflight', () => {
  it('blocks media-only platforms before opening tabs when no media is attached', async () => {
    const result = await runPostPreflight({
      platforms: ['bluesky', 'tiktok', 'instagram'],
      text: 'hello world',
      autoPost: true,
      settings: DEFAULT_SETTINGS,
    });

    expect(result.runnablePlatforms).toEqual(['bluesky']);
    expect(result.blockedResults).toHaveLength(2);
    expect(result.blockedResults.map((r) => r.platform)).toEqual(['tiktok', 'instagram']);
    expect(result.blockedResults.every((r) => r.flow?.failedStep === 'preflight:media-required')).toBe(true);
    expect(result.blockedResults.every((r) => r.flow?.submitReached === false)).toBe(true);
  });

  it('blocks video-incompatible platforms before video conversion starts', async () => {
    const result = await runPostPreflight({
      platforms: ['bluesky', 'pixiv'],
      text: 'clip',
      images: [{ name: 'clip.mp4', type: 'video/mp4', data: 'AA==' }],
      autoPost: true,
      settings: DEFAULT_SETTINGS,
    });

    expect(result.runnablePlatforms).toEqual(['bluesky']);
    expect(result.blockedResults).toHaveLength(1);
    expect(result.blockedResults[0]).toMatchObject({
      platform: 'pixiv',
      success: false,
      userAction: 'fix-media',
      flow: { failedStep: 'preflight:media-compatibility' },
    });
  });

  it('blocks custom Mastodon/Misskey instances when host permission is missing', async () => {
    const hasOriginPermission = vi.fn(async (origin: string) => origin === 'https://misskey.example');
    const result = await runPostPreflight(
      {
        platforms: ['mastodon', 'misskey'],
        text: 'hello fediverse',
        autoPost: true,
        settings: {
          mastodonInstance: 'https://mstdn.example',
          misskeyInstance: 'https://misskey.example',
        },
      },
      { hasOriginPermission },
    );

    expect(hasOriginPermission).toHaveBeenCalledWith('https://mstdn.example');
    expect(hasOriginPermission).toHaveBeenCalledWith('https://misskey.example');
    expect(result.runnablePlatforms).toEqual(['misskey']);
    expect(result.blockedResults).toHaveLength(1);
    expect(result.blockedResults[0]).toMatchObject({
      platform: 'mastodon',
      success: false,
      flow: { failedStep: 'preflight:host-permission' },
    });
  });
});
