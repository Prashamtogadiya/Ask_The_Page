import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { seeded } from '@/lib/scenes/engine';
import { jelly, jellyfish, koi, koiPond, whales } from '@/lib/scenes/mosaic';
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
  it('has a calm theme and five animated ones', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['plain', 'sharks', 'koi', 'jellyfish', 'abyss', 'whales']);
    expect(THEMES.filter((t) => t.scene).length).toBe(5);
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
      get: (_t, k) =>
        k === 'measureText'
          ? () => ({ width: 5 })
          : k === 'createLinearGradient' || k === 'createRadialGradient'
            ? () => ({ addColorStop() {} })
            : () => void ops++,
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

  it('koi keep clear of each other', () => {
    type S = { spine: { x: number; y: number }[]; halfWidth: number; update: (d: number, w: unknown) => void };
    let frames = 0;
    let overlapping = 0;
    for (const seed of [1, 2, 3]) {
      const w = { w: 400, h: 760, t: 0, rand: seeded(seed), dpr: 1, calm: 0 };
      const sh = koiPond()
        .populate(w)
        .filter((a) => 'spine' in a && !!(a as { pod?: unknown }).pod) as unknown as S[];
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
    expect(overlapping / frames).toBeLessThan(0.04); // ~78% without avoidance; ~1–2% measured
  }, 120_000); // a few simulated minutes

  it('koi keep clear of each other while you read (slowed down, goals away from the text)', () => {
    type S = { spine: { x: number; y: number }[]; halfWidth: number; update: (d: number, w: unknown) => void };
    let frames = 0;
    let touching = 0;
    // six runs: with three, one unlucky run can carry the average (11% once, against 3.6% over eight long runs)
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const w = { w: 420, h: 800, t: 0, rand: seeded(seed), dpr: 1, calm: 1, text: { x: 16, y: 118, w: 388, h: 250 } };
      const sh = koiPond()
        .populate(w)
        .filter((a) => 'spine' in a && !!(a as { pod?: unknown }).pod) as unknown as S[];
      const inside = (p: { x: number; y: number }) => p.x > 0 && p.x < w.w && p.y > 0 && p.y < w.h;
      for (let f = 0; f < 30 * 90; f++) {
        w.t += 1 / 30;
        for (const a of sh) a.update(1 / 30, w);
        frames++;
        let hit = false;
        for (let i = 0; i < sh.length; i++)
          for (let j = i + 1; j < sh.length; j++) {
            const lim = (sh[i]!.halfWidth + sh[j]!.halfWidth) * 0.9;
            for (const p of sh[i]!.spine)
              for (const q of sh[j]!.spine) if (inside(p) && inside(q) && Math.hypot(p.x - q.x, p.y - q.y) < lim) hit = true;
          }
        if (hit) touching++;
      }
    }
    // ~20% before the look-ahead was judged at the slowed speed; ~3-4% measured after (1-3% when not reading)
    expect(touching / frames).toBeLessThan(0.08);
  }, 300_000);

  it('a smaller koi under a bigger one is drawn deeper; the bigger one on top', () => {
    const w = { w: 420, h: 800, t: 0, rand: seeded(1), dpr: 1, calm: 0 };
    const actors = koiPond().populate(w);
    const pod = actors.filter((a) => 'spine' in a && !!(a as { pod?: unknown }).pod) as unknown as { length: number }[];
    const lengths = pod.map((s) => s.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b)); // drawn smallest first
    // put the smallest right on top of the biggest: it eases into the deeper look, and back out once apart
    const small = pod[0] as unknown as { place: (w: unknown, p: unknown) => void; update: (d: number, w: unknown) => void; depth: number };
    const big = pod[pod.length - 1] as unknown as {
      place: (w: unknown, p: unknown) => void;
      update: (d: number, w: unknown) => void;
      depth: number;
    };
    // the two middling ones well out of the way, low in the panel
    (pod[1] as unknown as { place: (w: unknown, p: unknown) => void }).place(w, { x: 400, y: 620, angle: 0 });
    (pod[2] as unknown as { place: (w: unknown, p: unknown) => void }).place(w, { x: 400, y: 760, angle: 0 });
    big.place(w, { x: 200, y: 400, angle: 0 });
    small.place(w, { x: 190, y: 405, angle: 0.2 });
    for (let f = 0; f < 15; f++) small.update(1 / 30, w);
    expect(small.depth).toBeGreaterThan(0.6);
    expect(big.depth).toBe(0); // the bigger one is never beneath the smaller
    small.place(w, { x: 200, y: 40, angle: 0 });
    for (let f = 0; f < 30; f++) small.update(1 / 30, w);
    expect(small.depth).toBeLessThan(0.1);
  });

  it('animals may poke past an edge but never leave the page', () => {
    type A = { head: { x: number; y: number }; halfWidth?: number; spine?: { x: number; y: number }[] };
    for (const make of [koiPond, whales, jellyfish]) {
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
  }, 120_000); // a few simulated minutes

  it('a body never folds onto itself, even turning hard', () => {
    type P = { x: number; y: number };
    type S = { spine: P[]; halfWidth: number; head: P; length: number; pod: unknown };
    for (const make of [koiPond, whales]) {
      for (const seed of [1, 2]) {
        const w = { w: 400, h: 760, t: 0, rand: seeded(seed), dpr: 1, calm: 0 };
        const actors = make().populate(w);
        const animals = actors.filter((a) => 'pod' in a && (a as unknown as S).pod) as unknown as S[];
        expect(animals.length).toBeGreaterThan(1);
        const inside = (p: P) => p.x > 0 && p.x < w.w && p.y > 0 && p.y < w.h;
        for (let f = 0; f < 20 * 90; f++) {
          w.t += 0.05;
          for (const a of actors) a.update(0.05, w);
          for (const a of animals) {
            // parts of the body that aren't neighbours stay more than a body's width apart (where you can see them)
            for (let i = 0; i < a.spine.length; i++)
              for (let j = i + 3; j < a.spine.length; j++) {
                const p = a.spine[i]!;
                const q = a.spine[j]!;
                if (inside(p) && inside(q)) expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(a.halfWidth * 2);
              }
            // and on the page, the tightest turn still leaves head and tail well apart
            const tail = a.spine[a.spine.length - 1]!;
            if (inside(a.head) && f > 20) expect(Math.hypot(a.head.x - tail.x, a.head.y - tail.y)).toBeGreaterThan(a.length * 0.6);
          }
        }
      }
    }
  }, 120_000); // a few simulated minutes

  it('a swimming animal moves as one piece: its tiles travel with it and keep their look', () => {
    // tile states per frame (solid, pale, a bare character), counted in the fish's own tile frame: its tiles start
    // at its head (CellGrid's origin), so a tile that keeps its place on the body keeps its key
    type State = Map<string, string>;
    let frame: State = new Map();
    let style = '';
    let ox = 0;
    let oy = 0;
    const dpr = 1.25;
    const dc = Math.round(11 * dpr);
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (_t, k) => {
        if (k === 'fillRect')
          return (x: number, y: number, size: number) => {
            if (size === dc - 1)
              frame.set(`${Math.round((x - ox) / dc)},${Math.round((y - oy) / dc)}`, style.endsWith('0.95)') ? 'solid' : 'pale');
          };
        if (k === 'fillText')
          return (ch: string, x: number, y: number) => {
            const key = `${Math.floor((x - ox) / dc)},${Math.floor((y - oy) / dc)}`;
            if (!frame.has(key) && ch !== 'o') frame.set(key, 'char');
          };
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
        return () => {};
      },
      set: (_t, k, v) => {
        if (k === 'fillStyle') style = String(v);
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    type Fish = {
      place: (w: unknown, p: unknown) => void;
      update: (dt: number, w: unknown) => void;
      draw: (c: CanvasRenderingContext2D, w: unknown) => void;
      tiles: (w: unknown) => unknown;
      tileOrigin: { x: number; y: number };
      target: { x: number; y: number };
      retarget: number;
      spec: { wave: { amp: number } };
    };
    // straight on with the tail beating, straight on with a still tail (the head and body alone), and a long turn
    for (const [turn, still, most] of [
      [false, false, 0.16],
      [false, true, 0.03],
      [true, false, 0.25],
    ] as const) {
      const w = { w: 2000, h: 2000, t: 0, rand: seeded(4), dpr, calm: 0 };
      const s = koi(w, 0.6) as unknown as Fish;
      s.place(w, { x: 1000, y: 1000, angle: 0.37 });
      if (still) s.spec.wave.amp = 0;
      const frames: State[] = [];
      for (let f = 0; f < 150; f++) {
        s.target = turn ? { x: 700, y: 900 } : { x: 9000, y: 4100 };
        s.retarget = 99;
        w.t += 1 / 30;
        s.update(1 / 30, w);
        s.tiles(w);
        ({ x: ox, y: oy } = s.tileOrigin);
        s.draw(ctx, w);
        frames.push(frame);
        frame = new Map();
      }
      let flicker = 0;
      let changed = 0;
      let tiles = 0;
      for (let i = 1; i + 1 < frames.length; i++) {
        const [a, b, c] = [frames[i - 1]!, frames[i]!, frames[i + 1]!];
        for (const k of new Set([...a.keys(), ...b.keys(), ...c.keys()])) {
          tiles++;
          if (a.get(k) !== b.get(k)) changed++;
          if (a.get(k) === c.get(k) && a.get(k) !== b.get(k)) flicker++; // on, off, on again (or the other way)
        }
      }
      // measured (a koi, its tail beating hard): 12.7% of its tiles change per frame swimming straight, 1.4% with a
      // still tail (the body alone: the grid travels with it), 19.9% turning; flicker at most 0.7%
      expect(changed / tiles).toBeLessThan(most);
      expect(flicker / tiles).toBeLessThan(0.01);
      const solid = frames.map((f) => [...f.values()].filter((v) => v === 'solid').length);
      const mean = solid.reduce((x, y) => x + y, 0) / solid.length;
      expect(mean).toBeGreaterThan(30);
      for (const n of solid) expect(Math.abs(n - mean) / mean).toBeLessThan(0.15); // the same size all along
    }
  });

  it("while you read, an animal's tiles hold their shade and fade to a new one: nothing beside the text flickers", () => {
    // A tile that sat between two shades tipped back and forth as the body bent: for the koi over 700 visible jumps a
    // second, right beside the text (2026-12-29).
    const light = (c: string) => {
      const [r = 0, g = 0, b = 0, a = 1] = c.match(/[\d.]+/g)!.map(Number);
      return (0.299 * r + 0.587 * g + 0.114 * b) * a + 232 * (1 - a);
    };
    const run = (make: typeof koi, calm: number) => {
      const dc = 11;
      let frame = new Map<string, number>();
      let style = '';
      let origin = { x: 0, y: 0 };
      const ctx = new Proxy({} as Record<string, unknown>, {
        get: (_t, k) =>
          k === 'fillRect'
            ? (x: number, y: number, size: number) => {
                if (size === dc - 1) frame.set(`${Math.round((x - origin.x) / dc)},${Math.round((y - origin.y) / dc)}`, light(style));
              }
            : () => {},
        set: (_t, k, v) => {
          if (k === 'fillStyle') style = String(v);
          return true;
        },
      }) as unknown as CanvasRenderingContext2D;
      const w = { w: 770, h: 850, t: 0, rand: seeded(5), dpr: 1, calm };
      const fish = make(w as never, 1) as unknown as {
        update: (dt: number, w: unknown) => void;
        tiles: (w: unknown) => unknown;
        draw: (c: CanvasRenderingContext2D, w: unknown) => void;
        tileOrigin: { x: number; y: number };
      };
      let before: Map<string, number> | null = null;
      let jumps = 0;
      let tiles = 0;
      for (let i = 0; i < 160; i++) {
        w.t += 1 / 20;
        fish.update(1 / 20, w);
        fish.tiles(w);
        origin = fish.tileOrigin;
        fish.draw(ctx, w);
        if (before && i > 10)
          for (const [k, v] of frame) {
            const was = before.get(k);
            if (was === undefined) continue;
            tiles++;
            if (Math.abs(was - v) > 14) jumps++;
          }
        before = frame;
        frame = new Map();
      }
      return jumps / tiles;
    };
    expect(run(koi, 1)).toBeLessThan(0.006);
    expect(run(koi, 0)).toBeGreaterThan(0.04); // with no conversation open they glitter as ever
  });

  it("a jelly's bell keeps its shape as it turns and moves", () => {
    let tiles = 0;
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (_t, k) =>
        k === 'fillRect'
          ? () => void tiles++
          : k === 'measureText'
            ? () => ({ width: 5 })
            : k === 'createLinearGradient' || k === 'createRadialGradient'
              ? () => ({ addColorStop() {} })
              : () => {},
      set: () => true,
    }) as unknown as CanvasRenderingContext2D;
    const counts: number[] = [];
    for (const dpr of [1, 1.25, 2])
      for (let deg = 0; deg < 360; deg += 15)
        for (const dx of [0, 2.9, 6.1]) {
          const w = { w: 400, h: 760, t: 0, rand: seeded(5), dpr, calm: 0 };
          tiles = 0;
          jelly(w, { x: 200 + dx, y: 300 + dx * 0.7, heading: (deg * Math.PI) / 180, size: 46 }).draw(ctx, w);
          counts.push(tiles);
        }
    const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
    expect(mean).toBeGreaterThan(20); // a dome is a few dozen tiles
    for (const c of counts) expect(Math.abs(c - mean) / mean).toBeLessThan(0.2); // the same size at every angle and offset
  });
});

describe('the accent colours', () => {
  const css = readFileSync('assets/globals.css', 'utf8').replaceAll('\r\n', '\n');
  const block = (sel: string) => css.slice(css.indexOf(`${sel} {`)).split('\n}')[0]!;

  it("every animated theme has an accent of its own (Sharks showed Plain's bright blue on sand)", () => {
    for (const t of THEMES.filter((x) => x.scene)) {
      const own = block(`[data-theme='${t.id}']`);
      for (const v of ['--brand', '--brand-soft', '--brand-foreground', '--flow']) expect(own, `${t.id} ${v}`).toContain(`${v}:`);
    }
  });

  it('Sharks: the accent reads on its paper, and its own text on it (WCAG AA)', () => {
    const own = block("[data-theme='sharks']");
    const hex = (v: string) => new RegExp(`${v}: (#[0-9a-f]{6});`).exec(own)![1]!;
    const lum = (h: string) => {
      const [r, g, b] = [1, 3, 5]
        .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    expect(ratio(hex('--brand'), hex('--background'))).toBeGreaterThan(4.5);
    expect(ratio(hex('--brand'), hex('--brand-foreground'))).toBeGreaterThan(4.5);
  });
});
