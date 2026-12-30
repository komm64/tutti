// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureRenderedProfilePostUrl, findThreadsPostAfterInPage } from './post-url-rendered-profile';

const SUBMIT = Date.parse('2026-11-19T10:00:00Z');

function post(handle: string, id: string, iso: string): string {
  return `<div><a href="https://www.threads.com/@${handle}/post/${id}"><time datetime="${iso}">now</time></a></div>`;
}

describe('findThreadsPostAfterInPage', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('returns the newest post by the user at or after the submit time', async () => {
    document.body.innerHTML = [
      post('me', 'old', '2026-11-18T09:00:00Z'),
      post('me', 'new', '2026-11-19T10:00:05Z'),
      post('me', 'newer', '2026-11-19T10:00:09Z'),
    ].join('');
    await expect(findThreadsPostAfterInPage('me', SUBMIT, 0)).resolves.toBe(
      'https://www.threads.com/@me/post/newer',
    );
  });

  it('ignores older posts and posts by other accounts', async () => {
    document.body.innerHTML = [
      post('me', 'old', '2026-11-19T09:59:00Z'),
      post('someone', 'repost', '2026-11-19T10:00:30Z'),
    ].join('');
    await expect(findThreadsPostAfterInPage('me', SUBMIT, 0)).resolves.toBeUndefined();
  });

  it('matches the handle case-insensitively', async () => {
    document.body.innerHTML = post('Me.Name', 'a1', '2026-11-19T10:00:01Z');
    await expect(findThreadsPostAfterInPage('me.name', SUBMIT, 0)).resolves.toBe(
      'https://www.threads.com/@Me.Name/post/a1',
    );
  });
});

describe('captureRenderedProfilePostUrl on X', () => {
  const SUBMITTED_AT = Date.parse('2026-01-02T03:04:05Z');
  const statusId = (at: number) => String(BigInt(at - 1288834974657) << 22n);
  const article = (at: number) => (
    `<article><a href="https://x.com/me/status/${statusId(at)}">time</a><p>same text</p></article>`
  );

  async function capture(html: string): Promise<string | undefined> {
    vi.useFakeTimers();
    document.body.innerHTML = html;
    vi.stubGlobal('browser', {
      tabs: {
        create: vi.fn(async () => ({ id: 9 })),
        get: vi.fn(async () => ({ id: 9, status: 'complete' })),
        remove: vi.fn(async () => undefined),
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      scripting: {
        executeScript: vi.fn(async ({ func, args = [] }: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => (
          [{ result: await func(...args) }]
        )),
      },
    });
    try {
      const pending = captureRenderedProfilePostUrl('x', 1, 'same text', () => undefined, 'me', SUBMITTED_AT);
      await vi.runAllTimersAsync();
      return await pending;
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }

  it('does not take an older post with the same text for the new one', async () => {
    const old = article(SUBMITTED_AT - 86_400_000);
    expect(await capture(old)).toBeUndefined();
    expect(await capture(old + article(SUBMITTED_AT + 1000)))
      .toBe(`https://x.com/me/status/${statusId(SUBMITTED_AT + 1000)}`);
  });
});
