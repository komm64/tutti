import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  postThreadViaApi as postBlueskyThreadApi,
  postThreadViaSession as postBlueskyThreadSessionApi,
  postViaApi as postBlueskyApi,
  postViaSession as postBlueskySessionApi,
} from '../api/bluesky';
import { postViaApi as postMastodonApi } from '../api/mastodon';
import { postViaApi as postMisskeyApi } from '../api/misskey';
import { getLastSeenUsers } from '../storage/platform-users';
import { getApiCredentials } from '../utils/api-credentials';
import { waitForWebActionPacing } from '../utils/web-action-pacing';
import {
  backgroundPlatformStrategies,
  resolveCredentialBackedApiPlatforms,
  tryApiPath,
  tryApiThreadPath,
} from './platform-strategies';

vi.mock('../api/bluesky', () => ({
  postThreadViaApi: vi.fn(async () => ({ success: true, postUrl: 'https://bsky.app/profile/alice/post/thread-api' })),
  postThreadViaSession: vi.fn(async () => ({ success: true, postUrl: 'https://bsky.app/profile/alice/post/thread-session' })),
  postViaApi: vi.fn(async () => ({ success: true, postUrl: 'https://bsky.app/profile/alice/post/abc' })),
  postViaSession: vi.fn(async () => ({ success: true, postUrl: 'https://bsky.app/profile/alice/post/session-abc' })),
}));

vi.mock('../api/mastodon', () => ({
  postViaApi: vi.fn(async () => ({ success: true })),
}));

vi.mock('../api/misskey', () => ({
  postViaApi: vi.fn(async () => ({ success: true })),
}));

vi.mock('../storage/platform-users', () => ({
  getLastSeenUsers: vi.fn(async () => ({})),
}));

function makeJwt(expSeconds: number): string {
  const enc = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${enc({ alg: 'none' })}.${enc({ exp: expSeconds })}.sig`;
}
const VALID_JWT = makeJwt(Math.floor(Date.now() / 1000) + 3600);
const EXPIRED_JWT = makeJwt(Math.floor(Date.now() / 1000) - 60);

vi.mock('../utils/api-credentials', () => ({
  getApiCredentials: vi.fn(),
}));

vi.mock('../utils/web-action-pacing', () => ({
  waitForWebActionPacing: vi.fn(async () => 0),
}));

describe('tryApiPath', () => {
  const getCreds = vi.mocked(getApiCredentials);
  const postBluesky = vi.mocked(postBlueskyApi);
  const postBlueskySession = vi.mocked(postBlueskySessionApi);
  const postBlueskyThread = vi.mocked(postBlueskyThreadApi);
  const postBlueskyThreadSession = vi.mocked(postBlueskyThreadSessionApi);
  const postMastodon = vi.mocked(postMastodonApi);
  const waitForActionPacing = vi.mocked(waitForWebActionPacing);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getLastSeenUsers).mockResolvedValue({ bluesky: '@alice.test' });
    getCreds.mockResolvedValue({
      bluesky: { identifier: 'alice.test', appPassword: 'xxxx-xxxx-xxxx-xxxx' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('derives API support from strategy membership', () => {
    expect(Object.entries(backgroundPlatformStrategies)
      .filter(([, strategy]) => strategy.apiPost)
      .map(([platform]) => platform)).toEqual(['bluesky', 'mastodon', 'misskey']);
    expect(Object.entries(backgroundPlatformStrategies)
      .filter(([, strategy]) => strategy.apiThreadPost)
      .map(([platform]) => platform)).toEqual(['bluesky']);
  });

  it('returns no-credentials without credential lookup when no API strategy is registered', async () => {
    expect(await tryApiPath('x', 'hello')).toBe('no-credentials');
    expect(getCreds).not.toHaveBeenCalled();
  });

  it('classifies only platforms with saved credentials into the API scheduler lane', async () => {
    expect(await resolveCredentialBackedApiPlatforms([
      'x',
      'bluesky',
      'mastodon',
      'misskey',
    ])).toEqual(['bluesky']);
  });

  it('hands the cancel signal to every API client', async () => {
    const { signal } = new AbortController();
    const creds = { instance: 'https://social.example', accessToken: 'token' };
    getCreds.mockResolvedValue({
      bluesky: { identifier: 'alice.test', appPassword: 'xxxx-xxxx-xxxx-xxxx' },
      mastodon: creds,
      misskey: creds,
    });
    for (const platform of ['bluesky', 'mastodon', 'misskey'] as const) {
      await tryApiPath(platform, 'hello', undefined, undefined, undefined, undefined, signal);
    }
    await tryApiThreadPath('bluesky', ['one', 'two'], undefined, signal);

    getCreds.mockResolvedValue({});
    vi.stubGlobal('browser', { tabs: {
      query: async () => [{ id: 42, url: 'https://bsky.app/' }],
      sendMessage: async () => ({
        type: 'BLUESKY_SESSION_RESULT',
        accessJwt: VALID_JWT,
        did: 'did:plc:alice',
        handle: 'alice.test',
      }),
    } });
    await tryApiPath('bluesky', 'hello', undefined, undefined, undefined, undefined, signal);
    await tryApiThreadPath('bluesky', ['one', 'two'], undefined, signal);

    for (const client of [
      postBluesky,
      postMastodon,
      vi.mocked(postMisskeyApi),
      postBlueskyThread,
      postBlueskySession,
      postBlueskyThreadSession,
    ]) {
      expect(client).toHaveBeenCalledOnce();
      expect(client.mock.calls[0]?.[1].signal).toBe(signal);
    }
  });

  it('uses the Bluesky API path for video attachments', async () => {
    const result = await tryApiPath('bluesky', 'hello', [{
      name: 'clip.mp4',
      type: 'video/mp4',
      data: 'AA==',
      durationS: 1,
    }]);

    expect(result).toMatchObject({ success: true });
    expect(waitForActionPacing).toHaveBeenCalledWith('submit');
    expect(waitForActionPacing.mock.invocationCallOrder[0]).toBeLessThan(
      postBluesky.mock.invocationCallOrder[0]!,
    );
    expect(postBluesky).toHaveBeenCalledWith(
      { identifier: 'alice.test', appPassword: 'xxxx-xxxx-xxxx-xxxx' },
      {
        text: 'hello',
        images: [{
          name: 'clip.mp4',
          type: 'video/mp4',
          data: 'AA==',
          durationS: 1,
        }],
      },
    );
  });

  it('keeps the Bluesky API path for image attachments', async () => {
    const result = await tryApiPath('bluesky', 'hello', [{
      name: 'photo.png',
      type: 'image/png',
      data: 'AA==',
    }]);

    expect(result).toMatchObject({ success: true });
    expect(postBluesky).toHaveBeenCalledOnce();
  });

  it('uses an open Bluesky web session when API credentials are not saved', async () => {
    getCreds.mockResolvedValue({});
    const query = vi.fn(async () => [{ id: 42, url: 'https://bsky.app/profile/alice.test' }]);
    const sendMessage = vi.fn(async () => ({
      type: 'BLUESKY_SESSION_RESULT',
      accessJwt: VALID_JWT,
      did: 'did:plc:alice',
      handle: 'alice.test',
      pdsHost: 'https://bsky.social',
    }));
    vi.stubGlobal('browser', { tabs: { query, sendMessage } });

    const result = await tryApiPath('bluesky', 'hello', [{
      name: 'clip.mp4',
      type: 'video/mp4',
      data: 'AA==',
      durationS: 1,
    }]);

    expect(result).toMatchObject({ success: true });
    expect(postBluesky).not.toHaveBeenCalled();
    expect(postBlueskySession).toHaveBeenCalledWith(
      {
        accessJwt: VALID_JWT,
        did: 'did:plc:alice',
        handle: 'alice.test',
        pdsHost: 'https://bsky.social',
      },
      {
        text: 'hello',
        images: [{
          name: 'clip.mp4',
          type: 'video/mp4',
          data: 'AA==',
          durationS: 1,
        }],
      },
    );
  });

  it('posts all Bluesky chunks through one credential-backed API thread call', async () => {
    const result = await tryApiThreadPath(
      'bluesky',
      ['first', 'second'],
      [{ name: 'photo.png', type: 'image/png', data: 'AA==' }],
    );

    expect(result).toMatchObject({ success: true });
    expect(postBlueskyThread).toHaveBeenCalledWith(
      { identifier: 'alice.test', appPassword: 'xxxx-xxxx-xxxx-xxxx' },
      {
        chunks: ['first', 'second'],
        images: [{ name: 'photo.png', type: 'image/png', data: 'AA==' }],
      },
    );
  });

  it('uses a borrowed Bluesky session for API threads without saved credentials', async () => {
    getCreds.mockResolvedValue({});
    vi.stubGlobal('browser', {
      tabs: {
        query: vi.fn(async () => [{ id: 42, url: 'https://bsky.app/profile/alice.test' }]),
        sendMessage: vi.fn(async () => ({
          type: 'BLUESKY_SESSION_RESULT',
          accessJwt: VALID_JWT,
          did: 'did:plc:alice',
          handle: 'alice.test',
        })),
      },
    });

    const result = await tryApiThreadPath('bluesky', ['first', 'second']);

    expect(result).toMatchObject({ success: true });
    expect(postBlueskyThreadSession).toHaveBeenCalledWith(
      {
        accessJwt: VALID_JWT,
        did: 'did:plc:alice',
        handle: 'alice.test',
      },
      { chunks: ['first', 'second'], images: undefined },
    );
  });

  describe('borrowed Bluesky session guards', () => {
    const lastSeen = vi.mocked(getLastSeenUsers);
    const stubSession = (accessJwt: string, handle = 'alice.test') => {
      vi.stubGlobal('browser', {
        tabs: {
          query: vi.fn(async () => [{ id: 42, url: 'https://bsky.app/' }]),
          sendMessage: vi.fn(async () => ({
            type: 'BLUESKY_SESSION_RESULT', accessJwt, did: 'did:plc:alice', handle,
          })),
        },
      });
    };

    beforeEach(() => {
      getCreds.mockResolvedValue({});
      lastSeen.mockResolvedValue({ bluesky: '@alice.test' });
    });

    it.each([undefined, '', '   ', '@'])('does not ask a tab for a session without an expected handle (%s)', async (handle) => {
      lastSeen.mockResolvedValue({ bluesky: handle });
      stubSession(VALID_JWT);
      expect(await tryApiPath('bluesky', 'hello')).toBe('no-credentials');
      expect(await tryApiThreadPath('bluesky', ['a', 'b'])).toBe('no-credentials');
      expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
      expect(postBlueskySession).not.toHaveBeenCalled();
      expect(postBlueskyThreadSession).not.toHaveBeenCalled();
    });

    it('uses the session when it matches the expected account', async () => {
      lastSeen.mockResolvedValue({ bluesky: '@Alice.test' });
      stubSession(VALID_JWT);
      expect(await tryApiPath('bluesky', 'hello')).toMatchObject({ success: true });
      expect(postBlueskySession).toHaveBeenCalledOnce();
    });

    it('skips a session for a different account so the DOM path runs', async () => {
      lastSeen.mockResolvedValue({ bluesky: '@bob.test' });
      stubSession(VALID_JWT);
      expect(await tryApiPath('bluesky', 'hello')).toBe('no-credentials');
      expect(await tryApiThreadPath('bluesky', ['a', 'b'])).toBe('no-credentials');
      expect(postBlueskySession).not.toHaveBeenCalled();
      expect(postBlueskyThreadSession).not.toHaveBeenCalled();
    });

    it('skips an expired session token', async () => {
      stubSession(EXPIRED_JWT);
      expect(await tryApiPath('bluesky', 'hello')).toBe('no-credentials');
      expect(postBlueskySession).not.toHaveBeenCalled();
    });

    it('falls back to the DOM path when the server rejects the session token', async () => {
      stubSession(VALID_JWT);
      postBlueskySession.mockResolvedValueOnce({
        success: false,
        error: 'createRecord 400: {"error":"ExpiredToken"}',
      });
      expect(await tryApiPath('bluesky', 'hello')).toBe('no-credentials');
    });

    it.each([
      'createRecord 429: {"error":"RateLimitExceeded","message":"401 InvalidToken"}',
      'createRecord 401: {"error":"AccountTakedown"}',
    ])('does not fall back to the DOM path after %s', async (error) => {
      stubSession(VALID_JWT);
      postBlueskySession.mockResolvedValueOnce({ success: false, error });
      expect(await tryApiPath('bluesky', 'hello')).toMatchObject({ success: false, error });
    });

    it('keeps uncertain results instead of falling back', async () => {
      stubSession(VALID_JWT);
      postBlueskySession.mockResolvedValueOnce({ success: false, uncertain: true, error: 'network' });
      expect(await tryApiPath('bluesky', 'hello')).toMatchObject({ uncertain: true });
    });
  });

  it('passes Mastodon continuation reply ids to the API client', async () => {
    getCreds.mockResolvedValue({
      mastodon: { instance: 'https://mastodon.social', accessToken: 'token' },
    });

    const result = await tryApiPath(
      'mastodon',
      'second chunk',
      undefined,
      undefined,
      undefined,
      'https://mastodon.social/@alice/1234567890',
    );

    expect(result).toMatchObject({ success: true });
    expect(postMastodon).toHaveBeenCalledWith(
      { instance: 'https://mastodon.social', accessToken: 'token' },
      expect.objectContaining({
        text: 'second chunk',
        replyToId: '1234567890',
      }),
    );
  });
});
