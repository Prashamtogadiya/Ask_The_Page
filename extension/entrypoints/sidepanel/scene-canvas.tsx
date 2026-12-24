// The animated theme background: one canvas behind the whole panel. A still frame under the OS's "reduce motion"
// or when the animation is turned off (theme picker).
import { useEffect, useLayoutEffect, useRef } from 'react';
import { type Activity, type Rect, type Runner, run } from '@/lib/scenes/engine';
import { messageArea, onSceneEvent } from '@/lib/scenes/signals';
import { type ThemeId, themeMeta, useBackgroundMotion } from '@/lib/theme';

interface Props {
  theme: ThemeId;
  /** a conversation is open: the scene fades behind the messages and slows down (eased) */
  calm?: boolean;
  /** what the assistant is doing: the animals react while it thinks */
  activity?: Activity;
  /** where the messages are on screen (default: measured from the message list) */
  textArea?: () => Rect | null;
}

const CLASSES = 'pointer-events-none fixed inset-0 -z-20 size-full';
const TOUCH_GAP_MS = 150; // a few ripples a second at most: a burst of clicks stays calm

export const SceneCanvas = (props: Props) => <PageScene {...props} />;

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
function PageScene({ theme, calm = false, activity = 'idle', textArea = messageArea }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const runner = useRef<Runner | null>(null);
  const { moving } = useBackgroundMotion();
  const make = themeMeta(theme).scene;
  // a layout effect: the new scene's first frame is drawn in the same commit as the theme change (the theme
  // reveal's snapshot is taken right after it)
  useLayoutEffect(() => {
    if (!ref.current || !make) return;
    const r = run(ref.current, make(), { animate: moving, calm, textArea });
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
      r.stop();
      runner.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [make, moving]);
  useEffect(() => runner.current?.setCalm(calm), [calm]);
  useEffect(() => runner.current?.setActivity(activity), [activity]);
  useEffect(() => runner.current?.setTextArea(textArea), [textArea]);
  if (!make) return null;
  return <canvas ref={ref} aria-hidden data-scene="page" className={CLASSES} />;
}
