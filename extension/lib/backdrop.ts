// "Glass" backdrop: a blurred snapshot of the page you're reading, behind the panel's frosted surfaces.
// Chrome's side panel can't be see-through, so the panel shows the page's own colours instead. The image is
// downscaled and kept only in this panel's memory: never stored, never sent anywhere.
import { useEffect, useState } from 'react';

const MAX_WIDTH = 480; // it's going to be blurred heavily: a small image is plenty
const REFRESH_MS = 8000; // catches scrolling and video; Chrome allows ~2 captures per second

async function downscale(dataUrl: string): Promise<string> {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const scale = Math.min(1, MAX_WIDTH / img.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.7);
}

/** Snapshot of the window's visible tab, or null where Chrome doesn't allow it (chrome://, Web Store,
 *  no site access yet). */
export async function snapshot(windowId: number): Promise<string | null> {
  try {
    return await downscale(await browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 60 }));
  } catch {
    return null;
  }
}

const reducedTransparency = () =>
  typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-transparency: reduce)').matches;

/** Refreshes on tab change / page load (`trigger`), on window focus, and every few seconds while visible. */
export function usePageBackdrop(trigger: string | null): string | null {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    if (reducedTransparency()) return; // OS accessibility setting: keep the plain frosted backdrop
    let cancelled = false;
    let windowId: number | undefined;
    const take = async () => {
      if (document.visibilityState !== 'visible') return;
      windowId ??= (await browser.windows.getCurrent()).id;
      if (windowId === undefined) return;
      const shot = await snapshot(windowId);
      if (!cancelled) setImage((prev) => shot ?? (trigger ? null : prev));
    };
    const first = setTimeout(() => void take(), 350); // let the page paint first
    const timer = setInterval(() => void take(), REFRESH_MS);
    const onFocus = () => void take();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [trigger]);
  return image;
}
