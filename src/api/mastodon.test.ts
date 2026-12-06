/**
 * Mastodon API client の post body 構築 unit test (v0.4.87 の alt / CW / visibility が
 * 正しく FormData / JSON body に反映されるか)。
 * fetch を mock してリクエスト内容を assert。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postViaApi } from './mastodon';

const creds = { instance: 'https://example.social', accessToken: 'test-token' };

describe('mastodon postViaApi (v0.4.87)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v2/media')) {
        return new Response(JSON.stringify({ id: 'mid-123' }), { status: 200 });
      }
      if (url.endsWith('/api/v1/statuses')) {
        return new Response(JSON.stringify({ url: 'https://example.social/@u/1' }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    });
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends CW (spoiler_text) and visibility in statuses body', async () => {
    const result = await postViaApi(creds, {
      text: 'hello',
      cw: 'spoilers!',
      visibility: 'unlisted',
    });
    expect(result.success).toBe(true);
    const statusesCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v1/statuses'));
    expect(statusesCall).toBeDefined();
    const body = JSON.parse(String(statusesCall![1]!.body));
    expect(body.status).toBe('hello');
    expect(body.spoiler_text).toBe('spoilers!');
    expect(body.visibility).toBe('unlisted');
  });

  it('sends in_reply_to_id for continuation posts', async () => {
    await postViaApi(creds, {
      text: 'reply chunk',
      replyToId: '1234567890',
    });
    const statusesCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v1/statuses'));
    const body = JSON.parse(String(statusesCall![1]!.body));
    expect(body.in_reply_to_id).toBe('1234567890');
  });

  it('omits cw / visibility when not provided (default public)', async () => {
    await postViaApi(creds, { text: 'plain' });
    const statusesCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v1/statuses'));
    const body = JSON.parse(String(statusesCall![1]!.body));
    expect(body.spoiler_text).toBeUndefined();
    expect(body.visibility).toBeUndefined();
  });

  it('sends alt text as media description', async () => {
    await postViaApi(creds, {
      text: 'with image',
      images: [{
        name: 't.jpg',
        type: 'image/jpeg',
        data: 'aGVsbG8=', // base64 "hello"
        alt: 'a test image',
      }],
    });
    const mediaCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v2/media'));
    expect(mediaCall).toBeDefined();
    const fd = mediaCall![1]!.body as FormData;
    expect(fd.get('description')).toBe('a test image');
  });

  it('does not include description form field when alt is empty', async () => {
    await postViaApi(creds, {
      text: 'no alt',
      images: [{
        name: 't.jpg',
        type: 'image/jpeg',
        data: 'aGVsbG8=',
      }],
    });
    const mediaCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v2/media'));
    const fd = mediaCall![1]!.body as FormData;
    expect(fd.get('description')).toBeNull();
  });

  it('marks a network failure after dispatch as uncertain', async () => {
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/statuses')) throw new Error('network disconnected');
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await postViaApi(creds, { text: 'maybe landed' });
    expect(result).toMatchObject({
      success: false,
      uncertain: true,
      error: 'network disconnected',
    });
  });

  it('keeps an HTTP rejection as a definite failure', async () => {
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/statuses')) {
        return new Response('unauthorized', { status: 401 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const result = await postViaApi(creds, { text: 'rejected' });
    expect(result.success).toBe(false);
    expect(result.uncertain).toBeUndefined();
    expect(result.error).toContain('statuses 401');
  });

  it('does not poll /api/v1/media when upload returns 200', async () => {
    const result = await postViaApi(creds, {
      text: 'sync media',
      images: [{ name: 't.jpg', type: 'image/jpeg', data: 'aGVsbG8=' }],
    });
    expect(result.success).toBe(true);
    const pollCalls = fetchSpy.mock.calls.filter(([u]) => String(u).includes('/api/v1/media/'));
    expect(pollCalls).toHaveLength(0);
  });

  it('polls /api/v1/media on 202 until 200 (through 206) then posts status', async () => {
    vi.useFakeTimers();
    let pollCount = 0;
    fetchSpy.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v2/media')) {
        return new Response(JSON.stringify({ id: 'mid-async' }), { status: 202 });
      }
      if (url.endsWith('/api/v1/media/mid-async')) {
        pollCount += 1;
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer test-token');
        if (pollCount === 1) return new Response(null, { status: 206 });
        return new Response(JSON.stringify({ id: 'mid-async' }), { status: 200 });
      }
      if (url.endsWith('/api/v1/statuses')) {
        return new Response(JSON.stringify({ url: 'https://example.social/@u/2' }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const promise = postViaApi(creds, {
      text: 'async media',
      images: [{ name: 'v.mp4', type: 'video/mp4', data: 'aGVsbG8=' }],
    });
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toEqual({ success: true, postUrl: 'https://example.social/@u/2' });
    expect(pollCount).toBe(2);
    const statusesCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v1/statuses'));
    expect(statusesCall).toBeDefined();
    const body = JSON.parse(String(statusesCall![1]!.body));
    expect(body.media_ids).toEqual(['mid-async']);
  });

  it('fails without uncertain and skips statuses when media polling returns an error status', async () => {
    vi.useFakeTimers();
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v2/media')) {
        return new Response(JSON.stringify({ id: 'mid-err' }), { status: 202 });
      }
      if (url.endsWith('/api/v1/media/mid-err')) {
        return new Response('processing failed', { status: 422 });
      }
      if (url.endsWith('/api/v1/statuses')) {
        return new Response(JSON.stringify({ url: 'https://example.social/@u/3' }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const promise = postViaApi(creds, {
      text: 'bad media',
      images: [{ name: 'v.mp4', type: 'video/mp4', data: 'aGVsbG8=' }],
    });
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.uncertain).toBeUndefined();
    expect(result.error).toBe('media processing 422: processing failed');
    const statusesCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v1/statuses'));
    expect(statusesCall).toBeUndefined();
  });

  it('fails with timeout without uncertain when media stays 206 past 120s', async () => {
    vi.useFakeTimers();
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v2/media')) {
        return new Response(JSON.stringify({ id: 'mid-slow' }), { status: 202 });
      }
      if (url.endsWith('/api/v1/media/mid-slow')) {
        return new Response(null, { status: 206 });
      }
      if (url.endsWith('/api/v1/statuses')) {
        return new Response(JSON.stringify({ url: 'https://example.social/@u/4' }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const promise = postViaApi(creds, {
      text: 'slow media',
      images: [{ name: 'v.mp4', type: 'video/mp4', data: 'aGVsbG8=' }],
    });
    await vi.advanceTimersByTimeAsync(125_000);
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.uncertain).toBeUndefined();
    expect(result.error).toBe('media processing timed out');
    const statusesCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/v1/statuses'));
    expect(statusesCall).toBeUndefined();
  });
});
