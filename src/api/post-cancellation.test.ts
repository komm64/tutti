import { afterEach, describe, expect, it, vi } from 'vitest';
import { postThreadViaSession, postViaSession } from './bluesky';
import { postViaApi as postMastodon } from './mastodon';
import { postViaApi as postMisskey } from './misskey';
import type { ApiPostInput } from './types';

const creds = { instance: 'https://social.example', accessToken: 'token' };
const session = { accessJwt: 'a.b.c', did: 'did:plc:alice', handle: 'alice.test' };
const images = [{ name: 'a.png', type: 'image/png', data: 'AA==' }];
const CREATES_POST = /createRecord|\/api\/v1\/statuses|\/api\/notes\/create/;

function stubFetch(onRequest: (url: string) => void) {
  const fetchSpy = vi.fn(async (url: string) => {
    onRequest(url);
    return new Response(JSON.stringify({
      id: '1',
      blob: { $type: 'blob' },
      uri: 'at://did:plc:alice/app.bsky.feed.post/3abc',
      cid: 'cid',
    }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchSpy);
  return () => fetchSpy.mock.calls.filter(([url]) => CREATES_POST.test(String(url))).length;
}

describe('API posting after the request was cancelled', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['bluesky', (input: ApiPostInput) => postViaSession(session, input)],
    ['mastodon', (input: ApiPostInput) => postMastodon(creds, input)],
    ['misskey', (input: ApiPostInput) => postMisskey(creds, input)],
  ])('%s does not create the post when the upload ends too late', async (_name, post) => {
    const cancellation = new AbortController();
    const created = stubFetch(() => cancellation.abort(new Error('too late')));

    const result = await post({ text: 'hello', images, signal: cancellation.signal });

    expect(result).toEqual({ success: false, uncertain: undefined, error: 'too late' });
    expect(created()).toBe(0);
  });

  it('stops a Bluesky thread and keeps it uncertain after the first part', async () => {
    const cancellation = new AbortController();
    const created = stubFetch((url) => {
      if (CREATES_POST.test(url)) cancellation.abort(new Error('too late'));
    });

    const result = await postThreadViaSession(session, {
      chunks: ['one', 'two'],
      signal: cancellation.signal,
    });

    expect(result).toMatchObject({ success: false, uncertain: true });
    expect(created()).toBe(1);
  });
});
