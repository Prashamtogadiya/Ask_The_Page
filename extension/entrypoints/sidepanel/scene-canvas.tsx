// The animated theme background: one canvas behind the whole panel. Still frame under "reduce motion".
import { useEffect, useRef, useState } from 'react';
import { type Runner, run } from '@/lib/scenes/engine';
import { prefersReducedMotion, type ThemeId, themeMeta } from '@/lib/theme';

/** calm: a conversation is open, so the scene fades and slows down (eased, no jump). */
export function SceneCanvas({ theme, calm = false }: { theme: ThemeId; calm?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const runner = useRef<Runner | null>(null);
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
    const r = run(ref.current, make(), { animate: !still });
    r.setCalm(calm);
    runner.current = r;
    return () => r.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [make, still]);
  useEffect(() => runner.current?.setCalm(calm), [calm]);
  if (!make) return null;
  return (
    <>
      <canvas ref={ref} aria-hidden className="pointer-events-none fixed inset-0 -z-20 size-full" />
      {/* a soft haze in the backdrop colour where the UI sits (header and page card, the composer), so the art
          fades out around them and the controls read as calm surfaces above it */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-0 -z-10"
        style={{
          background:
            'radial-gradient(130% 24% at 50% 102%, var(--halo) 30%, transparent 100%), radial-gradient(130% 20% at 50% -2%, var(--halo) 25%, transparent 100%)',
          opacity: 0.9,
        }}
      />
    </>
  );
}
