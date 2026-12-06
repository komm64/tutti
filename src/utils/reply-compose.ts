import type { PlatformId } from '../types/platform';
import type { PostImplementationPath } from '../messages';
import {
  elementTextMatches,
  isElementDisabled,
  isVisibleElement,
  sleep,
  waitForCondition,
} from './dom';
import { clickElementInMainWorld } from './image';
import { clickElementWithPacing } from './web-action-pacing';

const REPLY_TEXTS = ['Reply', '返信', '返信する', 'Respond'];

export function isPlatformPostDetailUrl(platform: PlatformId, url: string): boolean {
  if (platform === 'mastodon') return parseMastodonStatusIdFromUrl(url) !== undefined;
  if (platform === 'threads') return /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@[^/]+\/post\/[\w-]+(?:[/?#]|$)/.test(url);
  return false;
}

export function parseMastodonStatusIdFromUrl(url: string): string | undefined {
  try {
    const path = new URL(url).pathname;
    return path.match(/^\/@[^/]+\/(\d+)(?:\/)?$/)?.[1]
      ?? path.match(/^\/users\/[^/]+\/statuses\/(\d+)(?:\/)?$/)?.[1];
  } catch {
    return undefined;
  }
}

export function parseMisskeyNoteIdFromUrl(url: string): string | undefined {
  try {
    const path = new URL(url).pathname;
    return path.match(/^\/notes\/([a-zA-Z0-9]+)(?:\/)?$/)?.[1];
  } catch {
    return undefined;
  }
}

export async function openReplyComposerIfOnPostPage(
  platform: Extract<PlatformId, 'mastodon' | 'threads'>,
  textareaSelector: string,
  options: {
    timeoutMs?: number;
    clickInMainWorld?: boolean;
    implementationPath?: PostImplementationPath;
  } = {},
): Promise<boolean> {
  if (!isPlatformPostDetailUrl(platform, location.href)) return false;

  const timeoutMs = options.timeoutMs ?? 15_000;
  const button = await waitForCondition<HTMLElement>(
    () => findReplyButton(platform, document),
    { timeoutMs, intervalMs: 250 },
  );
  if (!button) {
    throw new Error(`${platform}: reply button not found for continuation post`);
  }

  if (options.clickInMainWorld) {
    const marker = `tutti-reply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    button.setAttribute('data-tutti-reply-target', marker);
    try {
      await clickElementInMainWorld(`[data-tutti-reply-target="${marker}"]`);
    } finally {
      button.removeAttribute('data-tutti-reply-target');
    }
  } else {
    await clickElementWithPacing(button);
  }

  if (options.implementationPath !== 'next') {
    await sleep(300);
  }
  const composeInput = await waitForCondition<HTMLElement>(
    () => document.querySelector<HTMLElement>(textareaSelector),
    { timeoutMs, intervalMs: 250 },
  );
  if (!composeInput) {
    throw new Error(`${platform}: reply composer did not open`);
  }
  return true;
}

export function findReplyButton(platform: Extract<PlatformId, 'mastodon' | 'threads'>, root: ParentNode = document): HTMLElement | null {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(replyButtonSelector(platform)));
  for (const el of candidates) {
    if (isReplyButton(el) && isVisibleElement(el) && !isElementDisabled(el)) return el;
  }
  return null;
}

function replyButtonSelector(platform: Extract<PlatformId, 'mastodon' | 'threads'>): string {
  if (platform === 'mastodon') {
    return [
      'button[aria-label="Reply"]',
      'button[aria-label="返信"]',
      'button[title="Reply"]',
      'button[title="返信"]',
      'button.status__action-bar-button',
      'button',
      '[role="button"]',
    ].join(',');
  }
  return [
    '[aria-label="Reply"]',
    '[aria-label="返信"]',
    '[aria-label="返信する"]',
    '[role="button"]',
    'button',
  ].join(',');
}

function isReplyButton(el: HTMLElement): boolean {
  if (elementTextMatches(el, REPLY_TEXTS)) return true;
  const aria = el.getAttribute('aria-label')?.trim();
  if (aria && REPLY_TEXTS.includes(aria)) return true;
  const title = el.getAttribute('title')?.trim();
  if (title && REPLY_TEXTS.includes(title)) return true;
  // Mastodon redesign (2026-10): icon button の名前は aria-labelledby 先の span
  const labelledBy = el.getAttribute('aria-labelledby');
  if (!labelledBy) return false;
  const label = labelledBy
    .split(/\s+/)
    .map((id) => el.ownerDocument.getElementById(id)?.textContent?.trim() ?? '')
    .join(' ')
    .trim();
  return REPLY_TEXTS.includes(label);
}
