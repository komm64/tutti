import { waitForWebActionPacing } from '../utils/web-action-pacing';
import { retryTransientTabAction } from './tab-action-retry';
import { readStoredApiPostId } from './post-url-stored-api';
import { closeTabSafely, waitForTabComplete } from './tab-management';

/**
 * TikTok post URL capture through TikTok Studio's post list
 * (tutti-issues#115).
 *
 * After Post, TikTok may stay on the upload page instead of redirecting, so
 * the source tab often has no link to the new video. The Studio post list
 * shows the newest posts first, with the caption as link text. We read it in
 * a separate background tab, so a post TikTok is still finishing in the
 * source tab is never navigated away from.
 *
 * TikTok IDs carry their creation time in the top 32 bits, but TikTok
 * allocates the ID when the upload page loads, well before Post is clicked.
 * A captioned link is accepted within a wider window before the submit,
 * because the caption match and the newest-first order keep older posts
 * out. A captionless link has only the time to go on, so it must be created
 * close to the submit; otherwise the result stays unconfirmed rather than
 * naming an older post.
 *
 * When neither rule finds a link, the ID from TikTok's answer to the create
 * request may name one. The link must still be in the list: a refused post has
 * an ID too, but no entry there.
 */

export const TIKTOK_STUDIO_CONTENT_URL = 'https://www.tiktok.com/tiktokstudio/content';

const CREATED_AT_TOLERANCE_MS = 5_000;
const CAPTIONED_CREATED_AT_WINDOW_MS = 10 * 60_000;
const CAPTION_MATCH_CHARS = 20;
const MIN_FALLBACK_MATCH_CHARS = 8;
const SCAN_WINDOW_MS = 20_000;
const SCAN_PASSES = 4;

export interface TikTokStudioLink {
  href: string;
  text: string;
}

export function tiktokVideoCreatedAtMs(videoId: string): number | null {
  if (!/^\d{15,20}$/.test(videoId)) return null;
  try {
    return Number(BigInt(videoId) >> 32n) * 1000;
  } catch {
    return null;
  }
}

function normalizeCaption(value: string): string {
  return value
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function sliceCodePoints(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

function captionMatchesStudioText(linkText: string, expectedText: string): boolean {
  const expected = normalizeCaption(expectedText);
  if (!expected) return true;
  const actual = normalizeCaption(linkText);
  if (!actual) return false;

  const primary = sliceCodePoints(expected, CAPTION_MATCH_CHARS);
  if (actual.includes(primary)) return true;

  // Some captions start with emoji or symbols that TikTok Studio may drop or
  // reorder in the post list (tutti-issues#134).
  const stripped = expected.replace(/^[^\p{L}\p{N}]+/u, '').trim();
  if (Array.from(stripped).length >= MIN_FALLBACK_MATCH_CHARS) {
    const secondary = sliceCodePoints(stripped, CAPTION_MATCH_CHARS);
    if (actual.includes(secondary)) return true;
  }

  // Handle Studio list rows that truncate captions shorter than 20 chars with ellipsis.
  const unclipped = actual.replace(/(?:\.\.\.|…)+$/, '').trim();
  if (
    unclipped !== actual &&
    Array.from(unclipped).length >= MIN_FALLBACK_MATCH_CHARS &&
    expected.includes(unclipped)
  ) {
    return true;
  }

  return false;
}

export function pickTikTokStudioVideoUrl(
  links: readonly TikTokStudioLink[],
  text: string,
  minCapturedAt?: number,
  postId?: string,
): string | undefined {
  const caption = normalizeCaption(text);
  const hasStart = typeof minCapturedAt === 'number' && Number.isFinite(minCapturedAt);
  // Without either signal any link could be an older post.
  if (!caption && !hasStart) return undefined;
  const earliest = hasStart
    ? minCapturedAt - (caption ? CAPTIONED_CREATED_AT_WINDOW_MS : CREATED_AT_TOLERANCE_MS)
    : undefined;
  for (const link of links) {
    const id = link.href.match(/\/@[^/?#]+\/video\/(\d+)/)?.[1];
    if (!id) continue;
    if (earliest !== undefined) {
      const createdAt = tiktokVideoCreatedAtMs(id);
      if (createdAt === null || createdAt < earliest) continue;
    }
    if (caption && !captionMatchesStudioText(link.text, text)) continue;
    return new URL(link.href, 'https://www.tiktok.com').href;
  }
  if (!postId || !hasStart) return undefined;
  const createdAt = tiktokVideoCreatedAtMs(postId);
  if (createdAt === null || createdAt < minCapturedAt - CAPTIONED_CREATED_AT_WINDOW_MS) return undefined;
  const named = links.find((link) => link.href.match(/\/@[^/?#]+\/video\/(\d+)/)?.[1] === postId);
  return named && new URL(named.href, 'https://www.tiktok.com').href;
}

function summarizeStudioScanMiss(
  links: readonly TikTokStudioLink[],
  hasCaption: boolean,
  minCapturedAt?: number,
): string {
  if (links.length === 0) return '';
  const hasStart = typeof minCapturedAt === 'number' && Number.isFinite(minCapturedAt);
  const earliest = hasStart
    ? minCapturedAt - (hasCaption ? CAPTIONED_CREATED_AT_WINDOW_MS : CREATED_AT_TOLERANCE_MS)
    : undefined;
  let newestCreatedAt: number | null = null;
  let timeMatches = 0;
  for (const link of links) {
    const id = link.href.match(/\/@[^/?#]+\/video\/(\d+)/)?.[1];
    const createdAt = id ? tiktokVideoCreatedAtMs(id) : null;
    if (createdAt !== null) {
      if (newestCreatedAt === null || createdAt > newestCreatedAt) newestCreatedAt = createdAt;
      if (earliest === undefined || createdAt >= earliest) timeMatches += 1;
    }
  }
  const deltaPart = hasStart && newestCreatedAt !== null
    ? ` newestDeltaMs=${newestCreatedAt - minCapturedAt}`
    : '';
  const topTextLen = normalizeCaption(links[0]?.text ?? '').length;
  return ` timeMatches=${timeMatches}${deltaPart} topTextLen=${topTextLen}`;
}

async function readStudioLinks(tabId: number, windowMs: number): Promise<TikTokStudioLink[]> {
  const results = await browser.scripting.executeScript({
    target: { tabId },
    func: async (waitMs: number) => {
      const read = () => Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"]'))
        .map((anchor) => ({ href: anchor.href, text: anchor.textContent ?? '' }));
      const deadline = Date.now() + waitMs;
      let links = read();
      while (links.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        links = read();
      }
      return links;
    },
    args: [windowMs],
    world: 'MAIN',
  });
  const links = results?.[0]?.result;
  return Array.isArray(links) ? links as TikTokStudioLink[] : [];
}

export async function captureTikTokStudioPostUrl(
  sourceTabId: number,
  text: string,
  minCapturedAt: number | undefined,
  dbg: (message: string) => void,
): Promise<string | undefined> {
  const postId = minCapturedAt === undefined
    ? undefined
    : await readStoredApiPostId('tiktok', sourceTabId, text, minCapturedAt);
  try {
    const source = await browser.tabs.get(sourceTabId);
    const sourceUrl = source.url ?? '';
    const direct = sourceUrl.match(/^https:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/video\/\d+/)?.[0];
    if (direct) return direct;
    if (sourceUrl.startsWith(TIKTOK_STUDIO_CONTENT_URL)) {
      const url = pickTikTokStudioVideoUrl(await readStudioLinks(sourceTabId, 5_000), text, minCapturedAt, postId);
      if (url) {
        dbg(`URL captured from the Studio post list in the source tab: ${url}`);
        return url;
      }
    }
  } catch (error) {
    dbg(`source tab check failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const tab = await retryTransientTabAction('open TikTok Studio post list', async () => {
    await waitForWebActionPacing('navigation');
    return await browser.tabs.create({ url: TIKTOK_STUDIO_CONTENT_URL, active: false });
  });
  if (typeof tab.id !== 'number') return undefined;
  try {
    for (let pass = 0; pass < SCAN_PASSES; pass += 1) {
      if (pass > 0) {
        // The list does not refresh itself while TikTok processes the video.
        await browser.tabs.reload(tab.id);
      }
      await waitForTabComplete(tab.id);
      const links = await readStudioLinks(tab.id, SCAN_WINDOW_MS);
      const url = pickTikTokStudioVideoUrl(links, text, minCapturedAt, postId);
      const missDetail = url ? '' : summarizeStudioScanMiss(links, normalizeCaption(text).length > 0, minCapturedAt);
      dbg(`Studio post list pass ${pass + 1}/${SCAN_PASSES}: links=${links.length} match=${url ? 'yes' : 'no'}${missDetail}`);
      if (url) return url;
      if (pass < SCAN_PASSES - 1) await new Promise((resolve) => setTimeout(resolve, SCAN_WINDOW_MS));
    }
  } catch (error) {
    dbg(`Studio post list failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await closeTabSafely(tab.id);
  }
  return undefined;
}
