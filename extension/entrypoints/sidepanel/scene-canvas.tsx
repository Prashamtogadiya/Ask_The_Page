// The animated theme background: one canvas behind the whole panel. A still frame under the OS's "reduce motion"
// or when the animation is turned off (theme picker).
//
// Where Chrome can (OffscreenCanvas + workers), the canvas is handed to a worker that draws it on its own thread
// (lib/scenes/worker-core.ts): the panel's thread only sends it small messages, so the scene never takes time from
// typing, scrolling or a streaming answer. Elsewhere, or if the worker fails, it's drawn on the page as before.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type Activity, type Rect, type Runner, run, type TextLayout } from '@/lib/scenes/engine';
import { onSceneEvent, sceneSwitching, textLayout, trackText } from '@/lib/scenes/signals';
import type { FromWorker, ToWorker } from '@/lib/scenes/worker-core';
import { type ThemeId, themeMeta, useBackgroundMotion, useReadingLevel } from '@/lib/theme';

interface Props {
  theme: ThemeId;
  /** a conversation is open: the scene fades behind the messages and slows down (eased) */
  calm?: boolean;
  /** what the assistant is doing: the animals react while it thinks */
  activity?: Activity;
  /** where the messages are on screen (default: the text's layout, measured from the message list when it changes) */
  textArea?: () => Rect | TextLayout | null;
  /** 'page': always draw on the page (tests, comparisons); default: a worker where possible */
  mode?: 'auto' | 'page';
}

const workerPossible = () =>
  typeof Worker !== 'undefined' &&
  typeof OffscreenCanvas !== 'undefined' &&
  typeof HTMLCanvasElement !== 'undefined' &&
  'transferControlToOffscreen' in HTMLCanvasElement.prototype;

const CLASSES = 'pointer-events-none fixed inset-0 -z-20 size-full';

const asLayout = (t: Rect | TextLayout | null): TextLayout | null => (!t ? null : 'block' in t ? t : { block: t, lines: null });
/** The text's layout, measured again only when something changed (see trackText). */
const tracker = (textArea?: () => Rect | TextLayout | null) => trackText(textArea ? () => asLayout(textArea()) : textLayout);

// A canvas can be handed to a worker only once. React may unmount and mount an effect again at once (StrictMode
// in development): the worker then stays with its canvas, and only a real unmount (nothing comes back within a
// tick) ends it.
const workers = new WeakMap<HTMLCanvasElement, { worker: Worker; ending: number }>();
const TOUCH_GAP_MS = 150; // a few ripples a second at most: a burst of clicks stays calm

export function SceneCanvas({ mode = 'auto', ...props }: Props) {
  const [inWorker, setInWorker] = useState(() => mode === 'auto' && workerPossible());
  return inWorker ? <WorkerScene {...props} onFail={() => setInWorker(false)} /> : <PageScene {...props} />;
}

/** The pointer for the scene: where it is (for animals that notice it) and clicks (a ripple). The canvas itself
 *  never takes pointer events. Returns a function that removes the listeners. */
function attachPointer(onMove: (p: { x: number; y: number } | null) => void, onTouch: (at: { x: number; y: number }) => void) {
  let lastTouch = -Infinity;
  const move = (e: PointerEvent) => onMove({ x: e.clientX, y: e.clientY });
  const leave = () => onMove(null);
  const down = (e: PointerEvent) => {
    if (e.timeStamp - lastTouch < TOUCH_GAP_MS) return;
    lastTouch = e.timeStamp;
    onTouch({ x: e.clientX, y: e.clientY });
  };
  window.addEventListener('pointermove', move, { passive: true });
  window.addEventListener('pointerdown', down, { passive: true });
  document.documentElement.addEventListener('pointerleave', leave);
  window.addEventListener('blur', leave);
  return () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerdown', down);
    document.documentElement.removeEventListener('pointerleave', leave);
    window.removeEventListener('blur', leave);
  };
}

// ---------------------------------------------------------------- drawn on the page
function PageScene({ theme, calm = false, activity = 'idle', textArea }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const runner = useRef<Runner | null>(null);
  const { moving } = useBackgroundMotion();
  const [reading] = useReadingLevel();
  const make = themeMeta(theme).scene;
  // a layout effect: the new scene's first frame is drawn in the same commit as the theme change (the theme
  // reveal's snapshot is taken right after it)
  useLayoutEffect(() => {
    if (!ref.current || !make) return;
    const text = tracker(textArea);
    const r = run(ref.current, make(), { animate: moving, calm, reading, textArea: () => text.get().layout });
    r.setActivity(activity);
    runner.current = r;
    const off = onSceneEvent((kind, at) => r.pulse(kind, at));
    const detach = attachPointer(
      (p) => r.setPointer(p),
      (at) => r.pulse('touch', at),
    );
    return () => {
      off();
      detach();
      text.stop();
      r.stop();
      runner.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [make, moving]);
  useEffect(() => runner.current?.setCalm(calm), [calm]);
  useEffect(() => runner.current?.setActivity(activity), [activity]);
  useEffect(() => runner.current?.setReading(reading), [reading]);
  if (!make) return null;
  return <canvas ref={ref} aria-hidden data-scene="page" className={CLASSES} />;
}

// ---------------------------------------------------------------- drawn in a worker
function WorkerScene({ theme, calm = false, activity = 'idle', textArea, onFail }: Props & { onFail: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const worker = useRef<Worker | null>(null);
  const seq = useRef(0);
  const waiting = useRef(new Map<number, () => void>()); // scene ids → resolve (the theme reveal waits for them)
  const { moving } = useBackgroundMotion();
  const [reading] = useReadingLevel();
  const animated = !!themeMeta(theme).scene;
  const text = useRef<ReturnType<typeof tracker> | null>(null);
  const live = useRef({ calm, activity, reading });
  live.current = { calm, activity, reading };
  const send = (m: ToWorker) => worker.current?.postMessage(m);

  // once: start the worker and hand it the canvas (a canvas can be handed over only once: it stays for the panel's
  // life, empty under Plain)
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const size = () => ({ w: canvas.clientWidth, h: canvas.clientHeight, dpr: window.devicePixelRatio || 1 });
    let w: Worker;
    const kept = workers.get(canvas);
    if (kept) {
      clearTimeout(kept.ending); // mounted again straight away: carry on with the same worker
      w = kept.worker;
    } else {
      let started: Worker | undefined;
      try {
        started = new Worker(new URL('../../lib/scenes/scene.worker.ts', import.meta.url), { type: 'module' });
        const offscreen = canvas.transferControlToOffscreen();
        const init: ToWorker = { type: 'init', canvas: offscreen, ...size(), visible: document.visibilityState === 'visible' };
        started.postMessage(init, [offscreen]);
      } catch {
        started?.terminate();
        onFail(); // drawn on the page instead (on a new canvas)
        return;
      }
      w = started;
      workers.set(canvas, { worker: w, ending: 0 });
    }
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      if (e.data.type === 'drawn') {
        waiting.current.get(e.data.id)?.();
        waiting.current.delete(e.data.id);
        canvas.dataset.drawn = String(e.data.id); // tests: the worker has drawn this scene
      } else if (e.data.type === 'error') {
        console.warn('background worker:', e.data.message);
      }
    };
    w.onerror = (e) => {
      console.warn('background worker failed; drawing on the page instead:', e.message);
      e.preventDefault();
      onFail();
    };
    // size and screen density
    const resize = () => w.postMessage({ type: 'resize', ...size() } satisfies ToWorker);
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    let dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const onDpr = () => {
      resize();
      dprQuery.removeEventListener('change', onDpr);
      dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener('change', onDpr);
    };
    dprQuery.addEventListener('change', onDpr);
    const onVisible = () => w.postMessage({ type: 'visible', visible: document.visibilityState === 'visible' } satisfies ToWorker);
    document.addEventListener('visibilitychange', onVisible);
    // app events and the pointer (the pointer at most once a frame)
    const off = onSceneEvent((kind, at) => w.postMessage({ type: 'pulse', kind, ...at } satisfies ToWorker));
    let pointer: { x: number; y: number } | null = null;
    let pointerFrame = 0;
    const detach = attachPointer(
      (p) => {
        pointer = p;
        pointerFrame ||= requestAnimationFrame(() => {
          pointerFrame = 0;
          w.postMessage({ type: 'pointer', p: pointer } satisfies ToWorker);
        });
      },
      (at) => w.postMessage({ type: 'pulse', kind: 'touch', ...at } satisfies ToWorker),
    );
    return () => {
      off();
      detach();
      cancelAnimationFrame(pointerFrame);
      ro.disconnect();
      dprQuery.removeEventListener('change', onDpr);
      document.removeEventListener('visibilitychange', onVisible);
      // eslint-disable-next-line react-hooks/exhaustive-deps -- a Map, the same one for as long as the canvas lives
      for (const resolve of waiting.current.values()) resolve();
      waiting.current.clear();
      worker.current = null;
      const entry = workers.get(canvas);
      if (entry)
        entry.ending = window.setTimeout(() => {
          w.terminate();
          workers.delete(canvas);
        }, 0);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // the scene: on a theme change (in the same commit, so the reveal can wait for its first frame) or the setting
  useLayoutEffect(() => {
    if (!worker.current) return;
    const id = ++seq.current;
    const { calm: c, activity: a, reading: lv } = live.current;
    sceneSwitching(new Promise<void>((resolve) => waiting.current.set(id, resolve)));
    const layout = c ? (text.current?.get().layout ?? null) : null;
    send({ type: 'scene', id, theme: animated ? theme : null, animate: moving, calm: c, activity: a, text: layout, reading: lv });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, moving]);

  useEffect(() => void send({ type: 'calm', calm }), [calm]);
  useEffect(() => void send({ type: 'activity', activity }), [activity]);
  useEffect(() => void send({ type: 'reading', level: reading }), [reading]);

  // where the text is: measured here (the worker can't see the page), only after a scroll, a resize or new text
  // (trackText), and sent when it changed
  useEffect(() => {
    if (!calm || !animated) {
      send({ type: 'text', layout: null });
      return;
    }
    const t = text.current ?? (text.current = tracker(textArea));
    let frame = 0;
    let first = true;
    const measure = () => {
      frame = requestAnimationFrame(measure);
      if (document.visibilityState !== 'visible') return;
      const { layout, fresh } = t.get();
      if (!fresh && !first) return;
      first = false;
      send({ type: 'text', layout });
    };
    measure();
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calm, animated]);

  // the tracker lives as long as the panel
  useEffect(() => {
    text.current ??= tracker(textArea);
    return () => {
      text.current?.stop();
      text.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <canvas ref={ref} aria-hidden data-scene="worker" className={CLASSES} />;
}
