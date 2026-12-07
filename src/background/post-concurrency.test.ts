import { describe, expect, it } from 'vitest';
import {
  buildPostExecutionPlan,
  needsForegroundPreview,
  needsForegroundRealPost,
  resolvePostConcurrency,
} from './post-concurrency';

describe('post execution plan', () => {
  it('splits real posts into API, foreground DOM, and background DOM lanes', () => {
    const platforms = [
      'x',
      'bluesky',
      'threads',
      'mastodon',
      'misskey',
      'instagram',
    ] as const;
    expect(buildPostExecutionPlan(platforms, true, {
      apiPlatforms: ['bluesky', 'mastodon'],
    }).lanes).toEqual([
      {
        id: 'api',
        platforms: ['bluesky', 'mastodon'],
        concurrency: 3,
        forceForeground: false,
        transportPolicy: 'api-only',
      },
      {
        id: 'foreground',
        platforms: ['x', 'threads', 'instagram'],
        concurrency: 1,
        forceForeground: true,
      },
      {
        id: 'background',
        platforms: ['misskey'],
        concurrency: 2,
        forceForeground: false,
        forceBackground: true,
      },
    ]);
    expect(needsForegroundRealPost('x')).toBe(true);
    expect(needsForegroundRealPost('misskey')).toBe(false);
    expect(needsForegroundRealPost('threads')).toBe(true);
    expect(needsForegroundRealPost('instagram')).toBe(true);
  });

  it('keeps low-risk preview flows in the background pool', () => {
    expect(resolvePostConcurrency(['bluesky', 'threads', 'mastodon', 'misskey'], false)).toBe(2);
    expect(buildPostExecutionPlan(['bluesky', 'threads', 'mastodon', 'misskey'], false).lanes).toEqual([{
      id: 'background',
      platforms: ['bluesky', 'threads', 'mastodon', 'misskey'],
      concurrency: 2,
      forceForeground: false,
    }]);
  });

  it('runs mixed preview selections as foreground plus background lanes', () => {
    expect(resolvePostConcurrency(['x', 'bluesky', 'threads', 'mastodon'], false)).toBe(3);
    expect(buildPostExecutionPlan(['x', 'bluesky', 'threads', 'mastodon'], false).lanes).toEqual([
      {
        id: 'foreground',
        platforms: ['x'],
        concurrency: 1,
        forceForeground: true,
      },
      {
        id: 'background',
        platforms: ['bluesky', 'threads', 'mastodon'],
        concurrency: 2,
        forceForeground: false,
      },
    ]);
  });

  it('keeps high-risk preview platforms in the foreground lane', () => {
    expect(needsForegroundPreview('x')).toBe(true);
    expect(needsForegroundPreview('tumblr')).toBe(true);
    expect(needsForegroundPreview('instagram')).toBe(true);
    expect(needsForegroundPreview('bluesky')).toBe(false);
    expect(resolvePostConcurrency(['tiktok', 'youtube'], false)).toBe(1);
  });

  it('serializes video previews in the foreground lane', () => {
    expect(needsForegroundPreview('x', { hasVideo: true })).toBe(false);
    expect(needsForegroundPreview('tumblr', { hasVideo: true })).toBe(false);
    expect(needsForegroundPreview('instagram', { hasVideo: true })).toBe(true);
    expect(buildPostExecutionPlan(['x', 'bluesky', 'tumblr', 'instagram'], false, { hasVideo: true }).lanes)
      .toEqual([
        {
          id: 'foreground',
          platforms: ['x', 'bluesky', 'tumblr', 'instagram'],
          concurrency: 1,
          forceForeground: true,
        },
      ]);
    expect(resolvePostConcurrency(['x', 'bluesky', 'tumblr', 'instagram'], false, { hasVideo: true })).toBe(1);
  });

  it('serializes video DOM real posts in the foreground lane while keeping API lane parallel (tutti-issues#139)', () => {
    const platforms = ['x', 'bluesky', 'threads', 'mastodon', 'misskey', 'tiktok'] as const;
    expect(buildPostExecutionPlan(platforms, true, {
      hasVideo: true,
      apiPlatforms: ['mastodon'],
    }).lanes).toEqual([
      {
        id: 'api',
        platforms: ['mastodon'],
        concurrency: 3,
        forceForeground: false,
        transportPolicy: 'api-only',
      },
      {
        id: 'foreground',
        platforms: ['x', 'bluesky', 'threads', 'misskey', 'tiktok'],
        concurrency: 1,
        forceForeground: true,
      },
    ]);
  });

  it('serializes image-bearing background DOM real posts to avoid upload throttling', () => {
    const plan = buildPostExecutionPlan(['bluesky', 'misskey', 'mastodon'], true, {
      hasImages: true,
      apiPlatforms: ['bluesky'],
    });
    expect(plan.lanes).toEqual([
      {
        id: 'api',
        platforms: ['bluesky'],
        concurrency: 3,
        forceForeground: false,
        transportPolicy: 'api-only',
      },
      {
        id: 'background',
        platforms: ['misskey', 'mastodon'],
        concurrency: 1,
        forceForeground: false,
        forceBackground: true,
      },
    ]);
  });
});
