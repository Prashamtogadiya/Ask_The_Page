// How the app talks to the animated background without knowing about it: a tiny event channel (a question
// was sent, an answer is done), where the messages are on screen, and where events come from.
import type { Rect, SceneEventKind } from './engine';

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
