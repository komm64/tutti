// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { hashCaptureText } from './post-capture-record';
import { findTikTokPostUrl, isTikTokContentListUrl } from './tiktok-post-receipt';

const UPLOAD = 'https://www.tiktok.com/tiktokstudio/upload';
const CONTENT = 'https://www.tiktok.com/tiktokstudio/content';
const POST = 'https://www.tiktok.com/@example/video/7300000000000000000';

function record(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    url: POST,
    capturedAt: Date.now(),
    textHash: hashCaptureText('hello'),
    ...overrides,
  });
}

describe('findTikTokPostUrl', () => {
  it('uses the page URL after a redirect to the post', () => {
    expect(findTikTokPostUrl(POST, null, 'hello')).toBe(POST);
  });

  it('uses the captured URL while still on a Studio page', () => {
    expect(findTikTokPostUrl(UPLOAD, record(), 'hello')).toBe(POST);
    expect(findTikTokPostUrl(CONTENT, record(), 'hello')).toBe(POST);
  });

  it('never returns the content list as the post URL', () => {
    expect(findTikTokPostUrl(CONTENT, null, 'hello')).toBeUndefined();
    expect(findTikTokPostUrl(UPLOAD, record({ url: CONTENT }), 'hello')).toBeUndefined();
  });

  it('ignores records that are stale, for another text, or without a URL', () => {
    expect(findTikTokPostUrl(UPLOAD, record({ capturedAt: Date.now() - 121_000 }), 'hello')).toBeUndefined();
    expect(findTikTokPostUrl(UPLOAD, record(), 'other')).toBeUndefined();
    expect(findTikTokPostUrl(UPLOAD, record({ url: undefined }), 'hello')).toBeUndefined();
    expect(findTikTokPostUrl(UPLOAD, 'not json', 'hello')).toBeUndefined();
  });
});

describe('isTikTokContentListUrl', () => {
  it('matches only the Studio content list', () => {
    expect(isTikTokContentListUrl(CONTENT)).toBe(true);
    expect(isTikTokContentListUrl(UPLOAD)).toBe(false);
    expect(isTikTokContentListUrl(POST)).toBe(false);
  });
});
