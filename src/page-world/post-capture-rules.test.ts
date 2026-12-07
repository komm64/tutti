import { describe, expect, it, vi } from 'vitest';
import instagramFixture from '../fixtures/post-capture/instagram-configure.json';
import mastodonFixture from '../fixtures/post-capture/mastodon-status.json';
import threadsFixture from '../fixtures/post-capture/threads-create.json';
import tumblrFixture from '../fixtures/post-capture/tumblr-create.json';
import xFixture from '../fixtures/post-capture/x-create-tweet.json';
import type { ObservedNetworkRequest } from './network-observer';
import {
  POST_CAPTURE_RULES,
  createPagePostCaptureRules,
  type PostCapturePendingState,
} from './post-capture-rules';

const FIXTURES = [
  {
    platform: 'instagram',
    host: 'www.instagram.com',
    origin: 'https://www.instagram.com',
    fixture: instagramFixture,
    pending: { caption: 'fallback caption' },
  },
  {
    platform: 'mastodon',
    host: 'mastodon.social',
    origin: 'https://mastodon.social',
    fixture: mastodonFixture,
    pending: { textHash: 'mastodon-hash' },
  },
  {
    platform: 'tumblr',
    host: 'www.tumblr.com',
    origin: 'https://www.tumblr.com',
    fixture: tumblrFixture,
    pending: { textHash: 'tumblr-hash', blogName: 'fixture' },
  },
  {
    platform: 'threads',
    host: 'www.threads.com',
    origin: 'https://www.threads.com',
    fixture: threadsFixture,
    pending: { textHash: 'threads-hash', username: 'fixture' },
  },
  {
    platform: 'x',
    host: 'x.com',
    origin: 'https://x.com',
    fixture: xFixture,
    pending: {},
  },
] as const;

describe('page-world post capture rules', () => {
  it('defines exactly one pure rule per capture platform', () => {
    expect(POST_CAPTURE_RULES.map(({ id }) => id)).toEqual([
      'instagram',
      'mastodon',
      'tumblr',
      'threads',
      'x',
      'bluesky',
      'misskey',
      'tiktok',
      'pixiv',
    ]);
    expect(new Set(POST_CAPTURE_RULES.map(({ id }) => id)).size)
      .toBe(POST_CAPTURE_RULES.length);
  });

  for (const testCase of FIXTURES) {
    it.each(['fetch', 'xhr'] as const)(
      `matches and captures the ${testCase.platform} fixture over %s`,
      (transport) => {
        const captured = vi.fn();
        const rules = createPagePostCaptureRules({
          host: testCase.host,
          origin: testCase.origin,
          readPending: () => testCase.pending as PostCapturePendingState,
          onCaptured: captured,
        });

        expect(rules).toHaveLength(1);
        const request = {
          transport,
          url: testCase.fixture.request.url,
          method: testCase.fixture.request.method,
          body: 'body' in testCase.fixture.request
            ? testCase.fixture.request.body
            : undefined,
        } satisfies ObservedNetworkRequest;
        const preparation = rules[0]!.prepare(request);
        expect(preparation).not.toBeNull();
        rules[0]!.capture(
          testCase.fixture.response,
          request,
          preparation!.context,
        );

        expect(captured).toHaveBeenCalledWith({
          platform: testCase.platform,
          record: expect.objectContaining(testCase.fixture.expected),
        });
      },
    );
  }

  it('repairs an empty Instagram caption without changing a populated one', () => {
    const rule = createRule('www.instagram.com', 'https://www.instagram.com', {
      caption: 'fallback caption',
    });
    const emptyCaption = request(
      instagramFixture.request.url,
      'upload_id=1&caption=',
    );
    const existingCaption = request(
      instagramFixture.request.url,
      'upload_id=1&caption=already%20there',
    );

    expect(rule.prepare(emptyCaption)?.body).toContain('caption=fallback%20caption');
    expect(rule.prepare(existingCaption)).not.toHaveProperty('body');
  });

  it('rejects non-post and read-only Threads traffic', () => {
    const rule = createRule('www.threads.com', 'https://www.threads.com', {
      textHash: 'hash',
      username: 'fixture',
    });

    expect(rule.prepare({
      ...request(threadsFixture.request.url, threadsFixture.request.body),
      method: 'GET',
    })).toBeNull();
    expect(rule.prepare(request(
      threadsFixture.request.url,
      'operation=timeline_feed&query=viewer',
    ))).toBeNull();
  });

  it('does not capture Threads responses without pending Tutti state', () => {
    const captured = vi.fn();
    const [rule] = createPagePostCaptureRules({
      host: 'www.threads.com',
      origin: 'https://www.threads.com',
      readPending: () => ({}),
      onCaptured: captured,
    });
    const observed = request(threadsFixture.request.url, threadsFixture.request.body);
    const preparation = rule!.prepare(observed);

    rule!.capture(threadsFixture.response, observed, preparation!.context);

    expect(captured).not.toHaveBeenCalled();
  });

  it('keeps rules isolated to their supported host', () => {
    expect(createPagePostCaptureRules({
      host: 'www.youtube.com',
      origin: 'https://www.youtube.com',
      readPending: () => ({}),
      onCaptured: vi.fn(),
    })).toEqual([]);
  });

  it('captures Bluesky createRecord responses directly', () => {
    const captured = vi.fn();
    const rules = createPagePostCaptureRules({
      host: 'bsky.app',
      origin: 'https://bsky.app',
      readPending: () => ({ username: '@ren.bsky.social', textHash: 'bsky-hash' }),
      onCaptured: captured,
    });
    expect(rules).toHaveLength(1);
    const req = request(
      'https://bsky.social/xrpc/com.atproto.repo.createRecord',
      JSON.stringify({ collection: 'app.bsky.feed.post', record: { text: 'hi' } }),
    );
    const prep = rules[0]!.prepare(req);
    expect(prep).not.toBeNull();
    rules[0]!.capture(
      { uri: 'at://did:plc:abc123/app.bsky.feed.post/3kxyz999', cid: 'bafy' },
      req,
      prep!.context,
    );
    expect(captured).toHaveBeenCalledWith({
      platform: 'bluesky',
      record: expect.objectContaining({
        url: 'https://bsky.app/profile/ren.bsky.social/post/3kxyz999',
        id: '3kxyz999',
        textHash: 'bsky-hash',
      }),
    });
  });

  it('captures Misskey and custom Fediverse instance post responses', () => {
    const captured = vi.fn();
    const rules = createPagePostCaptureRules({
      host: 'fediverse.example',
      origin: 'https://fediverse.example',
      readPending: () => ({ textHash: 'fedi-hash' }),
      onCaptured: captured,
    });
    const misskeyRule = rules.find((r) => r.id === 'misskey');
    const mastodonRule = rules.find((r) => r.id === 'mastodon');
    expect(misskeyRule).toBeDefined();
    expect(mastodonRule).toBeDefined();

    const mkReq = request('https://fediverse.example/api/notes/create', '{"text":"hi"}');
    const mkPrep = misskeyRule!.prepare(mkReq);
    expect(mkPrep).not.toBeNull();
    expect(mastodonRule!.prepare(mkReq)).toBeNull();
    misskeyRule!.capture(
      { createdNote: { id: '9zxy123456' } },
      mkReq,
      mkPrep!.context,
    );
    expect(captured).toHaveBeenCalledWith({
      platform: 'misskey',
      record: expect.objectContaining({
        url: 'https://fediverse.example/notes/9zxy123456',
        id: '9zxy123456',
      }),
    });
  });

  it('captures TikTok and Pixiv post creation responses', () => {
    const tiktokCaptured = vi.fn();
    const [tiktokRule] = createPagePostCaptureRules({
      host: 'www.tiktok.com',
      origin: 'https://www.tiktok.com',
      readPending: () => ({ username: '@ren.fujimoto4', textHash: 'tt-hash' }),
      onCaptured: tiktokCaptured,
    });
    const ttReq = request('https://www.tiktok.com/api/v1/web/project/post/', '{}');
    const ttPrep = tiktokRule!.prepare(ttReq);
    expect(ttPrep).not.toBeNull();
    tiktokRule!.capture(
      { item_id: '7716183051528604949' },
      ttReq,
      ttPrep!.context,
    );
    expect(tiktokCaptured).toHaveBeenCalledWith({
      platform: 'tiktok',
      record: expect.objectContaining({
        url: 'https://www.tiktok.com/@ren.fujimoto4/video/7716183051528604949',
        id: '7716183051528604949',
      }),
    });

    const pixivCaptured = vi.fn();
    const [pixivRule] = createPagePostCaptureRules({
      host: 'www.pixiv.net',
      origin: 'https://www.pixiv.net',
      readPending: () => ({ textHash: 'px-hash' }),
      onCaptured: pixivCaptured,
    });
    const pxReq = request('https://www.pixiv.net/ajax/work/add', '{}');
    const pxPrep = pixivRule!.prepare(pxReq);
    expect(pxPrep).not.toBeNull();
    pixivRule!.capture({ body: { illust_id: '123456789' } }, pxReq, pxPrep!.context);
    expect(pixivCaptured).toHaveBeenCalledWith({
      platform: 'pixiv',
      record: expect.objectContaining({
        url: 'https://www.pixiv.net/artworks/123456789',
        id: '123456789',
      }),
    });
  });
});

function createRule(
  host: string,
  origin: string,
  pending: PostCapturePendingState,
) {
  return createPagePostCaptureRules({
    host,
    origin,
    readPending: () => pending,
    onCaptured: vi.fn(),
  })[0]!;
}

function request(url: string, body?: unknown): ObservedNetworkRequest {
  return {
    transport: 'fetch',
    url,
    method: 'POST',
    body,
  };
}
