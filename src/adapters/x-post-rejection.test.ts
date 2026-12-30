// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createXRejectionMonitor, findXRejectionToast, POLLS_AFTER_REJECTION } from './x-post-rejection';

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

  const SAID = 'Whoops! You already said that.';
  /** Polls until the monitor reports, or gives up; returns the poll count too. */
  function poll(check: () => string | null, max = 60): [string | null, number] {
    for (let count = 1; count <= max; count += 1) {
      const message = check();
      if (message) return [message, count];
    }
    return [null, max];
  }

  it('reports a refusal after giving an accepted post time to appear', () => {
    const root = page('');
    const check = createXRejectionMonitor(() => true, root);
    root.innerHTML = REFUSED;
    expect([check(), check(), check()]).toEqual([null, null, null]);
    root.innerHTML = '';
    expect(poll(check)).toEqual([SAID, POLLS_AFTER_REJECTION]);
  });

  it('ignores a toast shown before the click until its message changes', () => {
    const root = page(REFUSED);
    const check = createXRejectionMonitor(() => true, root);
    expect(poll(check)[0]).toBeNull();
    root.querySelector('span')!.textContent = 'You are over the daily limit.';
    expect(poll(check)[0]).toBe('You are over the daily limit.');
  });

  it('needs the same message on every poll', () => {
    const root = page('');
    const check = createXRejectionMonitor(() => true, root);
    root.innerHTML = '<div data-testid="toast">Uploading…</div>';
    check();
    check();
    root.innerHTML = REFUSED;
    expect(poll(check)).toEqual([SAID, 3 + POLLS_AFTER_REJECTION]);
  });

  it('never reports once the composer has closed', () => {
    const root = page('');
    let open = true;
    const check = createXRejectionMonitor(() => open, root);
    root.innerHTML = REFUSED;
    for (let i = 0; i < 5; i += 1) expect(check()).toBeNull();
    open = false;
    expect(poll(check)[0]).toBeNull();
  });
});
