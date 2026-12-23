// The animated theme background: one canvas behind the whole panel. Still frame under "reduce motion".
import { useEffect, useRef, useState } from 'react';
import { run } from '@/lib/scenes/engine';
import { prefersReducedMotion, type ThemeId, themeMeta } from '@/lib/theme';

export function SceneCanvas({ theme }: { theme: ThemeId }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [still, setStill] = useState(prefersReducedMotion);
  useEffect(() => {
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setStill(mq.matches); // follow the OS setting live
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const make = themeMeta(theme).scene;
  useEffect(() => {
    if (!ref.current || !make) return;
    const runner = run(ref.current, make(), { animate: !still });
    return () => runner.stop();
  }, [make, still]);
  if (!make) return null;
  return <canvas ref={ref} aria-hidden className="pointer-events-none fixed inset-0 -z-20 size-full" />;
}
