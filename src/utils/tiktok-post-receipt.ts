import { readFreshCapturedPost } from './post-capture-record';

const TIKTOK_POST_URL_RE = /^https:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/video\/\d+/;
const TIKTOK_CONTENT_LIST_URL_RE = /^https:\/\/(?:www\.)?tiktok\.com\/tiktokstudio\/content/;

/** TikTok Studio's post list. Reaching it means the upload page was left. */
export function isTikTokContentListUrl(href: string): boolean {
  return TIKTOK_CONTENT_LIST_URL_RE.test(href);
}

/** The post URL from the current page, or from a fresh record of the post API. */
export function findTikTokPostUrl(
  href: string,
  rawCapture: string | null,
  text: string,
): string | undefined {
  if (TIKTOK_POST_URL_RE.test(href)) return href;
  const url = readFreshCapturedPost(rawCapture, text, 120_000)?.url;
  return url && TIKTOK_POST_URL_RE.test(url) ? url : undefined;
}
