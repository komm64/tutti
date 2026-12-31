import type { PlatformId } from '../types/platform';
import { readFreshCapturedPost, type CapturedPostRecord } from '../utils/post-capture-record';

interface StoredApiCaptureStrategy {
  key: string;
  maxAttempts: number;
}

const STORED_API_CAPTURE_STRATEGIES: Partial<Record<PlatformId, StoredApiCaptureStrategy>> = {
  bluesky: { key: 'tutti:bluesky-latest-post', maxAttempts: 4 },
  instagram: { key: 'tutti:ig-latest-post', maxAttempts: 30 },
  mastodon: { key: 'tutti:mastodon-latest-post', maxAttempts: 30 },
  misskey: { key: 'tutti:misskey-latest-post', maxAttempts: 4 },
  pixiv: { key: 'tutti:pixiv-latest-post', maxAttempts: 4 },
  threads: { key: 'tutti:threads-latest-post', maxAttempts: 30 },
  tiktok: { key: 'tutti:tiktok-latest-post', maxAttempts: 4 },
  tumblr: { key: 'tutti:tumblr-latest-post', maxAttempts: 30 },
};

export function storedApiCaptureKey(
  platform: PlatformId,
): string | undefined {
  return STORED_API_CAPTURE_STRATEGIES[platform]?.key;
}

export async function captureStoredApiPostUrl(
  platform: PlatformId,
  tabId: number,
  text: string,
  debug: (message: string) => void,
  minCapturedAt?: number,
): Promise<string | undefined> {
  const strategy = STORED_API_CAPTURE_STRATEGIES[platform];
  if (!strategy) return undefined;

  for (let attempt = 0; attempt < strategy.maxAttempts; attempt += 1) {
    try {
      const record = await readStoredPost(strategy.key, tabId, text);
      if (record && minCapturedAt && record.capturedAt < minCapturedAt) {
        debug(
          `stored API response is stale ` +
          `(capturedAt=${record.capturedAt}, min=${minCapturedAt})`,
        );
        await sleep(500);
        continue;
      }
      if (record?.url) {
        debug(`URL captured via stored API response: ${record.url}`);
        return record.url;
      }
    } catch (error) {
      debug(
        `stored API response read failed: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
    await sleep(500);
  }
  debug('stored API response URL not found');
  return undefined;
}

/**
 * The ID from the site's answer to the create request. It does not prove that
 * the post is up: use it only to recognize a post that the site itself lists.
 */
export async function readStoredApiPostId(
  platform: PlatformId,
  tabId: number,
  text: string,
  minCapturedAt: number,
): Promise<string | undefined> {
  const key = storedApiCaptureKey(platform);
  if (!key) return undefined;
  try {
    const record = await readStoredPost(key, tabId, text);
    return record && record.capturedAt >= minCapturedAt ? record.id : undefined;
  } catch {
    return undefined;
  }
}

async function readStoredPost(
  key: string,
  tabId: number,
  text: string,
): Promise<CapturedPostRecord | undefined> {
  const results = await browser.scripting.executeScript({
    target: { tabId },
    func: (storageKey: string) => {
      try {
        return localStorage.getItem(storageKey);
      } catch {
        return null;
      }
    },
    args: [key],
    world: 'MAIN',
  });
  const raw = results?.[0]?.result;
  return readFreshCapturedPost(typeof raw === 'string' ? raw : null, text, 120_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
