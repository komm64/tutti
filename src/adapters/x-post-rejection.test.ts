// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createXRejectionMonitor, findXRejectionToast } from './x-post-rejection';

function page(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

const REFUSED = '<div data-testid="toast"><span>Whoops! You already said that.</span></div>';
const ACCEPTED = '<div data-testid="toast">Your post was sent. <a href="/me/status/1">View</a></div>';

describe('X post rejection', () => {
  it('reads the refusal and ignores the toast of an accepted post', () => {
    expect(findXRejectionToast(page(REFUSED))).toBe('Whoops! You already said that.');
    expect(findXRejectionToast(page(ACCEPTED))).toBeNull();
    expect(findXRejectionToast(page('<main></main>'))).toBeNull();
  });

  it('reports only a refusal that stays while the draft is open', () => {
    const check = createXRejectionMonitor(() => true, page(REFUSED));
    expect([check(), check(), check()]).toEqual([null, null, 'Whoops! You already said that.']);
  });

  it('never reports once the composer has closed', () => {
    const check = createXRejectionMonitor(() => false, page(REFUSED));
    expect([check(), check(), check(), check()]).toEqual([null, null, null, null]);
  });
});
