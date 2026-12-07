import type { PlatformId } from '../types/platform';
import { readFreshCapturedPost } from '../utils/post-capture-record';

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
      const results = await browser.scripting.executeScript({
        target: { tabId },
        func: (storageKey: string) => {
          try {
            return localStorage.getItem(storageKey);
          } catch {
            return null;
          }
        },
        args: [strategy.key],
        world: 'MAIN',
      });
      const raw = results?.[0]?.result;
      const record = readFreshCapturedPost(
        typeof raw === 'string' ? raw : null,
        text,
        120_000,
      );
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
