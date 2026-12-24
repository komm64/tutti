import { afterEach, describe, expect, it, vi } from 'vitest';
import { adapters } from '../adapters/registry';
import { postViaApi } from '../api/mastodon';
import {
  packAttachmentForTransfer,
  resolveAttachmentToBase64,
  resolveAttachmentToBase64ViaMessage,
} from '../utils/attachment';
import { letterboxImagesForInstagram, maybeResizeImagesForPlatform } from './media-preprocess';

vi.mock('../utils/binary-transfer', () => ({
  putBinary: vi.fn(async () => 'test-transfer'),
  getBinary: vi.fn(async () => new Uint8Array([1])),
}));
vi.mock('../utils/image-resize', () => ({ resizeImageInSW: async () => 'AQ==' }));
vi.mock('../utils/image-letterbox', () => ({
  letterboxToSquare: async () => ({ changed: true, data: 'Ag==', type: 'image/jpeg' }),
}));

const alt = 'A green hill at dusk 🌙';
const image = { name: 'scene.png', type: 'image/png', alt };
const ref = { ...image, dataRef: 'test-transfer', bytes: 7_000_000 };

describe('attachment description continuity', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the description without embedding large bytes on the wire', async () => {
    const packed = await packAttachmentForTransfer({ ...image, data: 'AAAA'.repeat(1_750_000) });
    expect(packed).toMatchObject({ dataRef: 'test-transfer', alt });
    expect(packed.data).toBeUndefined();
  });

  it('keeps the description through both materialization paths', async () => {
    vi.stubGlobal('browser', { runtime: {
      sendMessage: async () => ({ chunk: 'AQ==', totalSize: 1, end: 1 }),
    } });
    for (const read of [resolveAttachmentToBase64, resolveAttachmentToBase64ViaMessage]) {
      const materialized = await read(ref);
      expect(materialized).toMatchObject({ data: 'AQ==', alt });
      expect(materialized.dataRef).toBeUndefined();
    }
  });

  it('sends the original description with the resized bytes, not the stale transfer', async () => {
    const [resized] = await maybeResizeImagesForPlatform(adapters.mastodon!, [{ ...image, data: 'AA==' }]);
    const fetchMock = vi.fn(async (url: string, _init: RequestInit) => new Response(JSON.stringify(
      url.endsWith('/media') ? { id: '1' } : { url: 'https://example.test/@user/1' },
    )));
    vi.stubGlobal('fetch', fetchMock);
    const result = await postViaApi({ instance: 'https://example.test', accessToken: 'fixture' }, {
      text: 'caption', images: [resized!],
    });
    expect(result.success).toBe(true);
    const form = fetchMock.mock.calls[0]![1].body as FormData;
    expect(form.get('description')).toBe(alt);
    expect(Array.from(new Uint8Array(await (form.get('file') as Blob).arrayBuffer()))).toEqual([1]);
  });

  it('keeps alt when letterboxing a materialized image', async () => {
    const [out] = await letterboxImagesForInstagram([ref]);
    expect(out).toMatchObject({ data: 'Ag==', alt });
    expect(out?.dataRef).toBeUndefined();
    expect(out?.bytes).not.toBe(ref.bytes);
  });
});
