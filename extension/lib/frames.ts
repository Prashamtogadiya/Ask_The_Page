// Pages whose content is another document shown inside them: a Claude artifact, a notebook's output, an embedded report
// or form. The page itself then holds only a menu, so its big frames are read too (lib/page.ts asks Chrome for them).
// Ordinary pages are left exactly as they were: small frames (ads, widgets) and frames in an article aren't read.
import type { ExtractResult } from '@/entrypoints/extract';

/** The page's own window, as the extractor saw it. */
export interface Layout {
  bigFrame: boolean; // a frame fills a good part of the window
  scrolls: boolean; // a document you scroll through; false: an app that fills the window (Claude, a dashboard)
  drawn?: boolean; // most of the window is a canvas: a picture, whose text can't be read (lib/little-text.ts)
}

/** One document of a tab: the page (frameId 0) or a frame in it, however deep. */
export interface FrameInfo {
  frameId: number;
  w: number;
  h: number;
  chars: number; // its visible text
}

export const MIN_SHARE = 0.25; // of the window: smaller frames are ads and widgets
export const MIN_FRAME_CHARS = 200;
const MAX_FRAMES = 3;
const MAX_CHARS = 300_000;
const NOTHING = 80; // less prose than this: the page itself says nothing
const THIN = 500; // less than this: a short page, where a big frame is worth reading as well

/** How much of a page's Markdown is prose: links are left out, because a page of nothing but links is a menu. */
export function proseChars(markdown: string): number {
  return markdown
    .replace(/!?\[(?:[^[\]]|\[[^\]]*\])*\]\([^)]*\)/g, '')
    .replace(/[#*_|>`\-\s]+/g, ' ')
    .trim().length;
}

export const saysNothing = (top: ExtractResult): boolean => proseChars(top.markdown) < NOTHING;

/** Could this page's content be in a frame? (No: nothing more is asked of the page.) */
export function mayHoldFrames(top: ExtractResult): boolean {
  if (saysNothing(top)) return true;
  return !!top.layout?.bigFrame && (!top.layout.scrolls || proseChars(top.markdown) < THIN);
}

/** How much of the window (w × h) a frame can fill. A frame taller than the window fills its height once. */
export function share(f: { w: number; h: number }, view: { w: number; h: number }): number {
  const area = view.w * view.h;
  return area > 0 ? (Math.min(f.w, view.w) * Math.min(f.h, view.h)) / area : 0;
}

/** The frames worth reading, the one with the most text first; and whether a big one is still empty (loading). */
export function pickFrames(all: FrameInfo[]): { picked: FrameInfo[]; loading: boolean } {
  const view = all.find((f) => f.frameId === 0);
  if (!view) return { picked: [], loading: false };
  const big = all.filter((f) => f.frameId !== 0 && share(f, view) >= MIN_SHARE);
  const picked = big.filter((f) => f.chars >= MIN_FRAME_CHARS).sort((a, b) => b.chars - a.chars);
  return { picked: picked.slice(0, MAX_FRAMES), loading: !picked.length && big.length > 0 };
}

/** The page together with what its frames say. A menu around the content is dropped; real text of the page is kept. */
export function withFrames(top: ExtractResult, frames: ExtractResult[]): ExtractResult {
  const inner = frames.filter((f) => f.markdown.trim());
  if (!inner.length) return top;
  const prose = proseChars(top.markdown);
  // text found by Defuddle is the page's main content; found by a fallback, it may be the menus and buttons
  const keepTop =
    top.method === 'defuddle' ? prose >= NOTHING : prose > inner.reduce((n, f) => n + proseChars(f.markdown), 0);
  const parts = inner.map((f) => {
    const title = f.title.trim();
    return title && !top.title.includes(title) ? `## ${title}\n\n${f.markdown.trim()}` : f.markdown.trim();
  });
  const markdown = [...(keepTop ? [top.markdown.trim()] : []), ...parts].join('\n\n');
  return {
    ...top,
    ...(top.layout ? { layout: { ...top.layout, drawn: top.layout.drawn || inner.some((f) => f.layout?.drawn) } } : {}),
    markdown: markdown.slice(0, MAX_CHARS),
    method: keepTop ? top.method : inner[0]!.method,
    truncated: top.truncated || inner.some((f) => f.truncated) || markdown.length > MAX_CHARS,
    selection: top.selection || (inner.find((f) => f.selection)?.selection ?? ''),
    metadata: keepTop
      ? top.metadata
      : { ...top.metadata, description: inner[0]!.metadata.description, language: inner[0]!.metadata.language ?? top.metadata.language },
  };
}
