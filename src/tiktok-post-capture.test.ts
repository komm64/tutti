// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PostResultMessage } from './messages';
import { createPagePostCaptureRules } from './page-world/post-capture-rules';
import { readFreshCapturedPost } from './utils/post-capture-record';
import type { Step } from './utils/step-runner';

type RunPost = (text: string, images: unknown[], dryRun?: boolean) => Promise<PostResultMessage>;

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  runFlow: vi.fn(async (_options: { steps: Step[] }) => undefined),
}));
vi.mock('./utils/content-script-bootstrap', () => ({ bootstrapContentScript: mocks.bootstrap }));
vi.mock('./utils/step-runner', () => ({ executeMultiStepFlow: mocks.runFlow }));
vi.mock('./utils/url-capture', () => ({ waitForPostUrl: vi.fn(async () => null) }));
vi.mock('./utils/selector-overrides', () => ({
  resolveSelectors: async (_platform: string, selectors: unknown) => selectors,
}));

const VIDEO = [{ name: 'a.mp4', type: 'video/mp4', data: 'AA==' }];
const RECORD_KEY = 'tutti:tiktok-latest-post';

/** What inject-helper does with TikTok's answer to the create request. */
function answerCreateRequest(response: unknown): void {
  const [rule] = createPagePostCaptureRules({
    host: 'www.tiktok.com',
    origin: 'https://www.tiktok.com',
    readPending: () => ({
      textHash: localStorage.getItem('tutti:tiktok-pending-text-hash') ?? undefined,
      username: localStorage.getItem('tutti:tiktok-pending-user') ?? undefined,
    }),
    onCaptured: ({ record }) => localStorage.setItem(RECORD_KEY, JSON.stringify(record)),
  });
  const request = {
    transport: 'fetch' as const,
    url: 'https://www.tiktok.com/api/v1/web/project/post/',
    method: 'POST',
    body: '{}',
  };
  rule!.capture(response, request, rule!.prepare(request)!.context);
}

async function post(response: unknown, dryRun = false): Promise<string | undefined> {
  mocks.runFlow.mockImplementationOnce(async ({ steps }) => {
    await steps.find(({ name }) => name === 'remember-post')?.action();
    if (!dryRun) answerCreateRequest(response);
  });
  const { runPost } = mocks.bootstrap.mock.calls[0]![0] as { runPost: RunPost };
  await runPost('hello', VIDEO, dryRun);
  return readFreshCapturedPost(localStorage.getItem(RECORD_KEY), 'hello', 120_000)?.url;
}

describe('TikTok post URL from the create response', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    localStorage.clear();
    document.body.innerHTML = '<span data-e2e="profile-username">mock.user</span>';
    vi.stubGlobal('defineContentScript', (definition: unknown) => definition);
    const script = (await import('../entrypoints/tiktok.content')).default as unknown as {
      main: () => void;
    };
    script.main();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('builds the URL from the post ID and the signed-in account', async () => {
    expect(await post({ status_code: 0, item_id: '7300000000000000000' }))
      .toBe('https://www.tiktok.com/@mock.user/video/7300000000000000000');
  });

  it('takes no URL from an answer that refuses the post', async () => {
    expect(await post({ status_code: 5, item_id: '7300000000000000000' })).toBeUndefined();
  });

  it('forgets the previous post, and the account when it is unknown', async () => {
    localStorage.setItem(RECORD_KEY, JSON.stringify({ url: 'old', capturedAt: Date.now() }));
    localStorage.setItem('tutti:tiktok-pending-user', 'someone.else');
    document.body.innerHTML = '';
    expect(await post({ item_id: '7300000000000000000' })).toBeUndefined();
  });

  it('stores nothing for a preview', async () => {
    await post({}, true);
    expect(localStorage.length).toBe(0);
  });
});
