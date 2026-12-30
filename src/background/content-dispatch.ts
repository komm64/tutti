import type { PlatformId, PostResultMessage, PostToPlatformMessage } from '../messages';
import { log } from '../utils/logger';
import { waitForWebActionPacing } from '../utils/web-action-pacing';
import { withTimeout } from '../utils/promise-timeout';
import { waitForTabComplete } from './tab-management';
import { retryTransientTabAction } from './tab-action-retry';
import { accountStopForUrl, readTabAccountStop } from './tab-account-stop';

// Text/image automation must not hold a serial posting lane for many minutes.
// Video retains a larger budget because platforms can spend several minutes
// uploading and processing it server-side.
export const POST_MESSAGE_RESPONSE_TIMEOUT_MS = 120_000;
// A single X upload can remain in server-side processing for the full five-
// minute content-script attempt. Allow up to three safe pre-submit attempts;
// text/image posts keep the much shorter two-minute ceiling below.
export const VIDEO_POST_MESSAGE_RESPONSE_TIMEOUT_MS = 900_000;

export function resolvePostMessageResponseTimeoutMs(
  message: PostToPlatformMessage,
): number {
  return resolvePlatformPostTimeoutMs(
    message.images,
    message.textChunks?.length ?? 1,
  );
}

export function resolvePlatformPostTimeoutMs(
  images?: PostToPlatformMessage['images'],
  chunkCount = 1,
): number {
  const normalizedChunkCount = Number.isFinite(chunkCount)
    ? Math.max(1, Math.floor(chunkCount))
    : 1;
  // GIF は SNS によっては投稿直前に動画化されるので動画と同じ枠を取る
  if (images?.some((item) => item.type.startsWith('video/') || item.type === 'image/gif')) {
    return VIDEO_POST_MESSAGE_RESPONSE_TIMEOUT_MS +
      POST_MESSAGE_RESPONSE_TIMEOUT_MS * (normalizedChunkCount - 1);
  }
  return POST_MESSAGE_RESPONSE_TIMEOUT_MS * normalizedChunkCount;
}

/**
 * tab complete の直後は content script の listener 登録が数百 ms 遅れる場合がある。
 * receiver 不在の間だけ短く retry し、request が消費された後の失敗は再送しない。
 */
export async function sendPostMessageWhenReady(
  tabId: number,
  message: PostToPlatformMessage,
  signal?: AbortSignal,
): Promise<PostResultMessage | undefined> {
  const timeoutMs = resolvePostMessageResponseTimeoutMs(message);
  let deadline = Date.now() + 5000;
  let reloaded = false;
  let injectedFederatedScript = false;
  while (true) {
    signal?.throwIfAborted();
    try {
      const response = await withTimeout(
        browser.tabs.sendMessage(tabId, {
          ...message,
          deadlineAt: Math.min(message.deadlineAt ?? Infinity, Date.now() + timeoutMs),
        } satisfies PostToPlatformMessage) as Promise<PostResultMessage | undefined>,
        timeoutMs,
        `${message.platform} content script response`,
      );
      return response;
    } catch (e) {
      if (!isMissingReceiverError(e)) throw e;
      const stop = await readTabAccountStop(tabId, message.platform);
      if (stop) {
        return {
          type: 'POST_RESULT',
          platform: message.platform,
          success: false,
          flow: { submitReached: false, failedStep: 'verify-login' },
          ...stop,
        };
      }
      if (!injectedFederatedScript) {
        injectedFederatedScript = await tryInjectFederatedContentScripts(tabId, message.platform);
        if (injectedFederatedScript) {
          deadline = Date.now() + 5000;
          continue;
        }
      }
      if (Date.now() >= deadline) {
        if (reloaded) {
          throw e;
        }
        reloaded = true;
        await retryTransientTabAction('reload SNS tab after missing receiver', () => (
          waitForWebActionPacing('navigation')
            .then(() => browser.tabs.reload(tabId))
        ));
        await waitForTabComplete(tabId);
        await sleep(100);
        deadline = Date.now() + 5000;
        continue;
      }
      await sleep(100);
    }
  }
}

export async function buildMissingReceiverLoginError(
  tabId: number,
  platform?: PlatformId,
): Promise<string | null> {
  return (await readTabAccountStop(tabId, platform))?.error ?? null;
}

export function buildLoginRedirectErrorForUrl(url: string): string | null {
  return accountStopForUrl(url)?.error ?? null;
}

export function isMissingReceiverError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes('Receiving end does not exist') ||
    msg.includes('Could not establish connection')
  );
}

async function tryInjectFederatedContentScripts(tabId: number, platform: PlatformId): Promise<boolean> {
  const script =
    platform === 'mastodon' ? '/content-scripts/mastodon.js' :
    platform === 'misskey' ? '/content-scripts/misskey.js' :
    null;
  if (!script) return false;

  try {
    const injectHelperSpec = {
      target: { tabId },
      files: ['/content-scripts/inject-helper.js'],
      world: 'MAIN',
    } as unknown as Parameters<typeof browser.scripting.executeScript>[0];
    await browser.scripting.executeScript(injectHelperSpec);
    await browser.scripting.executeScript({
      target: { tabId },
      files: [script],
    });
    await sleep(150);
    log.info(`${platform}: content scripts injected for configured instance`);
    return true;
  } catch (e) {
    log.warn(`${platform}: dynamic content script injection skipped: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
