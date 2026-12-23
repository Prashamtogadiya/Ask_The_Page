import { describe, expect, it } from 'vitest';
import { seeded } from '@/lib/scenes/engine';
import { shark } from '@/lib/scenes/mosaic';
import { storedTheme, THEMES } from '@/lib/theme';

describe('scenes', () => {
  it('uses a deterministic random source (the still frame looks the same every time)', () => {
    const a = seeded(7);
    const b = seeded(7);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe('themes', () => {
  it('has a calm theme and four animated ones', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['plain', 'sharks', 'koi', 'jellyfish', 'whales']);
    expect(THEMES.filter((t) => t.scene).length).toBe(4);
    expect(THEMES.find((t) => t.id === 'plain')?.scene).toBeUndefined();
  });

  it('remembers the choice and ignores unknown values', () => {
    localStorage.setItem('askthepage-theme', 'whales');
    expect(storedTheme()).toBe('whales');
    localStorage.setItem('askthepage-theme', 'disco');
    expect(['sharks', 'plain']).toContain(storedTheme()); // default (plain if the OS asks for less motion)
  });

  it('moves people off the retired themes', () => {
    for (const old of ['lagoon', 'meadow', 'ember', 'night']) {
      localStorage.setItem('askthepage-theme', old);
      expect(['sharks', 'plain']).toContain(storedTheme());
    }
  });

  it('draws every scene, full and calm, without throwing', () => {
    // a fake 2D context that records how much gets drawn
    let ops = 0;
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (_t, k) => (k === 'measureText' ? () => ({ width: 5 }) : () => void ops++),
      set: () => true,
    }) as unknown as CanvasRenderingContext2D;
    for (const t of THEMES.filter((x) => x.scene)) {
      const scene = t.scene!();
      const w = { w: 400, h: 800, t: 0, rand: seeded(1), dpr: 1.25, calm: 0 };
      const actors = scene.populate(w);
      expect(actors.length).toBeGreaterThan(0);
      for (const calm of [0, 1]) {
        w.calm = calm;
        ops = 0;
        scene.backdrop(ctx, w);
        for (let f = 0; f < 30; f++) for (const a of actors) a.update(1 / 20, w);
        for (const a of actors) a.draw(ctx, w);
        expect(ops, t.id).toBeGreaterThan(50);
      }
    }
  });

  it('a shark in view draws its tiles', () => {
    const rects: number[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (_t, k) => (k === 'fillRect' ? (...a: number[]) => void rects.push(a[2]!) : () => {}),
      set: () => true,
    }) as unknown as CanvasRenderingContext2D;
    const w = { w: 400, h: 760, t: 0, rand: seeded(2), dpr: 1.25, calm: 0 };
    shark(w, 1, { x: 200, y: 300, angle: 0.3 }).draw(ctx, w);
    expect(rects.length).toBeGreaterThan(40); // a body is dozens of tiles
  });
});
