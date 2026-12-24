// The run loop, with a stubbed canvas, frame clock and ResizeObserver: frame rates (busy, idle), pausing while the
// panel is hidden, what a still frame does, and cleaning up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Actor, run, type Scene, type World } from '@/lib/scenes/engine';

let now = 0;
let rafs: ((t: number) => void)[] = [];
let hidden = false;
let observers = 0;

function fakeCtx() {
  return new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => {
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'canvas') return { width: 400, height: 760 };
      return () => {};
    },
    set: () => true,
  }) as unknown as CanvasRenderingContext2D;
}

beforeEach(() => {
  now = 0;
  rafs = [];
  hidden = false;
  observers = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
    rafs.push(cb);
    return rafs.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {
        observers++;
      }
      disconnect() {
        observers--;
      }
    },
  );
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeCtx() as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 400, height: 760 }) as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Run the frame clock for `ms` at 60 Hz (the browser's rate); returns how many frames the scene drew. */
function advance(ms: number, frames: { n: number }) {
  const start = frames.n;
  for (const end = now + ms; now < end; ) {
    now += 1000 / 60;
    const due = rafs;
    rafs = [];
    for (const cb of due) cb(now);
  }
  return frames.n - start;
}

function counting() {
  const frames = { n: 0 };
  const seen: World[] = [];
  const actor: Actor = {
    update() {},
    draw(_c, w) {
      frames.n++;
      seen.push({ ...w });
    },
  };
  const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [actor] };
  return { frames, seen, scene };
}

describe('the run loop', () => {
  it('draws at 30 fps, halves it after a minute with nothing happening, and wakes on the pointer', () => {
    const { frames, scene } = counting();
    const r = run(document.createElement('canvas'), scene, { animate: true });
    const busy = advance(2000, frames);
    expect(busy).toBeGreaterThan(55);
    expect(busy).toBeLessThan(62);
    advance(61_000, frames);
    const idle = advance(2000, frames);
    expect(idle).toBeGreaterThan(26);
    expect(idle).toBeLessThan(32);
    r.setPointer({ x: 10, y: 10 });
    expect(advance(2000, frames)).toBeGreaterThan(55);
    r.stop();
  });

  it('stays at full rate while the assistant is working, even with no pointer', () => {
    const { frames, scene } = counting();
    const r = run(document.createElement('canvas'), scene, { animate: true });
    r.setActivity('thinking');
    advance(70_000, frames);
    expect(advance(2000, frames)).toBeGreaterThan(55);
    r.stop();
  });

  it('pauses while the panel is hidden, and ignores events then (no stale ripple later)', () => {
    const { frames, seen, scene } = counting();
    const r = run(document.createElement('canvas'), scene, { animate: true });
    advance(500, frames);
    hidden = true;
    expect(advance(3000, frames)).toBe(0);
    r.pulse('done', { x: 1, y: 2 });
    hidden = false;
    advance(500, frames);
    expect(seen.at(-1)?.events).toHaveLength(0);
    r.pulse('send', { x: 1, y: 2 });
    advance(100, frames);
    expect(seen.at(-1)?.events).toHaveLength(1);
    r.stop();
  });

  it('a still frame draws once, takes no events or mood, and follows the text as it moves', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { frames, seen, scene } = counting();
    let area = { x: 0, y: 100, w: 400, h: 200 };
    const r = run(document.createElement('canvas'), scene, { animate: false });
    expect(frames.n).toBe(1);
    expect(seen[0]!.still).toBe(true);
    r.setCalm(true); // redrawn at once, at the new strength (no easing on a still frame)
    expect(seen.at(-1)!.calm).toBe(1);
    r.setTextArea(() => area);
    const drawn = frames.n;
    r.pulse('done', { x: 1, y: 1 });
    r.setActivity('thinking');
    vi.advanceTimersByTime(1000);
    expect(frames.n).toBe(drawn); // nothing moved: no redraw
    area = { ...area, y: 40 };
    vi.advanceTimersByTime(500);
    expect(frames.n).toBe(drawn + 1);
    expect(seen.at(-1)!.text?.y).toBe(40);
    expect(seen.at(-1)!.events).toHaveLength(0);
    expect(seen.at(-1)!.mood).toBe(0);
    expect(advance(2000, frames)).toBe(0); // no animation loop
    r.stop();
    area = { ...area, y: 10 };
    vi.advanceTimersByTime(1000);
    expect(frames.n).toBe(drawn + 1); // stopped: the poll is gone too
  });

  it('stop() ends the loop and lets go of the resize observer', () => {
    const { frames, scene } = counting();
    const r = run(document.createElement('canvas'), scene, { animate: true });
    expect(observers).toBe(1);
    r.stop();
    expect(observers).toBe(0);
    expect(advance(1000, frames)).toBe(0);
  });

  it('no 2D context (a broken canvas): a harmless runner', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
    const r = run(document.createElement('canvas'), counting().scene, { animate: true });
    expect(() => {
      r.setCalm(true);
      r.setActivity('thinking');
      r.pulse('done', { x: 0, y: 0 });
      r.setPointer(null);
      r.setTextArea(null);
      r.stop();
    }).not.toThrow();
  });
});
