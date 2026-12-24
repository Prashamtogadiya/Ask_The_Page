// The animated theme background: one canvas behind the whole panel. A still frame under the OS's "reduce motion"
// or when the animation is turned off (theme picker).
import { useEffect, useLayoutEffect, useRef } from 'react';
import { type Activity, type Rect, type Runner, run } from '@/lib/scenes/engine';
import { messageArea, onSceneEvent } from '@/lib/scenes/signals';
import { type ThemeId, themeMeta, useBackgroundMotion } from '@/lib/theme';

/** calm: a conversation is open (the scene fades behind the messages and slows down, eased).
 *  activity: what the assistant is doing (the animals react while it thinks).
 *  textArea: where the messages are on screen (default: measured from the message list). */
export function SceneCanvas({
  theme,
  calm = false,
  activity = 'idle',
  textArea = messageArea,
}: {
  theme: ThemeId;
  calm?: boolean;
  activity?: Activity;
  textArea?: () => Rect | null;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const runner = useRef<Runner | null>(null);
  const { moving } = useBackgroundMotion();
  const make = themeMeta(theme).scene;
  // a layout effect: the new scene's first frame is drawn in the same commit as the theme change (the theme
  // reveal's snapshot is taken right after it)
  useLayoutEffect(() => {
    if (!ref.current || !make) return;
    const r = run(ref.current, make(), { animate: moving });
    r.setCalm(calm);
    r.setActivity(activity);
    r.setTextArea(textArea);
    runner.current = r;
    const off = onSceneEvent((kind, at) => r.pulse(kind, at));
    // the pointer, for animals that notice it (the canvas itself never takes pointer events)
    const onMove = (e: PointerEvent) => r.setPointer({ x: e.clientX, y: e.clientY });
    const onLeave = () => r.setPointer(null);
    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    window.addEventListener('blur', onLeave);
    return () => {
      off();
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('blur', onLeave);
      r.stop();
      runner.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [make, moving]);
  useEffect(() => runner.current?.setCalm(calm), [calm]);
  useEffect(() => runner.current?.setActivity(activity), [activity]);
  useEffect(() => runner.current?.setTextArea(textArea), [textArea]);
  if (!make) return null;
  return <canvas ref={ref} aria-hidden className="pointer-events-none fixed inset-0 -z-20 size-full" />;
}
