// How the app talks to the animated background without knowing about it: a tiny event channel (a question
// was sent, an answer is done), where the messages are on screen, and where events come from.
import type { Rect, SceneEventKind, TextLayout } from './engine';

export type { TextLayout };

type Listener = (kind: SceneEventKind, at: { x: number; y: number }) => void;
const listeners = new Set<Listener>();

/** Tell the background that something happened at a point (CSS px). No-op when no scene is running. */
export function sceneEvent(kind: SceneEventKind, at: { x: number; y: number } | null): void {
  if (!at) return;
  for (const l of listeners) l(kind, at);
}

export function onSceneEvent(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Where a ripple starts: the top middle of the message box (`el`), or the bottom middle of the panel. */
export function originOf(el: Element | null | undefined): { x: number; y: number } | null {
  if (typeof window === 'undefined') return null;
  const r = el?.getBoundingClientRect();
  if (!r || (!r.width && !r.height)) return { x: window.innerWidth / 2, y: window.innerHeight - 40 };
  return { x: r.left + r.width / 2, y: r.top };
}

/** The part of the panel the messages cover right now: from the first message to the last, clipped to the
 *  scrolling area (only what's on screen). Null when there are no messages or none is in view. Only the message
 *  items count: the list also holds helpers of its own (the scroller adds an empty element after the messages, at
 *  the top left), which would otherwise stretch or cut the area. */
export function messageArea(root: ParentNode = document): Rect | null {
  const viewport = root.querySelector('[data-slot=message-scroller-viewport]');
  const items = viewport?.querySelectorAll('[data-slot=message-scroller-content] > [data-slot=message-scroller-item]');
  if (!viewport || !items?.length) return null;
  const v = viewport.getBoundingClientRect();
  const a = items[0]!.getBoundingClientRect();
  const b = items[items.length - 1]!.getBoundingClientRect();
  const top = Math.max(v.top, Math.min(a.top, b.top));
  const bottom = Math.min(v.bottom, Math.max(a.bottom, b.bottom));
  const left = Math.max(v.left, Math.min(a.left, b.left));
  const right = Math.min(v.right, Math.max(a.right, b.right));
  if (bottom - top < 1 || right - left < 1) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

// The theme reveal and the background worker: a new scene's first frame is drawn in the worker, a moment after the
// page has switched theme. The reveal waits for it (briefly), so its circle never opens onto an empty canvas.
let switching: Promise<void> | null = null;

/** The background is switching scene; `drawn` settles once the new scene's first frame is on the canvas. */
export function sceneSwitching(drawn: Promise<void>): void {
  switching = drawn;
  void drawn.finally(() => {
    if (switching === drawn) switching = null;
  });
}

/** Resolves when the background's new scene is drawn, or after `timeoutMs` at most (never holds a reveal up long). */
export function sceneSettled(timeoutMs = 300): Promise<void> {
  const s = switching;
  if (!s) return Promise.resolve();
  return Promise.race([s, new Promise<void>((r) => setTimeout(r, timeoutMs))]);
}

// ---------------------------------------------------------------- the shape of the text (the fade follows it)
/** Where the messages are: `block` from the first message to the last (animals keep out of it), and `lines`, the
 *  text itself: a box per line of text, and whole boxes for bubbles, code, tables, images, icons and buttons. The
 *  fade behind the messages covers only the lines, so the art still shows between paragraphs, beside short lines and
 *  in the margins. `lines` is null when there are too many to be worth it (the block is faded instead). */

const ITEMS = '[data-slot=message-scroller-content] > [data-slot=message-scroller-item]';
// faded as whole boxes: things with a fill or small marks of their own, where a line box wouldn't do
const WHOLE = '[data-slot=bubble-content], pre, table, img, svg, button, input, textarea, [role=alert]';
const MAX_LINES = 600;

/** Boxes on the same line, close together, become one (fewer shapes to fade, and no slivers between words). */
function mergeLines(rects: Rect[]): Rect[] {
  rects.sort((a, b) => a.y - b.y || a.x - b.x);
  const out: Rect[] = [];
  for (const r of rects) {
    const last = out[out.length - 1];
    if (last) {
      const overlapY = Math.min(last.y + last.h, r.y + r.h) - Math.max(last.y, r.y);
      const gapX = r.x - (last.x + last.w);
      if (overlapY > Math.min(last.h, r.h) * 0.5 && gapX < 14 && r.x + r.w > last.x - 14) {
        const x = Math.min(last.x, r.x);
        const y = Math.min(last.y, r.y);
        last.w = Math.max(last.x + last.w, r.x + r.w) - x;
        last.h = Math.max(last.y + last.h, r.y + r.h) - y;
        last.x = x;
        last.y = y;
        continue;
      }
    }
    out.push({ ...r });
  }
  return out;
}

export function textLayout(root: Document = document): TextLayout | null {
  const block = messageArea(root);
  const viewport = root.querySelector('[data-slot=message-scroller-viewport]');
  if (!block || !viewport) return null;
  const v = viewport.getBoundingClientRect();
  const rects: Rect[] = [];
  const add = (r: DOMRect | Rect) => {
    const x = 'left' in r ? r.left : r.x;
    const y = 'top' in r ? r.top : r.y;
    const w = 'width' in r ? r.width : r.w;
    const h = 'height' in r ? r.height : r.h;
    const top = Math.max(v.top, y);
    const bottom = Math.min(v.bottom, y + h);
    const left = Math.max(v.left, x);
    const right = Math.min(v.right, x + w);
    if (bottom - top >= 1 && right - left >= 1) rects.push({ x: left, y: top, w: right - left, h: bottom - top });
  };
  const range = root.createRange();
  for (const item of viewport.querySelectorAll(ITEMS)) {
    const r = item.getBoundingClientRect();
    if (r.bottom < v.top || r.top > v.bottom) continue; // not on screen
    for (const el of item.querySelectorAll(WHOLE)) add(el.getBoundingClientRect());
    const walker = root.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.nodeValue?.trim() || n.parentElement?.closest(WHOLE)) continue; // blank, or inside a whole box
      range.selectNodeContents(n);
      for (const line of range.getClientRects()) add(line);
      if (rects.length > MAX_LINES * 2) return { block, lines: null };
    }
  }
  const lines = mergeLines(rects);
  return { block, lines: lines.length > MAX_LINES ? null : lines };
}

/** Follows the text layout without measuring it every frame: it's measured again only after something that can move
 *  or change it (a scroll, a resize, the messages changing), at most once a frame. */
export function trackText(measure: () => TextLayout | null = textLayout) {
  let dirty = true;
  let last: TextLayout | null = null;
  let watched: Element | null = null;
  const mark = () => {
    dirty = true;
  };
  const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(mark) : null;
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(mark) : null;
  const watch = () => {
    const viewport = document.querySelector('[data-slot=message-scroller-viewport]');
    if (viewport === watched) return;
    mo?.disconnect();
    ro?.disconnect();
    watched = viewport;
    dirty = true;
    if (!viewport) return;
    mo?.observe(viewport, { childList: true, subtree: true, characterData: true, attributes: true });
    ro?.observe(viewport);
    const content = viewport.querySelector('[data-slot=message-scroller-content]');
    if (content) ro?.observe(content);
  };
  document.addEventListener('scroll', mark, { capture: true, passive: true });
  window.addEventListener('resize', mark);
  return {
    /** The layout now (measured again only if something changed). `fresh`: whether it was. */
    get(): { layout: TextLayout | null; fresh: boolean } {
      watch(); // a new chat brings a new message list: follow it
      if (!dirty) return { layout: last, fresh: false };
      dirty = false;
      last = measure();
      return { layout: last, fresh: true };
    },
    stop() {
      mo?.disconnect();
      ro?.disconnect();
      document.removeEventListener('scroll', mark, { capture: true });
      window.removeEventListener('resize', mark);
    },
  };
}
