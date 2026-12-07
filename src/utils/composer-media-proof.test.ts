import { describe, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import {
  hasVisibleMediaAttachment,
  isInteractiveUploadTrigger,
  waitForMediaProof,
} from './composer-media-proof';

function createDom(html: string): Document {
  const win = new Window();
  win.document.body.innerHTML = html;
  return win.document as unknown as Document;
}

describe('composer-media-proof', () => {
  it('excludes toolbar upload buttons even when their aria-label mentions video', () => {
    const doc = createDom(`
      <div id="composer">
        <button data-testid="openVideoBtn" aria-label="Upload video">Video</button>
        <button aria-label="動画を選択">動画</button>
        <input type="file" accept="video/*" />
      </div>
    `);
    const composer = doc.querySelector('#composer')!;
    const btn = doc.querySelector('[data-testid="openVideoBtn"]')!;

    expect(isInteractiveUploadTrigger(btn)).toBe(true);
    expect(hasVisibleMediaAttachment([composer], {
      expectVideo: true,
      extraPreviewSelectors: ['[aria-label*="video" i]'],
    })).toBe(false);
  });

  it('detects real video elements and remove-media buttons', () => {
    const docVideo = createDom(`
      <div id="composer">
        <video src="blob:https://bsky.app/123"></video>
      </div>
    `);
    expect(hasVisibleMediaAttachment([docVideo.querySelector('#composer')!], {
      expectVideo: true,
    })).toBe(true);

    const docRemove = createDom(`
      <div id="composer">
        <button aria-label="Remove video">x</button>
      </div>
    `);
    expect(hasVisibleMediaAttachment([docRemove.querySelector('#composer')!], {
      expectVideo: true,
    })).toBe(true);
  });

  it('detects blob/data image previews while ignoring profile avatars', () => {
    const docAvatarOnly = createDom(`
      <div id="composer">
        <img alt="User avatar" src="blob:https://example.com/avatar" />
      </div>
    `);
    expect(hasVisibleMediaAttachment([docAvatarOnly.querySelector('#composer')!])).toBe(false);

    const docAttached = createDom(`
      <div id="composer">
        <img alt="Attached" src="blob:https://example.com/photo-1" />
      </div>
    `);
    expect(hasVisibleMediaAttachment([docAttached.querySelector('#composer')!])).toBe(true);
  });

  it('aborts waitForMediaProof immediately when a rejection appears', async () => {
    const findRejection = vi.fn(() => 'Video exceeds maximum length');
    await expect(waitForMediaProof({
      timeoutMs: 2000,
      intervalMs: 10,
      hasPreview: () => false,
      findRejection,
    })).rejects.toThrow('Video exceeds maximum length');
    expect(findRejection).toHaveBeenCalledTimes(1);
  });

  it('resolves waitForMediaProof as soon as preview appears', async () => {
    let checks = 0;
    await expect(waitForMediaProof({
      timeoutMs: 1000,
      intervalMs: 10,
      hasPreview: () => ++checks >= 2,
    })).resolves.toBeUndefined();
    expect(checks).toBe(2);
  });

  it('throws missingErrorMessage on timeout', async () => {
    await expect(waitForMediaProof({
      timeoutMs: 30,
      intervalMs: 10,
      hasPreview: () => false,
      missingErrorMessage: 'Custom missing media error',
    })).rejects.toThrow('Custom missing media error');
  });
});
