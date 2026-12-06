import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postViaApi } from './misskey';

const creds = { instance: 'https://misskey.io', accessToken: 'test-token' };

describe('misskey postViaApi', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/drive/files/create')) {
        return new Response(JSON.stringify({ id: 'file-123' }), { status: 200 });
      }
      if (url.endsWith('/api/notes/create')) {
        return new Response(JSON.stringify({ createdNote: { id: 'note456' } }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method}`);
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends alt text as comment form field on drive/files/create', async () => {
    const result = await postViaApi(creds, {
      text: 'with image',
      images: [{
        name: 't.jpg',
        type: 'image/jpeg',
        data: 'aGVsbG8=',
        alt: 'a test image',
      }],
    });
    expect(result).toEqual({ success: true, postUrl: 'https://misskey.io/notes/note456' });
    const fileCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/drive/files/create'));
    expect(fileCall).toBeDefined();
    const fd = fileCall![1]!.body as FormData;
    expect(fd.get('comment')).toBe('a test image');
  });

  it('omits comment form field when alt is empty', async () => {
    await postViaApi(creds, {
      text: 'no alt',
      images: [{
        name: 't.jpg',
        type: 'image/jpeg',
        data: 'aGVsbG8=',
      }],
    });
    const fileCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/drive/files/create'));
    expect(fileCall).toBeDefined();
    const fd = fileCall![1]!.body as FormData;
    expect(fd.get('comment')).toBeNull();
  });

  it('sends replyId when replyToId is provided', async () => {
    await postViaApi(creds, {
      text: 'reply chunk',
      replyToId: '9abc12345',
    });
    const noteCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/notes/create'));
    expect(noteCall).toBeDefined();
    const body = JSON.parse(String(noteCall![1]!.body));
    expect(body.replyId).toBe('9abc12345');
  });

  it('omits replyId when replyToId is not provided', async () => {
    await postViaApi(creds, { text: 'plain note' });
    const noteCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith('/api/notes/create'));
    expect(noteCall).toBeDefined();
    const body = JSON.parse(String(noteCall![1]!.body));
    expect(body.replyId).toBeUndefined();
  });
});
