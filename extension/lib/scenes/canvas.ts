// An off-screen canvas that works on the page and in a worker: OffscreenCanvas where there is one (Chrome, both
// places), a <canvas> element otherwise. Null when neither can draw (tests in jsdom): callers then draw directly.

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export function makeCanvas(width: number, height: number): { canvas: AnyCanvas; ctx: CanvasRenderingContext2D } | null {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    // the 2D APIs used here are the same on both: one type for the scenes' code
    return ctx ? { canvas, ctx: ctx as unknown as CanvasRenderingContext2D } : null;
  }
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  return ctx ? { canvas, ctx } : null;
}
