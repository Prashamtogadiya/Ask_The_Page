// "Include a screenshot": what's on screen in the page's tab, for questions about charts, images and canvas pages
// (Google Docs, Figma, maps) whose content isn't in the page text. Captured only when the user sends a question
// with the screenshot switched on, sent once with that question, and never stored (here or on the backend).
//
// chrome.tabs.captureVisibleTab: the visible area of the window's active tab, at most 2 calls a second; it needs
// the "<all_urls>" host permission (the panel already asks for it to read pages) or activeTab.

export const MAX_SIDE = 1600; // px: plenty for reading charts and text; the vision model scales images down anyway
export const MAX_BYTES = 2_500_000; // the backend accepts up to 3 MB

/** The size to draw at: the long side at most `max`, aspect kept, never upscaled. */
export function fitWithin(width: number, height: number, max = MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Bytes encoded by a base64 data URL. */
export function dataUrlBytes(dataUrl: string): number {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

export class ScreenshotError extends Error {}

/** A user-facing reason for a failed capture. */
export function captureErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/permission|activeTab|all_urls/i.test(msg)) return 'Chrome needs permission to read pages before it can take a screenshot.';
  if (/cannot access|chrome:\/\/|edge:\/\/|webstore|devtools/i.test(msg)) return "Chrome doesn't allow screenshots of this page.";
  if (/MAX_CAPTURE|per second|quota/i.test(msg)) return 'Too many screenshots at once. Try again in a moment.';
  return "Couldn't take a screenshot of this page.";
}

const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(blob);
  });

/** Scale a captured image down to MAX_SIDE and re-encode as JPEG, lowering the quality until it fits MAX_BYTES. */
export async function shrink(dataUrl: string): Promise<string> {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const { width, height } = fitWithin(bitmap.width, bitmap.height);
  if (width === bitmap.width && dataUrlBytes(dataUrl) <= MAX_BYTES) {
    bitmap.close();
    return dataUrl;
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new ScreenshotError("Couldn't take a screenshot of this page.");
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  for (const quality of [0.85, 0.7, 0.55, 0.4]) {
    const out = await toDataUrl(await canvas.convertToBlob({ type: 'image/jpeg', quality }));
    if (dataUrlBytes(out) <= MAX_BYTES) return out;
  }
  throw new ScreenshotError('The screenshot is too large to send.');
}

/** Capture what's on screen in the page's tab, ready to send (a JPEG data URL). The tab must be the one showing
 *  in its window: captureVisibleTab captures whatever tab is in front, which must be the page being asked about. */
export async function captureScreenshot(tabId: number): Promise<string> {
  let raw: string;
  try {
    const tab = await browser.tabs.get(tabId);
    if (!tab.active) throw new ScreenshotError('Switch to the page\'s tab to include a screenshot of it.');
    raw = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 });
  } catch (e) {
    if (e instanceof ScreenshotError) throw e;
    throw new ScreenshotError(captureErrorMessage(e));
  }
  try {
    return await shrink(raw);
  } catch (e) {
    if (e instanceof ScreenshotError) throw e;
    throw new ScreenshotError("Couldn't take a screenshot of this page."); // e.g. an image the browser can't decode
  }
}
