import type { PlatformId } from '../types/platform';
import { waitForWebActionPacing } from '../utils/web-action-pacing';
import { closeTabSafely, waitForTabComplete } from './tab-management';
import { retryTransientTabAction } from './tab-action-retry';

export type RenderedProfilePlatform = 'x' | 'threads' | 'tumblr' | 'pixiv';

export function isRenderedProfileFallbackPlatform(platform: PlatformId): platform is RenderedProfilePlatform {
  return platform === 'x' ||
    platform === 'threads' ||
    platform === 'tumblr' ||
    platform === 'pixiv';
}

export function buildExpectedRenderedProfileUrl(
  platform: RenderedProfilePlatform,
  expectedUser?: string,
): string | undefined {
  const handle = expectedUser?.trim().replace(/^@/, '');
  if (!handle) return undefined;

  if (platform === 'threads') return `https://www.threads.com/@${encodeURIComponent(handle)}`;
  if (platform === 'x') return `https://x.com/${encodeURIComponent(handle)}`;
  if (platform === 'tumblr') {
    const blogName = handle.replace(/\.tumblr\.com$/i, '');
    return blogName ? `https://www.tumblr.com/blog/${encodeURIComponent(blogName)}` : undefined;
  }

  return undefined;
}

// Networks stamp posts with their own clock (Threads at one-second resolution).
const TIMESTAMP_SKEW_MS = 30_000;

/**
 * Runs in the profile page. Returns the newest post by `handle` whose
 * timestamp is at or after `minTimeMs`, polling until `timeoutMs`.
 * Self-contained so it can be passed to scripting.executeScript.
 */
export async function findThreadsPostAfterInPage(
  handle: string,
  minTimeMs: number,
  timeoutMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  const wanted = handle.toLowerCase();
  for (;;) {
    let best: { href: string; time: number } | undefined;
    for (const time of Array.from(document.querySelectorAll<HTMLTimeElement>('a[href*="/post/"] time[datetime]'))) {
      const anchor = time.closest<HTMLAnchorElement>('a[href*="/post/"]');
      const match = anchor?.href.match(/\/@([^/]+)\/post\/[\w-]+/);
      if (!anchor || !match?.[1] || decodeURIComponent(match[1]).toLowerCase() !== wanted) continue;
      const at = Date.parse(time.getAttribute('datetime') ?? '');
      if (!Number.isFinite(at) || at < minTimeMs) continue;
      if (!best || at > best.time) best = { href: anchor.href, time: at };
    }
    if (best) return best.href;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function captureRenderedProfilePostUrl(
  platform: RenderedProfilePlatform,
  sourceTabId: number,
  text: string,
  dbg: (message: string) => void,
  expectedUser?: string,
  minCapturedAt?: number,
): Promise<string | undefined> {
  const expectedProfileUrl = buildExpectedRenderedProfileUrl(platform, expectedUser);
  if (expectedProfileUrl) {
    dbg(`rendered profile URL resolved from remembered user: ${expectedProfileUrl}`);
  }
  const profileResults = expectedProfileUrl ? undefined : await browser.scripting.executeScript({
    target: { tabId: sourceTabId },
    func: (platformName: string) => {
      if (platformName === 'threads') {
        const hrefs = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/@"]'))
          .map((anchor) => anchor.getAttribute('href'))
          .filter((href): href is string => !!href && /^\/@[^/?#]+$/.test(href));
        const profileHref = hrefs.find((href) => {
          const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>(`a[href="${href}"]`));
          return anchors.some((anchor) => /profile|プロフィール/i.test(anchor.textContent ?? ''));
        }) ?? hrefs[0];
        return profileHref ? new URL(profileHref, location.origin).href : undefined;
      }
      if (platformName === 'x') {
        const avatar = document.querySelector<HTMLElement>(
          '[data-testid="SideNav_AccountSwitcher_Button"] [data-testid^="UserAvatar-Container-"]',
        );
        const fromAvatar = avatar?.getAttribute('data-testid')?.match(/^UserAvatar-Container-(.+)$/)?.[1];
        if (fromAvatar) return `${location.origin}/${encodeURIComponent(fromAvatar)}`;
        const reserved = new Set(['home', 'explore', 'notifications', 'messages', 'i', 'compose', 'settings', 'search']);
        const rootHref = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/"]'))
          .map((anchor) => anchor.getAttribute('href'))
          .find((href) => {
            const handle = href?.match(/^\/([^/?#]+)$/)?.[1];
            return !!handle && !reserved.has(handle);
          });
        return rootHref ? new URL(rootHref, location.origin).href : undefined;
      }
      if (platformName === 'pixiv') {
        if (/\/users\/\d+/.test(location.pathname)) return location.href;
        const profileHref = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/users/"]'))
          .map((anchor) => anchor.getAttribute('href'))
          .find((href) => !!href && /\/users\/\d+(?:[/?#]|$)/.test(href) && !/\/following|\/followers/.test(href));
        return profileHref ? new URL(profileHref, location.origin).href : undefined;
      }

      if (platformName === 'tumblr') {
        let pendingBlog: string | undefined;
        try {
          pendingBlog = localStorage.getItem('tutti:tumblr-pending-blog') ?? undefined;
        } catch {
          pendingBlog = undefined;
        }
        const cleanPendingBlog = pendingBlog?.trim().replace(/^@/, '').replace(/\.tumblr\.com$/i, '');
        if (cleanPendingBlog) {
          return `${location.origin}/blog/${encodeURIComponent(cleanPendingBlog)}`;
        }
      }

      const blogButton = Array.from(document.querySelectorAll<HTMLElement>('[aria-label]'))
        .find((el) => /current selection is|現在の選択/i.test(el.getAttribute('aria-label') ?? ''));
      const blogName = blogButton?.textContent?.trim();
      return blogName ? `${location.origin}/blog/${encodeURIComponent(blogName)}` : undefined;
    },
    args: [platform],
    world: 'MAIN',
  });
  const profileUrl = expectedProfileUrl ?? profileResults?.[0]?.result;
  if (typeof profileUrl !== 'string') {
    dbg('rendered profile URL not detected');
    return undefined;
  }

  dbg(`rendered profile scrape: ${profileUrl}`);
  const tab = await retryTransientTabAction('open rendered profile capture tab', async () => {
    await waitForWebActionPacing('navigation');
    return await browser.tabs.create({ url: profileUrl, active: false });
  });
  if (typeof tab.id !== 'number') return undefined;
  try {
    await waitForTabComplete(tab.id);
    const target = text.replace(/\s+/g, ' ').trim().slice(0, platform === 'pixiv' ? 30 : 60);
    if (!target) {
      // A media-only post has no text to match. Threads stamps each post on
      // the profile, so take the newest one posted after the submit instead.
      if (platform !== 'threads' || typeof minCapturedAt !== 'number') {
        dbg('rendered profile fallback skipped for empty text');
        return undefined;
      }
      const handle = new URL(profileUrl).pathname.match(/^\/@([^/?#]+)/)?.[1] ?? '';
      const timed = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        func: findThreadsPostAfterInPage,
        args: [decodeURIComponent(handle), minCapturedAt - TIMESTAMP_SKEW_MS, 20_000],
        world: 'MAIN',
      });
      const timedUrl = timed?.[0]?.result;
      if (typeof timedUrl === 'string') {
        dbg(`URL captured via rendered profile timestamp: ${timedUrl}`);
        return timedUrl;
      }
      dbg('rendered profile had no post after the submit time');
      return undefined;
    }
    const results = await browser.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (platformName: string, targetText: string, minTimeMs: number | null) => {
        const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
        // An X status ID holds its creation time. An older post with the same
        // text is not the one just submitted.
        const isNewEnoughXStatus = (href: string): boolean => {
          const id = href.match(/\/[^/]+\/status\/(\d+)/)?.[1];
          if (!id) return false;
          return minTimeMs === null || Number(BigInt(id) >> 22n) + 1288834974657 >= minTimeMs;
        };
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
            .filter((anchor) => {
              const href = anchor.href;
              return platformName === 'threads'
                ? /\/@[^/]+\/post\/[\w-]+/.test(href)
                : platformName === 'x'
                  ? isNewEnoughXStatus(href)
                  : platformName === 'tumblr'
                    ? /tumblr\.com\/(?:[^/]+\/\d+|blog\/[^/]+\/\d+)(?:\/|$)/.test(href)
                    : platformName === 'pixiv'
                      ? /pixiv\.net\/(?:[a-z]+\/)?artworks\/\d+/.test(href)
                      : false;
            });
          for (const link of links) {
            let ancestor: HTMLElement | null = link;
            for (let depth = 0; ancestor && depth < 10; depth += 1, ancestor = ancestor.parentElement) {
              const body = normalize(ancestor.innerText);
              if (platformName === 'tumblr') {
                if (body.length > 4000) continue;
                if (/pinned post|固定された投稿/i.test(body)) continue;
                const postLinkCount = Array.from(ancestor.querySelectorAll<HTMLAnchorElement>('a[href]'))
                  .filter((anchor) => /tumblr\.com\/(?:[^/]+\/\d+|blog\/[^/]+\/\d+)(?:\/|$)/.test(anchor.href))
                  .length;
                if (postLinkCount > 3) continue;
              }
              if (body.includes(targetText)) return link.href;
            }
          }
          if (platformName === 'threads' && normalize(document.body.innerText).includes(targetText)) {
            return links[0]?.href;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return undefined;
      },
      args: [platform, target, typeof minCapturedAt === 'number' ? minCapturedAt - TIMESTAMP_SKEW_MS : null],
      world: 'MAIN',
    });
    const url = results?.[0]?.result;
    if (typeof url === 'string') {
      dbg(`URL captured via rendered profile: ${url}`);
      return url;
    }
    dbg('rendered profile did not contain matching post');
  } finally {
    await closeTabSafely(tab.id);
  }
  return undefined;
}
