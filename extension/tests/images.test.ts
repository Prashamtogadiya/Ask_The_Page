import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataUrlBytes, fileProblem, fitWithin, ImageError, imagesInPaste, MAX_SIDE, prepareImage } from '@/lib/images';

const file = (type: string, size = 10, name = 'x') => new File([new Uint8Array(size)], name, { type });
const clipboard = (text: string, files: File[]) => ({
  getData: (t: string) => (t === 'text/plain' ? text : ''),
  files: files as unknown as FileList,
});

describe('attached images', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('scales the long side down to the limit, keeps the shape, never scales up', () => {
    expect(fitWithin(3840, 2160)).toEqual({ width: MAX_SIDE, height: 900 });
    expect(fitWithin(1080, 2400)).toEqual({ width: 720, height: MAX_SIDE });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(0, 0)).toEqual({ width: 1, height: 1 });
  });

  it('measures the bytes in a data URL', () => {
    const url = (bytes: number[]) => `data:image/jpeg;base64,${btoa(String.fromCharCode(...bytes))}`;
    for (const n of [0, 1, 2, 3, 4, 5, 100]) expect(dataUrlBytes(url(Array.from({ length: n }, (_, i) => i)))).toBe(n);
  });

  it('refuses what is not a picture, SVG, empty and huge files before reading them', () => {
    expect(fileProblem(file('image/png'))).toBeNull();
    expect(fileProblem(file('image/heic'))).toBeNull(); // tried; refused only if the browser can't decode it
    expect(fileProblem(file('application/pdf'))).toMatch(/Only images/);
    expect(fileProblem(file(''))).toMatch(/Only images/);
    expect(fileProblem(file('image/svg+xml'))).toMatch(/SVG/);
    expect(fileProblem({ type: 'image/png', size: 0 })).toMatch(/empty/);
    expect(fileProblem({ type: 'image/png', size: 26_000_000 })).toMatch(/too large/);
  });

  it('takes images from a paste, but text wins (copied Excel or Word cells carry a picture too)', () => {
    const png = file('image/png');
    expect(imagesInPaste(clipboard('', [png]))).toEqual([png]); // a snip or a copied image
    expect(imagesInPaste(clipboard('  ', [png]))).toEqual([png]);
    expect(imagesInPaste(clipboard('A1\tB1', [png]))).toEqual([]); // cells: the user meant the text
    expect(imagesInPaste(clipboard('', [file('text/plain'), png]))).toEqual([png]);
    expect(imagesInPaste(clipboard('hello', []))).toEqual([]);
  });

  it("explains an image the browser can't decode", async () => {
    vi.stubGlobal('createImageBitmap', () => Promise.reject(new DOMException('The source image could not be decoded.')));
    await expect(prepareImage(file('image/heic'))).rejects.toThrow(ImageError);
    await expect(prepareImage(file('image/heic'))).rejects.toThrow(/couldn't be read/);
  });

  it('never decodes a refused file', async () => {
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    await expect(prepareImage(file('image/svg+xml'))).rejects.toThrow(/SVG/);
    expect(decode).not.toHaveBeenCalled();
  });
});
