// The background worker's message handling (with a stand-in canvas and frame clock), and the theme reveal waiting
// for the worker's first frame.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sceneSettled, sceneSwitching } from '@/lib/scenes/signals';
import { type FromWorker, sceneWorker, type ToWorker } from '@/lib/scenes/worker-core';
import { revealTheme } from '@/lib/theme';

function fakeCanvas() {
  const calls: string[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => {
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'measureText') return () => ({ width: 5 });
      return (...a: unknown[]) => calls.push(`${String(k)}${k === 'clearRect' ? `:${a.join(',')}` : ''}`);
    },
    set: () => true,
  });
  const canvas = { width: 0, height: 0, getContext: () => ctx } as unknown as OffscreenCanvas;
  return { canvas, calls };
}

function setup() {
  const out: FromWorker[] = [];
  const frames: ((t: number) => void)[] = [];
  let clock = 0;
  const handle = sceneWorker(
    (m) => out.push(m),
    {
      requestAnimationFrame: (cb) => frames.push(cb),
      cancelAnimationFrame: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
    () => clock,
  );
  const tick = (n: number) => {
    for (let i = 0; i < n; i++) {
      clock += 1000 / 60;
      const due = frames.splice(0);
      for (const cb of due) cb(clock);
    }
  };
  return { handle, out, tick };
}

const scene = (o: Partial<Extract<ToWorker, { type: 'scene' }>> = {}): ToWorker => ({
  type: 'scene',
  id: 1,
  theme: 'jellyfish',
  animate: true,
  calm: false,
  activity: 'idle',
  text: null,
  reading: 'balanced',
  ...o,
});

describe('the background worker', () => {
  afterEach(() => vi.restoreAllMocks());

  it('draws the scene it is given and says when its first frame is done', () => {
    const { handle, out, tick } = setup();
    const { canvas, calls } = fakeCanvas();
    handle({ type: 'init', canvas, w: 400, h: 760, dpr: 2, visible: true });
    handle(scene({ id: 7 }));
    expect(out).toEqual([{ type: 'drawn', id: 7 }]);
    expect(canvas.width).toBe(800); // sized for the screen's density
    expect(canvas.height).toBe(1520);
    const before = calls.length;
    tick(30);
    expect(calls.length).toBeGreaterThan(before); // it keeps animating
  });

  it('Plain (no scene): an empty canvas, and still a reply (the reveal must not wait for nothing)', () => {
    const { handle, out } = setup();
    const { canvas, calls } = fakeCanvas();
    handle({ type: 'init', canvas, w: 400, h: 760, dpr: 1, visible: true });
    handle(scene({ id: 2, theme: null }));
    handle(scene({ id: 3, theme: 'no-such-theme' }));
    expect(out).toEqual([
      { type: 'drawn', id: 2 },
      { type: 'drawn', id: 3 },
    ]);
    expect(calls.filter((c) => c.startsWith('clearRect'))).toHaveLength(2);
  });

  it('a new scene stops the old one; hidden, nothing is drawn', () => {
    const { handle, tick } = setup();
    const { canvas, calls } = fakeCanvas();
    handle({ type: 'init', canvas, w: 400, h: 760, dpr: 1, visible: true });
    handle(scene({ id: 1, theme: 'sharks' }));
    handle(scene({ id: 2, theme: 'jellyfish' }));
    handle({ type: 'visible', visible: false });
    const n = calls.length;
    tick(60);
    expect(calls.length).toBe(n);
    handle({ type: 'visible', visible: true });
    tick(10);
    expect(calls.length).toBeGreaterThan(n);
  });

  it('takes the reading state, events, the pointer and the text without errors, before or after a scene', () => {
    const { handle, out, tick } = setup();
    const { canvas } = fakeCanvas();
    // before init or any scene: ignored, not a crash
    handle({ type: 'calm', calm: true });
    handle({ type: 'text', layout: { block: { x: 0, y: 0, w: 10, h: 10 }, lines: null } });
    handle({ type: 'init', canvas, w: 400, h: 760, dpr: 1, visible: true });
    handle(scene({ calm: true, text: { block: { x: 16, y: 100, w: 368, h: 300 }, lines: [{ x: 16, y: 100, w: 300, h: 20 }] } }));
    handle({ type: 'reading', level: 'vivid' });
    handle({ type: 'activity', activity: 'thinking' });
    handle({ type: 'pulse', kind: 'touch', x: 100, y: 500 });
    handle({ type: 'pointer', p: { x: 1, y: 2 } });
    handle({ type: 'text', layout: null });
    handle({ type: 'resize', w: 300, h: 500, dpr: 1.5 });
    tick(30);
    expect(out.filter((m) => m.type === 'error')).toEqual([]);
    expect(canvas.width).toBe(450);
  });

  it('a failure inside is reported, not thrown', () => {
    const { handle, out } = setup();
    const broken = {
      width: 0,
      height: 0,
      getContext: () => {
        throw new Error('context lost');
      },
    } as unknown as OffscreenCanvas;
    handle({ type: 'init', canvas: broken, w: 400, h: 760, dpr: 1, visible: true });
    expect(() => handle(scene())).not.toThrow();
    expect(out).toEqual([{ type: 'error', message: 'context lost' }]);
  });
});

describe('the theme reveal and the worker', () => {
  afterEach(() => {
    delete (document as unknown as Record<string, unknown>).startViewTransition;
    vi.useRealTimers();
  });

  it('waits for the new scene to be drawn, and never long', async () => {
    vi.useFakeTimers();
    let drawn!: () => void;
    sceneSwitching(new Promise<void>((r) => (drawn = r)));
    let settled = false;
    void sceneSettled(300).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    drawn();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    // a worker that never answers: the reveal goes ahead after the timeout
    sceneSwitching(new Promise<void>(() => {}));
    let late = false;
    void sceneSettled(300).then(() => (late = true));
    await vi.advanceTimersByTimeAsync(299);
    expect(late).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(late).toBe(true);
  });

  it('nothing switching: settled at once', async () => {
    await expect(sceneSettled()).resolves.toBeUndefined();
  });

  it("the reveal hands the browser the update's promise, so the new state is captured once drawn", async () => {
    let given: unknown;
    (document as unknown as Record<string, unknown>).startViewTransition = (cb: () => unknown) => {
      given = cb();
      return { ready: new Promise(() => {}) };
    };
    const p = Promise.resolve();
    revealTheme(() => p, { x: 1, y: 1 });
    expect(given).toBe(p);
  });
});
