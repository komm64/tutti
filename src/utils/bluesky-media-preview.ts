export function blueskyComposerScopes(doc: Document = document): HTMLElement[] {
  const scopes = Array.from(doc.querySelectorAll<HTMLElement>('[data-testid="composer"], [role="dialog"]'));
  if (scopes.length > 0) return scopes;
  return doc.body ? [doc.body] : [];
}

export function hasBlueskyMediaPreview(doc: Document = document): boolean {
  for (const scope of blueskyComposerScopes(doc)) {
    const scopeText = visibleTextWithoutEditable(scope);
    if (/(uploading|processing).{0,20}video|video.{0,20}(uploading|processing)|動画.{0,20}(アップロード|処理)|アップロード中|処理中/i.test(scopeText)) {
      return true;
    }
    const candidates = Array.from(scope.querySelectorAll<HTMLElement>([
      'video',
      'canvas',
      'img[src^="blob:"]',
      'img[src^="data:"]',
      '[aria-label*="Remove" i]',
      '[aria-label*="削除"]',
      '[data-testid*="remove" i]',
    ].join(',')));
    if (candidates.some(isBlueskyMediaPreviewElement)) return true;
  }
  return false;
}

export function findBlueskyMediaRejection(doc: Document = document): string | undefined {
  const patterns = [
    /unsupported/i,
    /not supported/i,
    /can't upload/i,
    /cannot upload/i,
    /could not process/i,
    /file type/i,
    /file format/i,
    /対応していません/,
    /サポートされていません/,
    /アップロードできません/,
    /扱えません/,
    /処理できません/,
  ];
  for (const scope of blueskyComposerScopes(doc)) {
    const text = visibleTextWithoutEditable(scope);
    if (patterns.some((pattern) => pattern.test(text))) return text.slice(0, 220);
  }
  return undefined;
}

export function isBlueskyMediaPreviewElement(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  if (rect.width <= 4 || rect.height <= 4 || style?.display === 'none' || style?.visibility === 'hidden') {
    return false;
  }
  const text = [
    el.getAttribute('alt'),
    el.getAttribute('aria-label'),
    el.getAttribute('data-testid'),
    el.getAttribute('class'),
    el.getAttribute('src'),
    el.textContent,
  ].filter(Boolean).join(' ').toLowerCase();
  if (/profile|avatar/.test(text)) return false;
  if (/(?:open|add|attach|upload|select|choose|pick)\s*(?:an?\s+)?(?:image|photo|video|media|gif)|open(?:video|gallery|media)btn|画像を追加|動画を追加|メディアを追加|動画を選択|画像を選択/i.test(text)) {
    return false;
  }
  const tag = el.tagName.toLowerCase();
  if (tag === 'video' || tag === 'canvas') return true;
  if (tag === 'img') {
    const src = (el.getAttribute('src') ?? '').toLowerCase();
    return (src.startsWith('blob:') || src.startsWith('data:')) && rect.width >= 32 && rect.height >= 32;
  }
  // Only treat explicit attachment-removal controls as preview evidence, never
  // generic toolbar buttons whose aria-label/data-testid mentions "video" or "media"
  // (tutti-issues#139).
  return /\b(?:remove|delete)\b|削除/.test(text) &&
    !/cancel|close|draft|post|thread|キャンセル|閉じる|下書き/.test(text);
}

function visibleTextWithoutEditable(scope: HTMLElement): string {
  const clone = scope.cloneNode(true) as HTMLElement;
  for (const el of Array.from(clone.querySelectorAll('textarea, input, [contenteditable="true"]'))) {
    el.remove();
  }
  return (clone.innerText ?? clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}
