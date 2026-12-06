export const THREADS_POST_BUTTON_TEXTS = [
  'Post',
  '投稿',
  '投稿する',
  'Post now',
  'نشر',
  '发布',
  '发帖',
  '發佈',
  '게시',
  'Publicar',
  'Publier',
  'Posten',
  'Pubblica',
  'Опубликовать',
  'Paylaş',
  'Posting',
  'โพสต์',
  'Đăng',
] as const;

export const THREADS_COMPOSER_PROMPT_TEXTS = [
  'New thread',
  '新しいスレッド',
  "What's new?",
  '新規投稿',
  '新しい投稿',
  '新串文',
  '有什么新鲜事？',
  '有什么新鲜事?',
  '新鲜事？',
  '有什麼新鮮事？',
  '有什麼新鮮事?',
  '새 스레드',
  '새로운 소식이 있나요?',
  'Nuevo hilo',
  '¿Qué novedades hay?',
  'Nouveau thread',
  'Quoi de neuf ?',
  'Neuer Thread',
  "Was gibt's Neues?",
  'Novo tópico',
  'Quais são as novidades?',
] as const;

export const THREADS_COMPOSER_TRIGGER_TEXTS = [
  ...THREADS_COMPOSER_PROMPT_TEXTS,
  'Create',
  'إنشاء',
  '创建',
  '建立',
  '만들기',
  'Crear',
  'Créer',
  'Erstellen',
  'Criar',
  'Crea',
  'Создать',
  'Oluştur',
  'Buat',
  'สร้าง',
  'Tạo',
] as const;

const THREADS_PLUS_ICON_PATH_PREFIX = 'M12 2a1 1 0 0 1 1 1v8h8';
const COMPOSER_TEXTBOX_SELECTOR =
  '[role="textbox"], [contenteditable="true"], [contenteditable="plaintext-only"]';

function normalizeLabel(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').replace(/’/g, "'").trim();
}

function isElementDisabled(el: HTMLElement): boolean {
  return el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled === true;
}

function isElementVisible(el: HTMLElement): boolean {
  return el.getClientRects().length > 0;
}

export function findLiveThreadsButtonByTexts(
  root: ParentNode,
  selector: string,
  texts: readonly string[],
): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestRank = Infinity;
  for (const element of root.querySelectorAll<HTMLElement>(selector)) {
    const values = [
      element.textContent,
      element.getAttribute('aria-label'),
      element.getAttribute('title'),
    ].map(normalizeLabel);
    const rank = Math.min(...values.map((value) => (value ? texts.indexOf(value) : -1)).filter((i) => i >= 0));
    if (rank >= bestRank) continue;
    if (isElementDisabled(element) || !isElementVisible(element)) continue;
    best = element;
    bestRank = rank;
  }
  return best;
}

function isOwnProfileAvatarLink(el: Element, postingUser?: string | null): boolean {
  const link = el.tagName === 'A' ? el : el.querySelector('a[href^="/@"]');
  if (!link) return false;
  const href = link.getAttribute('href') ?? '';
  const match = href.match(/^\/@([^/?#]+)\/?$/);
  if (!match) return false;
  if (!postingUser) return true;
  return match[1]?.toLowerCase() === postingUser.replace(/^@/, '').toLowerCase();
}

function hasButtonInsideOrSelf(el: Element): boolean {
  return el.matches('[role="button"], button') || el.querySelector('[role="button"], button') !== null;
}

/**
 * Language-independent fallback for the Threads home inline composer prompt:
 * [ <a href="/@user"> ] [ <div role="button">prompt</div> ] [ <div><div role="button">Post</div></div> ]
 */
function findStructuralInlineComposerPrompt(
  root: ParentNode,
  postingUser?: string | null,
): HTMLElement | null {
  for (const el of root.querySelectorAll<HTMLElement>('[role="button"], button')) {
    if (isElementDisabled(el) || !isElementVisible(el)) continue;
    if (el.closest('[role="dialog"], [role="alertdialog"], article')) continue;
    if (el.querySelector('svg')) continue;
    const parent = el.parentElement;
    if (!parent) continue;
    const siblings = Array.from(parent.children);
    const index = siblings.indexOf(el);
    if (index <= 0 || index >= siblings.length - 1) continue;
    const hasLeadingProfile = siblings
      .slice(0, index)
      .some((sib) => isOwnProfileAvatarLink(sib, postingUser));
    if (!hasLeadingProfile) continue;
    const hasTrailingButton = siblings
      .slice(index + 1)
      .some((sib) => hasButtonInsideOrSelf(sib));
    if (!hasTrailingButton) continue;
    return el;
  }
  return null;
}

/**
 * Language-independent fallback for the Threads sidebar / compact "+" Create button.
 */
function findStructuralCreateButton(root: ParentNode): HTMLElement | null {
  for (const el of root.querySelectorAll<HTMLElement>('[role="button"], button')) {
    if (isElementDisabled(el) || !isElementVisible(el)) continue;
    if (el.closest('[role="dialog"], [role="alertdialog"], article')) continue;
    const paths = el.querySelectorAll('svg path');
    for (const path of paths) {
      const d = (path.getAttribute('d') ?? '').trim();
      if (d.startsWith(THREADS_PLUS_ICON_PATH_PREFIX)) {
        return el;
      }
    }
  }
  return null;
}

export function findThreadsInlineComposerPrompt(
  root: ParentNode,
  postingUser?: string | null,
): HTMLElement | null {
  return (
    findLiveThreadsButtonByTexts(root, '[role="button"], button', THREADS_COMPOSER_PROMPT_TEXTS) ??
    findStructuralInlineComposerPrompt(root, postingUser) ??
    (postingUser ? findStructuralInlineComposerPrompt(root, null) : null)
  );
}

export function findThreadsComposerTrigger(
  root: ParentNode,
  postingUser?: string | null,
): HTMLElement | null {
  return (
    findLiveThreadsButtonByTexts(root, '[role="button"], button', THREADS_COMPOSER_TRIGGER_TEXTS) ??
    findStructuralInlineComposerPrompt(root, postingUser) ??
    (postingUser ? findStructuralInlineComposerPrompt(root, null) : null) ??
    findStructuralCreateButton(root)
  );
}

/**
 * Find the Post button inside an open Threads composer dialog.
 * Prefers exact localized label matches, then falls back to the footer's
 * icon-less submit button for locales not in THREADS_POST_BUTTON_TEXTS.
 */
export function findThreadsDialogPostButton(
  root: ParentNode,
  options: { requireEnabled?: boolean } = {},
): HTMLElement | null {
  const { requireEnabled = false } = options;
  const isCandidate = (el: HTMLElement) =>
    isElementVisible(el) && (!requireEnabled || !isElementDisabled(el));

  const dialogs = Array.from(root.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]'));
  for (const dialog of dialogs) {
    const buttons = Array.from(dialog.querySelectorAll<HTMLElement>('button, [role="button"]'));
    const byText = buttons.find((el) => {
      if (!isCandidate(el)) return false;
      const text = normalizeLabel(el.textContent);
      const aria = normalizeLabel(el.getAttribute('aria-label'));
      return (
        THREADS_POST_BUTTON_TEXTS.includes(text as (typeof THREADS_POST_BUTTON_TEXTS)[number]) ||
        THREADS_POST_BUTTON_TEXTS.includes(aria as (typeof THREADS_POST_BUTTON_TEXTS)[number])
      );
    });
    if (byText) return byText;
  }

  for (const dialog of dialogs) {
    if (!dialog.querySelector(COMPOSER_TEXTBOX_SELECTOR)) continue;
    const visibleButtons = Array.from(dialog.querySelectorAll<HTMLElement>('button, [role="button"]'))
      .filter((el) => isElementVisible(el));
    if (visibleButtons.length === 0) continue;

    const dialogRect = dialog.getBoundingClientRect();
    const maxTop = Math.max(...visibleButtons.map((el) => el.getBoundingClientRect().top));
    if (maxTop <= 0) continue;

    const footerTextButtons = visibleButtons.filter((el) => {
      if (requireEnabled && isElementDisabled(el)) return false;
      if (el.querySelector('svg')) return false;
      if (!normalizeLabel(el.textContent)) return false;
      const rect = el.getBoundingClientRect();
      return rect.top >= maxTop - 16 && rect.top > dialogRect.top + 40;
    });
    if (footerTextButtons.length > 0) {
      return footerTextButtons[footerTextButtons.length - 1] ?? null;
    }
  }

  return null;
}
