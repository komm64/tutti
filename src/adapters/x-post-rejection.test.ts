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
    const root = page('');
    const check = createXRejectionMonitor(() => true, root);
    root.innerHTML = REFUSED;
    expect([check(), check(), check()]).toEqual([null, null, 'Whoops! You already said that.']);
  });

  it('ignores a toast shown before the click until its message changes', () => {
    const root = page(REFUSED);
    const check = createXRejectionMonitor(() => true, root);
    expect([check(), check(), check()]).toEqual([null, null, null]);
    root.querySelector('span')!.textContent = 'You are over the daily limit.';
    expect([check(), check(), check()]).toEqual([null, null, 'You are over the daily limit.']);
  });

  it('starts counting again when the message changes', () => {
    const root = page('');
    const check = createXRejectionMonitor(() => true, root);
    root.innerHTML = '<div data-testid="toast">Uploading…</div>';
    expect([check(), check()]).toEqual([null, null]);
    root.innerHTML = REFUSED;
    expect([check(), check(), check()]).toEqual([null, null, 'Whoops! You already said that.']);
  });

  it('never reports once the composer has closed', () => {
    const root = page('');
    const check = createXRejectionMonitor(() => false, root);
    root.innerHTML = REFUSED;
    expect([check(), check(), check(), check()]).toEqual([null, null, null, null]);
  });
});
