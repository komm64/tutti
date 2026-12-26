// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { MISSKEY_SELECTORS } from '../adapters/misskey';
import {
  createMisskeySubmitMonitor,
  findMisskeyPostForm,
  hasMisskeyAttachments,
} from './misskey-composer';

// Shape of MkPostForm / MkUploaderItems on misskey.io 2026.7.0-io.4a.
function render(items = '', options = { submitDisabled: false, editorDisabled: false }): void {
  document.body.innerHTML = `
    <nav><button class="_button"><span>ノート</span></button></nav>
    <div id="form">
      <header><button class="_button" data-testid="post-form-submit"
        ${options.submitDisabled ? 'disabled' : ''}><span>ノート</span></button></header>
      <div><textarea data-testid="post-form-text" ${options.editorDisabled ? 'disabled' : ''}>hi</textarea></div>
      <div>${items}</div>
    </div>`;
}

const row = (type: string): string => `
  <div class="xYz12"><div><span>clip</span><span>.mov</span></div>
  <div><span>${type}</span><span>4.5MB</span></div></div>`;

const form = (): HTMLElement => findMisskeyPostForm(MISSKEY_SELECTORS)!;

describe('Misskey attachments', () => {
  beforeEach(() => render());

  it('finds the form that owns both the editor and submit', () => {
    expect(form().id).toBe('form');
  });

  it('still sees an open composer when a fork has another submit button', () => {
    document.body.innerHTML = '<div><textarea>hi</textarea><a>Send</a></div>';
    expect(form()).toBe(document.body);
    expect(createMisskeySubmitMonitor(MISSKEY_SELECTORS).isSettled()).toBe(false);
  });

  it('accepts a staged video that has not been uploaded yet', () => {
    expect(hasMisskeyAttachments(form(), ['video/quicktime'])).toBe(false);
    render(row('video/quicktime'));
    expect(hasMisskeyAttachments(form(), ['video/quicktime'])).toBe(true);
  });

  it('requires every image, staged or already on the drive', () => {
    const types = ['image/png', 'image/png'];
    render(row('image/png'));
    expect(hasMisskeyAttachments(form(), types)).toBe(false);
    render(`${row('image/png')}<div data-id="abc"></div>`);
    expect(hasMisskeyAttachments(form(), types)).toBe(true);
  });
});

describe('Misskey submit monitor', () => {
  const poll = (monitor: ReturnType<typeof createMisskeySubmitMonitor>, times: number): boolean => {
    let aborted = false;
    for (let i = 0; i < times; i += 1) aborted = monitor.isUploadAborted();
    return aborted;
  };

  it('settles only when the share form is gone', () => {
    render();
    const monitor = createMisskeySubmitMonitor(MISSKEY_SELECTORS);
    expect(monitor.isSettled()).toBe(false);
    document.body.innerHTML = '<button>閉じる</button>';
    expect(monitor.isSettled()).toBe(true);
    expect(monitor.isUploadAborted()).toBe(false);
  });

  it('keeps waiting through a long upload and before the click registers', () => {
    render();
    const monitor = createMisskeySubmitMonitor(MISSKEY_SELECTORS);
    expect(poll(monitor, 5)).toBe(false);
    render('', { submitDisabled: true, editorDisabled: false });
    expect(poll(monitor, 200)).toBe(false);
  });

  it('reports an upload that ended without sending the note', () => {
    render('', { submitDisabled: true, editorDisabled: false });
    const monitor = createMisskeySubmitMonitor(MISSKEY_SELECTORS);
    poll(monitor, 1);
    render();
    expect(poll(monitor, 2)).toBe(false);
    expect(poll(monitor, 1)).toBe(true);
  });

  it('does not call a note that may have been sent an upload failure', () => {
    render('', { submitDisabled: true, editorDisabled: false });
    const monitor = createMisskeySubmitMonitor(MISSKEY_SELECTORS);
    poll(monitor, 1);
    render('', { submitDisabled: true, editorDisabled: true });
    poll(monitor, 1);
    render();
    expect(poll(monitor, 10)).toBe(false);
  });
});
