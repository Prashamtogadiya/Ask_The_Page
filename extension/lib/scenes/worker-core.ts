// The background's worker side: it owns the canvas (handed over as an OffscreenCanvas) and runs the scene's loop
// there, so drawing never takes time from the panel's own work (typing, scrolling, streaming answers). The page
// only sends small messages: the size, the scene, reading or not, the text's place, clicks and the pointer.
import { type Activity, type Host, loop, type Loop, type ReadingLevel, type SceneEventKind, type TextLayout } from './engine';
import { SCENES } from './registry';

export type ToWorker =
  | { type: 'init'; canvas: OffscreenCanvas; w: number; h: number; dpr: number; visible: boolean }
  | {
      type: 'scene';
      id: number;
      theme: string | null;
      animate: boolean;
      calm: boolean;
      activity: Activity;
      text: TextLayout | null;
      reading: ReadingLevel;
    }
  | { type: 'resize'; w: number; h: number; dpr: number }
  | { type: 'visible'; visible: boolean }
  | { type: 'calm'; calm: boolean }
  | { type: 'activity'; activity: Activity }
  | { type: 'pulse'; kind: SceneEventKind; x: number; y: number }
  | { type: 'pointer'; p: { x: number; y: number } | null }
  | { type: 'text'; layout: TextLayout | null }
  | { type: 'reading'; level: ReadingLevel };

export type FromWorker = { type: 'drawn'; id: number } | { type: 'error'; message: string };

interface Scope {
  requestAnimationFrame?: (cb: (now: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout: (cb: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
}

/** The message handler (kept apart from the worker's entry, so it can be tested). */
export function sceneWorker(post: (m: FromWorker) => void, scope: Scope, now: () => number = () => performance.now()) {
  let canvas: OffscreenCanvas | null = null;
  let size = { w: 0, h: 0 };
  let dpr = 1;
  let visible = true;
  let current: Loop | null = null;
  const host: Host = {
    size: () => size,
    dpr: () => dpr,
    visible: () => visible,
    // a worker has requestAnimationFrame in Chrome (for OffscreenCanvas); a timer elsewhere
    raf: (cb) => (scope.requestAnimationFrame ? scope.requestAnimationFrame(cb) : scope.setTimeout(() => cb(now()), 16)),
    cancel: (id) => (scope.cancelAnimationFrame ? scope.cancelAnimationFrame(id) : scope.clearTimeout(id)),
    now,
  };
  const clear = () => {
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      canvas.width = Math.max(1, Math.round(size.w * dpr));
      canvas.height = Math.max(1, Math.round(size.h * dpr));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  };
  return (m: ToWorker) => {
    try {
      switch (m.type) {
        case 'init':
          canvas = m.canvas;
          size = { w: m.w, h: m.h };
          dpr = m.dpr;
          visible = m.visible;
          return;
        case 'scene': {
          current?.stop();
          current = null;
          const make = m.theme ? SCENES[m.theme] : undefined;
          if (!canvas || !make) {
            clear(); // no animated scene (Plain): an empty, see-through canvas
            post({ type: 'drawn', id: m.id });
            return;
          }
          current = loop(
            canvas,
            make(),
            { animate: m.animate, calm: m.calm, text: m.text, reading: m.reading, onFirstFrame: () => post({ type: 'drawn', id: m.id }) },
            host,
          );
          current.setActivity(m.activity);
          return;
        }
        case 'resize':
          size = { w: m.w, h: m.h };
          dpr = m.dpr;
          if (current) current.resize();
          else clear();
          return;
        case 'visible':
          visible = m.visible;
          return;
        case 'calm':
          current?.setCalm(m.calm);
          return;
        case 'activity':
          current?.setActivity(m.activity);
          return;
        case 'pulse':
          current?.pulse(m.kind, { x: m.x, y: m.y });
          return;
        case 'pointer':
          current?.setPointer(m.p);
          return;
        case 'text':
          current?.setText(m.layout);
          return;
        case 'reading':
          current?.setReading(m.level);
          return;
      }
    } catch (e) {
      post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  };
}
