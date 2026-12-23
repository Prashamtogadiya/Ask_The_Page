import { describe, expect, it } from 'vitest';
import { seeded } from '@/lib/scenes/engine';
import { jellyfish, koiPond, shark, sharks, whales } from '@/lib/scenes/mosaic';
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

  it('sharks keep clear of each other', () => {
    type S = { spine: { x: number; y: number }[]; halfWidth: number; update: (d: number, w: unknown) => void };
    let frames = 0;
    let overlapping = 0;
    for (const seed of [1, 2, 3]) {
      const w = { w: 400, h: 760, t: 0, rand: seeded(seed), dpr: 1, calm: 0 };
      const sh = sharks().populate(w).filter((a) => 'spine' in a) as unknown as S[];
      expect(sh).toHaveLength(3);
      const inside = (p: { x: number; y: number }) => p.x > 0 && p.x < w.w && p.y > 0 && p.y < w.h;
      for (let f = 0; f < 20 * 120; f++) {
        w.t += 0.05;
        for (const a of sh) a.update(0.05, w);
        frames++;
        let hit = false;
        for (let i = 0; i < sh.length; i++)
          for (let j = i + 1; j < sh.length; j++) {
            const lim = (sh[i]!.halfWidth + sh[j]!.halfWidth) * 0.9;
            for (const p of sh[i]!.spine)
              for (const q of sh[j]!.spine) if (inside(p) && inside(q) && Math.hypot(p.x - q.x, p.y - q.y) < lim) hit = true;
          }
        if (hit) overlapping++;
      }
    }
    expect(overlapping / frames).toBeLessThan(0.06); // ~78% without avoidance
  });

  it('animals may poke past an edge but never leave the page', () => {
    type A = { head: { x: number; y: number }; halfWidth?: number; spine?: { x: number; y: number }[] };
    for (const make of [sharks, koiPond, whales, jellyfish]) {
      for (const seed of [1, 2]) {
        const w = { w: 400, h: 760, t: 0, rand: seeded(seed), dpr: 1, calm: 0 };
        const actors = make().populate(w);
        const animals = actors.filter((a) => 'head' in a) as unknown as A[];
        expect(animals.length).toBeGreaterThan(0);
        const out = (p: { x: number; y: number }) => Math.max(-p.x, p.x - w.w, -p.y, p.y - w.h, 0);
        for (let f = 0; f < 20 * 90; f++) {
          w.t += 0.05;
          for (const a of actors) a.update(0.05, w);
          for (const a of animals) {
            const pts = a.spine?.length ? a.spine : [a.head];
            expect(pts.some((p) => out(p) <= (a.halfWidth ?? 0))).toBe(true); // some of it is always on the page
            expect(out(a.head)).toBeLessThan(90); // a head may poke out, not wander off
          }
        }
      }
    }
  });
});
