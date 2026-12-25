/** UI labels follow the account / browser language (tutti-issues#111). */
const ICON_LABELS = ['New post', '新規投稿', 'Crear', 'Nuevo', 'Создать', '새 게시물', 'منشور جديد'];
const BUTTON_LABELS = ['New post', '新規投稿', 'Create', 'إنشاء'];
/** The "Post" entry, in the menu that Create opens or directly in the sidebar. */
export const INSTAGRAM_POST_LABELS = ['Post', '投稿', 'Publicación', 'Publication', 'منشور'];
const CLICKABLE = ['a', 'button', '[role="link"]', '[role="button"]'];

/**
 * Finds the sidebar "Create" control. The sidebar has icons without text, so
 * the SVG label is the most reliable hint; matches are exact so that similar
 * items such as "Create story" are never picked.
 *
 * Some accounts have no Create control: the sidebar lists Post / Live video /
 * Ad in a role="group" and Post opens the composer itself (tutti-issues#149).
 * The group scope keeps profile tabs with the same label out.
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
  for (const label of INSTAGRAM_POST_LABELS) {
    const clickable = root.querySelector(`[role="group"] svg[aria-label="${label}"]`)
      ?.closest<HTMLElement>(CLICKABLE.join(', '));
    if (clickable) return clickable;
  }
  return null;
}
