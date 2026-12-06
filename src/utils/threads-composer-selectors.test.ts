import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import {
  findThreadsComposerTrigger,
  findThreadsDialogPostButton,
  findThreadsInlineComposerPrompt,
} from './threads-composer-selectors';

function createDoc(html: string): Document {
  const window = new Window();
  window.document.body.innerHTML = html;
  return window.document as unknown as Document;
}

function mockVisible(el: HTMLElement, rect: Partial<DOMRect> = {}) {
  const full = {
    x: rect.x ?? 0,
    y: rect.y ?? 0,
    top: rect.top ?? rect.y ?? 0,
    left: rect.left ?? rect.x ?? 0,
    width: rect.width ?? 100,
    height: rect.height ?? 36,
    right: (rect.left ?? rect.x ?? 0) + (rect.width ?? 100),
    bottom: (rect.top ?? rect.y ?? 0) + (rect.height ?? 36),
    toJSON: () => ({}),
  } as DOMRect;
  el.getClientRects = () => [full] as unknown as DOMRectList;
  el.getBoundingClientRect = () => full;
}

describe('threads-composer-selectors', () => {
  it('matches Simplified Chinese composer prompt and Post button (tutti-issues#135)', () => {
    const doc = createDoc(`
      <div>
        <div role="button" id="prompt">有什么新鲜事？</div>
        <div role="dialog" id="dlg">
          <div role="textbox" contenteditable="true"></div>
          <div role="button" id="post">发布</div>
        </div>
      </div>
    `);
    const prompt = doc.getElementById('prompt')!;
    const post = doc.getElementById('post')!;
    mockVisible(prompt);
    mockVisible(post);

    expect(findThreadsInlineComposerPrompt(doc)).toBe(prompt);
    expect(findThreadsComposerTrigger(doc)).toBe(prompt);
    expect(findThreadsDialogPostButton(doc)).toBe(post);
  });

  it('falls back to structural inline composer prompt for unlisted locales', () => {
    const doc = createDoc(`
      <div>
        <a href="/@alice"></a>
        <div role="button" id="prompt">Co nowego?</div>
        <div><div role="button" id="inline-post">Opublikuj</div></div>
      </div>
    `);
    const prompt = doc.getElementById('prompt')!;
    mockVisible(prompt, { x: 418, y: 96, width: 476, height: 36 });

    expect(findThreadsInlineComposerPrompt(doc, 'alice')).toBe(prompt);
    expect(findThreadsComposerTrigger(doc, 'alice')).toBe(prompt);
  });

  it('falls back to structural sidebar Create button via plus icon path', () => {
    const doc = createDoc(`
      <div>
        <div role="button" id="create">
          <svg><path d="M12 2a1 1 0 0 1 1 1v8h8a1 1 0 1 1 0 2h-8"></path></svg>
          <span>Utwórz</span>
        </div>
      </div>
    `);
    const create = doc.getElementById('create')!;
    mockVisible(create, { x: 19, y: 711, width: 212, height: 40 });

    expect(findThreadsComposerTrigger(doc)).toBe(create);
  });

  it('falls back to icon-less footer submit button inside composer dialog for unlisted locales', () => {
    const doc = createDoc(`
      <div role="dialog" id="dlg">
        <div role="button" id="cancel">Anuluj</div>
        <div role="textbox" contenteditable="true"></div>
        <div role="button" id="add-thread">Dodaj do wątku</div>
        <div role="button" id="options"><svg></svg>Opcje</div>
        <div role="button" id="post">Opublikuj</div>
      </div>
    `);
    const dlg = doc.getElementById('dlg')!;
    const cancel = doc.getElementById('cancel')!;
    const addThread = doc.getElementById('add-thread')!;
    const options = doc.getElementById('options')!;
    const post = doc.getElementById('post')!;

    mockVisible(dlg, { x: 350, y: 240, width: 640, height: 280 });
    mockVisible(cancel, { x: 380, y: 264, width: 60, height: 36 });
    mockVisible(addThread, { x: 439, y: 419, width: 93, height: 21 });
    mockVisible(options, { x: 383, y: 469, width: 129, height: 36 });
    mockVisible(post, { x: 901, y: 469, width: 61, height: 36 });

    expect(findThreadsDialogPostButton(doc)).toBe(post);
  });
});
