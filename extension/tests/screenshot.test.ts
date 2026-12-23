import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureErrorMessage, captureScreenshot, dataUrlBytes, fitWithin, MAX_SIDE, ScreenshotError } from '@/lib/screenshot';

describe('screenshot', () => {
  afterEach(() => vi.restoreAllMocks());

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

  it('explains failures in plain words', () => {
    expect(captureErrorMessage(new Error("Either the '<all_urls>' or 'activeTab' permission is required."))).toMatch(/permission/);
    expect(captureErrorMessage(new Error('Cannot access contents of url "chrome://settings/".'))).toMatch(/doesn't allow/);
    expect(captureErrorMessage(new Error('This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.'))).toMatch(/moment/);
    expect(captureErrorMessage('weird')).toMatch(/Couldn't take/);
  });

  it("won't capture a tab that isn't the one on screen", async () => {
    vi.spyOn(browser.tabs, 'get').mockResolvedValue({ id: 5, windowId: 1, active: false } as never);
    const capture = vi.spyOn(browser.tabs, 'captureVisibleTab');
    await expect(captureScreenshot(5)).rejects.toThrow(ScreenshotError);
    await expect(captureScreenshot(5)).rejects.toThrow(/Switch to the page/);
    expect(capture).not.toHaveBeenCalled();
  });

  it('turns a refused capture into a ScreenshotError', async () => {
    vi.spyOn(browser.tabs, 'get').mockResolvedValue({ id: 5, windowId: 1, active: true } as never);
    vi.spyOn(browser.tabs, 'captureVisibleTab').mockRejectedValue(new Error('Cannot access contents of url "chrome://newtab/".'));
    await expect(captureScreenshot(5)).rejects.toThrow("Chrome doesn't allow screenshots of this page.");
  });
});
