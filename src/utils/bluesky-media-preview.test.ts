import { Window } from 'happy-dom';
import { describe, expect, it } from 'vitest';
import { hasBlueskyMediaPreview } from './bluesky-media-preview';

function createDoc(html: string): Document {
  const window = new Window();
  window.document.body.innerHTML = html;
  return window.document as unknown as Document;
}

function mockVisible(el: HTMLElement, width = 120, height = 80) {
  const rect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    width,
    height,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  } as DOMRect;
  el.getBoundingClientRect = () => rect;
}

describe('hasBlueskyMediaPreview', () => {
  it('does not treat composer toolbar video/media picker buttons as attached previews (tutti-issues#139)', () => {
    const doc = createDoc(`
      <div data-testid="composer">
        <div contenteditable="true">hello</div>
        <button data-testid="openVideoBtn" aria-label="Upload video">Video</button>
        <button data-testid="openGalleryBtn" aria-label="Select media">Media</button>
        <button aria-label="動画を選択">動画</button>
      </div>
    `);
    for (const btn of doc.querySelectorAll('button')) {
      mockVisible(btn, 36, 36);
    }

    expect(hasBlueskyMediaPreview(doc)).toBe(false);
  });

  it('detects an actual visible video element inside the composer', () => {
    const doc = createDoc(`
      <div data-testid="composer">
        <video id="vid" src="blob:https://bsky.app/123"></video>
      </div>
    `);
    mockVisible(doc.getElementById('vid')!, 240, 135);

    expect(hasBlueskyMediaPreview(doc)).toBe(true);
  });

  it('detects explicit video upload progress text', () => {
    const doc = createDoc(`
      <div data-testid="composer">
        <div>Uploading video...</div>
      </div>
    `);

    expect(hasBlueskyMediaPreview(doc)).toBe(true);
  });

  it('detects an explicit Remove video button', () => {
    const doc = createDoc(`
      <div data-testid="composer">
        <button id="rm" aria-label="Remove video">x</button>
      </div>
    `);
    mockVisible(doc.getElementById('rm')!, 24, 24);

    expect(hasBlueskyMediaPreview(doc)).toBe(true);
  });
});
