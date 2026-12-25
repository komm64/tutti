// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { findInstagramCreateTrigger } from './instagram-create-trigger';

function sidebar(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

describe('findInstagramCreateTrigger', () => {
  it('returns null while the sidebar is not rendered', () => {
    expect(findInstagramCreateTrigger(sidebar('<div id="splash"></div>'))).toBeNull();
  });

  it('finds the control through its icon label', () => {
    const root = sidebar('<a id="create" href="#"><svg aria-label="新規投稿"></svg></a>');
    expect(findInstagramCreateTrigger(root)?.id).toBe('create');
  });

  it('finds the control through its own label', () => {
    const root = sidebar('<div id="create" role="button" aria-label="Create"></div>');
    expect(findInstagramCreateTrigger(root)?.id).toBe('create');
  });

  it('ignores similar items', () => {
    expect(findInstagramCreateTrigger(sidebar('<button aria-label="Create story"></button>'))).toBeNull();
  });
});
