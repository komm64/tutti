/** UI labels follow the account / browser language (tutti-issues#111). */
const ICON_LABELS = ['New post', '新規投稿', 'Crear', 'Nuevo', 'Создать', '새 게시물', 'منشور جديد'];
const BUTTON_LABELS = ['New post', '新規投稿', 'Create', 'إنشاء'];
const CLICKABLE = ['a', 'button', '[role="link"]', '[role="button"]'];

/**
 * Finds the sidebar "Create" control. The sidebar has icons without text, so
 * the SVG label is the most reliable hint; matches are exact so that similar
 * items such as "Create story" are never picked.
 */
export function findInstagramCreateTrigger(root: ParentNode = document): HTMLElement | null {
  for (const label of ICON_LABELS) {
    const clickable = root.querySelector(`svg[aria-label="${label}"]`)
      ?.closest<HTMLElement>(CLICKABLE.join(', '));
    if (clickable) return clickable;
  }
  for (const label of BUTTON_LABELS) {
    const clickable = root.querySelector<HTMLElement>(
      CLICKABLE.map((selector) => `${selector}[aria-label="${label}"]`).join(', '),
    );
    if (clickable) return clickable;
  }
  return null;
}
