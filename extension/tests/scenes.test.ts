// The living background: reading state, app signals, jellies, ripples, the sharks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Actor,
  CALM_ALPHA,
  READING,
  EVENT_LIFE,
  featherRect,
  paint,
  type Scene,
  seeded,
  settled,
  step,
  UNDER_TEXT,
  type World,
} from '@/lib/scenes/engine';
import { ALARM_TIME, Jelly, type JellyKind, stroke } from '@/lib/scenes/jellies';
import { jellyfish } from '@/lib/scenes/mosaic';
import { Ocean, oceanScene, QUIET_DEPTH, Quieted, quietness, sharkCast } from '@/lib/scenes/ocean';
import {
  bladeGlyph,
  bodyPoint,
  Bubbles,
  caustic,
  FarShark,
  gridOf,
  Riders,
  Seabed,
  smooth,
  Visitor,
  Visitors,
  VWakes,
} from '@/lib/scenes/ocean/extras';
import { SHARK_NODES } from '@/lib/scenes/ocean/world';
import { sharkHalfWidth } from '@/lib/scenes/ocean/renderer';
import { freeBand, pushOut } from '@/lib/scenes/ocean/world';
import { rippleAt, rippleRadius, RIPPLE_LIFE } from '@/lib/scenes/sea';
import { messageArea, onSceneEvent, originOf, sceneEvent } from '@/lib/scenes/signals';
import { freeGoal } from '@/lib/scenes/tiles';
import { animationEnabled, readingLevel, setAnimationEnabled, setReadingLevel } from '@/lib/theme';

const world = (o: Partial<World> = {}): World => ({
  w: 400,
  h: 760,
  t: 0,
  rand: seeded(3),
  dpr: 1,
  calm: 0,
  mood: 0,
  events: [],
  pointer: null,
  text: null,
  ...o,
});

/** A 2D context that only records: fillStyle values and the calls made. */
function recorder() {
  const calls: { op: string; args: unknown[]; style: string; alpha: number; comp: string }[] = [];
  let style = '';
  let alpha = 1;
  let comp = 'source-over';
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => {
      if (k === 'measureText') return () => ({ width: 5 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (k === 'canvas') return { width: 400, height: 760 };
      if (k === 'globalAlpha') return alpha;
      if (k === 'globalCompositeOperation') return comp;
      return (...args: unknown[]) => calls.push({ op: String(k), args, style, alpha, comp });
    },
    set: (_t, k, v) => {
      if (k === 'fillStyle') style = String(v);
      if (k === 'globalAlpha') alpha = Number(v);
      if (k === 'globalCompositeOperation') comp = String(v);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, calls };
}

describe('engine: reading state and signals', () => {
  it('eases calm and mood toward their targets and forgets old events', () => {
    const w = world({ events: [{ kind: 'send', x: 0, y: 0, t: 0 }] });
    const targets = { calm: 1, mood: 1 };
    step(w, [], 0.1, targets);
    expect(w.calm).toBeGreaterThan(0.1);
    expect(w.calm).toBeLessThan(0.3); // eased, not a jump
    for (let i = 0; i < 40; i++) step(w, [], 0.1, targets);
    expect(w.calm).toBeGreaterThan(0.99);
    expect(w.mood).toBeGreaterThan(0.99);
    expect(w.events).toHaveLength(1);
    for (let i = 0; i < EVENT_LIFE * 10; i++) step(w, [], 0.1, targets);
    expect(w.events).toHaveLength(0);
  });

  it('dt 0 (the first frame) jumps straight to the targets', () => {
    const w = world();
    step(w, [], 0, { calm: 1, mood: 0.55 });
    expect(w.calm).toBe(1);
    expect(w.mood).toBeCloseTo(0.55);
  });

  it("while reading, the messages' block is cut out of the scene (to be frosted), not elsewhere", () => {
    expect(UNDER_TEXT).toBeLessThan(CALM_ALPHA);
    const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [] };
    const actor: Actor = { update() {}, draw: (c) => c.fillRect(0, 0, 10, 10) };
    const main = recorder();
    const layer = recorder();
    // reading, text on screen: the actors' layer gets the whole block cut out (destination-out), soft-edged; the
    // frosted copy goes back in where canvases exist (not in this test)
    paint(main.ctx, layer.ctx, scene, world({ calm: 1, text: { x: 20, y: 100, w: 300, h: 200 } }), [actor]);
    const cut = layer.calls.filter((c) => c.comp === 'destination-out' && c.op === 'fillRect');
    expect(cut.length).toBeGreaterThanOrEqual(9); // the middle, four sides, four corners
    expect(cut[0]!.style).toBe('rgba(0,0,0,1)');
    const blit = main.calls.find((c) => c.op === 'drawImage');
    expect(blit?.alpha).toBeCloseTo(CALM_ALPHA);
    // not reading: no layer at all (no cut-out, no copy of the whole panel), the actors at full strength
    const main2 = recorder();
    const layer2 = recorder();
    paint(main2.ctx, layer2.ctx, scene, world({ calm: 0, text: { x: 20, y: 100, w: 300, h: 200 } }), [actor]);
    expect(layer2.calls).toHaveLength(0);
    expect(main2.calls.some((c) => c.op === 'drawImage')).toBe(false);
    expect(main2.calls.find((c) => c.op === 'fillRect')?.alpha).toBe(1);
    // reading but no messages in view: no cut-out
    const layer3 = recorder();
    paint(recorder().ctx, layer3.ctx, scene, world({ calm: 1, text: null }), [actor]);
    expect(layer3.calls.some((c) => c.comp === 'destination-out')).toBe(false);
  });

  it('a soft-edged rectangle draws nothing when empty or invisible', () => {
    const r = recorder();
    featherRect(r.ctx, { x: 0, y: 0, w: 0, h: 50 }, 20, 0.5);
    featherRect(r.ctx, { x: 0, y: 0, w: 50, h: 50 }, 20, 0);
    expect(r.calls).toHaveLength(0);
  });

  it('sends app events to whoever listens, and only with a place', () => {
    const got: string[] = [];
    const off = onSceneEvent((k, at) => got.push(`${k}@${at.x},${at.y}`));
    sceneEvent('send', { x: 1, y: 2 });
    sceneEvent('done', null);
    off();
    sceneEvent('done', { x: 3, y: 4 });
    expect(got).toEqual(['send@1,2']);
  });

  it('ripples start at the top middle of the message box, or the bottom of the panel without one', () => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ left: 10, top: 600, width: 300, height: 80 }) as DOMRect;
    expect(originOf(el)).toEqual({ x: 160, y: 600 });
    expect(originOf(null)).toEqual({ x: innerWidth / 2, y: innerHeight - 40 });
  });
});

describe('where the messages are', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });
  const rect = (left: number, top: number, w: number, h: number) => () =>
    ({ left, top, right: left + w, bottom: top + h, width: w, height: h }) as DOMRect;
  const build = (items: [number, number][]) => {
    document.body.innerHTML = '<div data-slot="message-scroller-viewport"><div data-slot="message-scroller-content"></div></div>';
    const v = document.querySelector('[data-slot=message-scroller-viewport]') as HTMLElement;
    v.getBoundingClientRect = rect(0, 100, 400, 500); // the scrolling area: y 100..600
    const c = v.firstElementChild as HTMLElement;
    for (const [top, h] of items) {
      const it = document.createElement('div');
      it.dataset.slot = 'message-scroller-item';
      it.getBoundingClientRect = rect(16, top, 368, h);
      c.appendChild(it);
    }
    // the scroller's own helper after the messages: empty, at the top left (seen in the real panel)
    const helper = document.createElement('div');
    helper.getBoundingClientRect = rect(0, 0, 0, 0);
    c.appendChild(helper);
  };

  it('covers the first message to the last, clipped to what is on screen', () => {
    build([
      [120, 60],
      [200, 150],
    ]);
    expect(messageArea()).toEqual({ x: 16, y: 120, w: 368, h: 230 });
    build([
      [-300, 200],
      [0, 900],
    ]); // a long conversation scrolled: only the visible part
    expect(messageArea()).toEqual({ x: 16, y: 100, w: 368, h: 500 });
  });

  it('is nothing without messages, or with none in view', () => {
    build([]);
    expect(messageArea()).toBeNull();
    build([[700, 100]]); // below the scrolling area
    expect(messageArea()).toBeNull();
    document.body.innerHTML = '';
    expect(messageArea()).toBeNull();
  });
});

describe('animals keep out of the text while you read', () => {
  const box = { x0: 0.15, x1: 0.85, y0: 0.1, y1: 0.9 };
  const text = { x: 16, y: 60, w: 368, h: 300 }; // the top part of a 400×760 panel

  it('goals land outside the messages when there is room', () => {
    const w = world({ calm: 1, text });
    let inside = 0;
    for (let i = 0; i < 500; i++) {
      const g = freeGoal(w, box);
      expect(g.x).toBeGreaterThanOrEqual(w.w * box.x0);
      expect(g.x).toBeLessThanOrEqual(w.w * box.x1);
      if (g.x > text.x && g.x < text.x + text.w && g.y > text.y && g.y < text.y + text.h) inside++;
    }
    expect(inside / 500).toBeLessThan(0.01);
  });

  it('outside reading, goals are just random (the same draws as before)', () => {
    const a = world({ rand: seeded(9), calm: 0, text });
    const b = world({ rand: seeded(9) });
    for (let i = 0; i < 20; i++) {
      const g = freeGoal(a, box);
      const x = b.w * (box.x0 + b.rand() * (box.x1 - box.x0));
      const y = b.h * (box.y0 + b.rand() * (box.y1 - box.y0));
      expect(g.x).toBeCloseTo(x);
      expect(g.y).toBeCloseTo(y);
    }
  });

  it('text over the whole panel: still a goal in the box (the one nearest an edge of the text)', () => {
    const w = world({ calm: 1, text: { x: -10, y: -10, w: 500, h: 900 } });
    const g = freeGoal(w, box);
    expect(Number.isFinite(g.x) && Number.isFinite(g.y)).toBe(true);
  });

  it('jellies gather in the free part of the panel while you read', () => {
    const w = world({ calm: 1, text: { x: 0, y: 0, w: 400, h: 380 } }); // the top half is text
    const jellies = (['nettle', 'moon', 'atolla', 'comb'] as JellyKind[]).map((k) => new Jelly(w, k, 'amber', 1));
    for (const j of jellies) j.others = jellies;
    let below = 0;
    let n = 0;
    for (let f = 0; f < 30 * 90; f++) {
      w.t += 1 / 30;
      for (const j of jellies) j.update(1 / 30, w);
      if (f > 30 * 30) {
        for (const j of jellies) {
          n++;
          if (j.head.y > 380) below++;
        }
      }
    }
    expect(below / n).toBeGreaterThan(0.75);
  }, 60_000); // a simulated minute or more
});

describe('jellies', () => {
  it('a pulse is a short power stroke and a long glide', () => {
    let on = 0;
    const N = 1000;
    for (let i = 0; i < N; i++) {
      const c = stroke((i / N) * Math.PI * 2);
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThanOrEqual(1);
      if (c > 0) on++;
    }
    expect(on / N).toBeCloseTo(0.3, 1);
  });

  for (const kind of ['nettle', 'moon', 'atolla', 'comb'] as JellyKind[]) {
    it(`a ${kind} stays on the page for minutes, sinking or not`, () => {
      for (const calm of [0, 1]) {
        const w = world({ rand: seeded(kind.length + calm), calm });
        const j = new Jelly(w, kind);
        for (let f = 0; f < 30 * 240; f++) {
          w.t += 1 / 30;
          j.update(1 / 30, w);
          const { x, y } = j.head;
          expect(x).toBeGreaterThan(-40);
          expect(x).toBeLessThan(w.w + 40);
          expect(y).toBeGreaterThan(-40);
          expect(y).toBeLessThan(w.h + 40);
        }
      }
    }, 60_000); // a simulated minute or more
  }

  it('the burglar alarm: on touch, not again for a while, never on a still frame or far away', () => {
    const w = world();
    const j = new Jelly(w, 'atolla');
    const c = j.center();
    w.pointer = { x: c.x, y: c.y };
    w.t += 0.05;
    j.update(0.05, w);
    expect(j.alarmLeft).toBeGreaterThan(ALARM_TIME - 0.1);
    // the pointer stays: it rings out once, then waits out its cooldown (no strobing)
    let rings = 0;
    let last = j.alarmLeft;
    for (let f = 0; f < 30 * 4; f++) {
      w.t += 1 / 30;
      j.update(1 / 30, w);
      const cc = j.center();
      w.pointer = { x: cc.x, y: cc.y };
      if (j.alarmLeft > last + 0.5) rings++;
      last = j.alarmLeft;
    }
    expect(rings).toBe(0);
    // a still frame never flashes; a far jelly never does
    const still = world({ still: true });
    const s = new Jelly(still, 'moon');
    const sc = s.center();
    still.pointer = { x: sc.x, y: sc.y };
    s.update(0.05, still);
    expect(s.alarmLeft).toBe(0);
    const far = new Jelly(w, 'moon', 'amber', 0);
    const fc = far.center();
    w.pointer = { x: fc.x, y: fc.y };
    far.update(0.05, w);
    expect(far.alarmLeft).toBe(0);
  }, 60_000); // a simulated minute or more

  it("an answer's ripple sets the alarm off as it reaches a jelly; a question's doesn't", () => {
    for (const kind of ['done', 'send'] as const) {
      const w = world();
      const j = new Jelly(w, 'nettle');
      const c = j.center();
      w.events = [{ kind, x: c.x, y: c.y + 200, t: 0 }]; // 200 px away
      let rang = false;
      for (let f = 0; f < 30 * 2; f++) {
        w.t += 1 / 30;
        j.update(1 / 30, w);
        if (j.alarmLeft > 0) rang = true;
      }
      expect(rang).toBe(kind === 'done');
    }
  }, 60_000); // a simulated minute or more

  it('pulses faster while the assistant thinks', () => {
    const count = (mood: number) => {
      const w = world({ mood, rand: seeded(1) });
      const j = new Jelly(w, 'nettle') as unknown as { phase: number; update: (d: number, w: World) => void };
      const p0 = j.phase;
      for (let f = 0; f < 300; f++) j.update(1 / 30, w);
      return j.phase - p0;
    };
    expect(count(1) / count(0)).toBeGreaterThan(1.8);
  }, 60_000); // a simulated minute or more

  it('the comb jelly shimmers in colours; the others glow', () => {
    const w = world({ t: 3 });
    const r = recorder();
    new Jelly(w, 'comb', 'amber', 1, { x: 200, y: 300, heading: -Math.PI / 2 }).draw(r.ctx, w);
    const hues = new Set(r.calls.filter((c) => c.style.startsWith('hsla')).map((c) => c.style.split(',')[0]));
    expect(hues.size).toBeGreaterThan(4);
    const r2 = recorder();
    new Jelly(w, 'moon', 'abyss', 1, { x: 200, y: 300, heading: 0 }).draw(r2.ctx, w);
    expect(r2.calls.filter((c) => c.op === 'fillRect').length).toBeGreaterThan(20);
  });

  it('both palettes draw every scene', () => {
    for (const p of ['amber', 'abyss'] as const) {
      const w = world();
      const actors = jellyfish(p).populate(w);
      expect(actors.length).toBeGreaterThan(10);
      const r = recorder();
      for (const a of actors) a.draw(r.ctx, w);
      expect(r.calls.length).toBeGreaterThan(100);
    }
  }, 60_000); // a simulated minute or more
});

describe('ripples', () => {
  it('a ripple front passes a point once, at the right time', () => {
    const w = world({ events: [{ kind: 'done', x: 0, y: 0, t: 0 }] });
    const hits: number[] = [];
    for (let f = 0; f < 30 * RIPPLE_LIFE; f++) {
      w.t = f / 30;
      if (rippleAt(w, 200, 0)) hits.push(w.t);
    }
    expect(hits.length).toBeGreaterThan(0);
    const mid = hits[Math.floor(hits.length / 2)]!;
    expect(rippleRadius(mid)).toBeCloseTo(200, -1);
    expect(hits[hits.length - 1]! - hits[0]!).toBeLessThan(0.3);
    expect(rippleAt({ ...w, still: true }, 200, 0)).toBeNull();
  });
});

describe('the sharks (ascii-sharks, in our engine)', () => {
  type Pt = { x: number; y: number };
  const sharksOf = (o: Ocean) => o.world.sharks;
  const head = (sh: { nodes: Float32Array }): Pt => ({ x: sh.nodes[0]!, y: sh.nodes[1]! });
  const spine = (sh: { nodes: Float32Array }): Pt[] => {
    const out: Pt[] = [];
    for (let i = 0; i < sh.nodes.length; i += 2) out.push({ x: sh.nodes[i]!, y: sh.nodes[i + 1]! });
    return out;
  };
  const ocean = (w: World) => new Ocean('light', w);
  const run = (o: Ocean, w: World, seconds: number, each?: () => void) => {
    for (let f = 0; f < seconds * 30; f++) {
      w.t += 1 / 30;
      o.update(1 / 30, w);
      each?.();
    }
  };

  it('four sharks in the side panel, five in a wide one, biggest first, never longer than 240 px', () => {
    const cast = sharkCast(400);
    expect(cast).toHaveLength(4);
    expect(cast.some((c) => c.kind === 'thresher')).toBe(false);
    expect(sharkCast(900)).toHaveLength(5);
    expect(cast[0]!.size).toBe(Math.max(...cast.map((c) => c.size)));
    expect(sharksOf(ocean(world()))).toHaveLength(4);
    expect(Math.max(...sharksOf(ocean(world())).map((s) => s.length))).toBeCloseTo(176, 0); // a 400 px panel: as before
    const wide = sharksOf(ocean(world({ w: 1266, h: 860 })));
    expect(Math.max(...wide.map((s) => s.length))).toBeLessThanOrEqual(240);
  });

  it('the same seed gives the same water (the still frame looks the same every time)', () => {
    const snap = (seed: number) => {
      const w = world({ rand: seeded(seed) });
      const o = ocean(w);
      run(o, w, 3);
      return [...sharksOf(o).flatMap((sh) => [...sh.nodes]), ...o.world.fish.flatMap((f) => [f.x, f.y])].map((v) => v.toFixed(3));
    };
    expect(snap(7)).toEqual(snap(7));
    expect(snap(7)).not.toEqual(snap(8));
  });

  it('runs at 60 steps a second, a third of the pace while you read, and catches up at most 8 steps', () => {
    const w = world();
    const o = ocean(w);
    const t0 = o.world.time;
    run(o, w, 2);
    expect(o.world.time - t0).toBeCloseTo(2, 1);
    w.calm = 1;
    const t1 = o.world.time;
    run(o, w, 2);
    expect(o.world.time - t1).toBeCloseTo(2 * 0.35, 1);
    w.calm = 0;
    const t2 = o.world.time;
    o.update(1, w); // a one-second stall: no burst of a whole second's simulation
    expect(o.world.time - t2).toBeCloseTo(8 / 60, 5);
  });

  it('the whole shark stays in the panel', () => {
    for (const seed of [1, 2, 3]) {
      const w = world({ rand: seeded(seed) });
      const o = ocean(w);
      let frames = 0;
      let out = 0;
      run(o, w, 60, () => {
        frames++;
        for (const sh of sharksOf(o)) if (spine(sh).some((p) => p.x < -4 || p.y < -4 || p.x > w.w + 4 || p.y > w.h + 4)) out++;
      });
      expect(out, `seed ${seed}: shark-frames with a part out of the panel`).toBe(0);
      expect(frames).toBe(1800);
    }
  }, 60_000);

  it('while you read, the sharks keep out of the messages (as far as there is room beside them)', () => {
    // a short conversation (half the panel free below it) and a long one (a 210 px strip left)
    const short = { x: 16, y: 64, w: 368, h: 300 };
    const tall = { x: 20, y: 120, w: 360, h: 430 };
    const measure = (text: typeof short, reading: boolean) => {
      const inside = (p: Pt) => p.x > text.x && p.x < text.x + text.w && p.y > text.y && p.y < text.y + text.h;
      let n = 0;
      let hits = 0;
      let out = 0;
      for (const seed of [1, 2, 3]) {
        const w = world({ rand: seeded(seed), calm: reading ? 1 : 0, text: reading ? text : null });
        const o = ocean(w);
        run(o, w, 30); // settle: at the reading pace a shark takes a while to cross the text
        run(o, w, 60, () => {
          for (const sh of sharksOf(o)) {
            n++;
            if (inside(head(sh))) hits++;
            if (spine(sh).some((p) => p.x < -4 || p.y < -4 || p.x > w.w + 4 || p.y > w.h + 4)) out++;
          }
        });
      }
      return { share: hits / n, out: out / n };
    };
    // measured (heads over the text): short 70% swimming free, 5.4% while you read; tall 78% free, 31% reading
    // (five sharks don't fit in the strip; the fade behind the lines keeps the text clear); none out of the frame
    const freeShort = measure(short, false).share;
    const readShort = measure(short, true);
    expect(readShort.share).toBeLessThan(0.1);
    expect(readShort.share).toBeLessThan(freeShort * 0.2);
    expect(readShort.out).toBeLessThan(0.005);
    const readTall = measure(tall, true);
    expect(readTall.share).toBeLessThan(0.45);
    expect(readTall.out).toBeLessThan(0.005);
  }, 180_000);

  it('the free part beside the text: the biggest band, or none when it is too small to swim in', () => {
    expect(freeBand({ x: 16, y: 64, w: 368, h: 300 }, 400, 760)).toEqual({ x: 0, y: 364, w: 400, h: 396 });
    expect(freeBand({ x: 0, y: 0, w: 260, h: 760 }, 400, 760)).toEqual({ x: 260, y: 0, w: 140, h: 760 });
    expect(freeBand({ x: 10, y: 40, w: 380, h: 650 }, 400, 760)).toBeNull(); // a long conversation: nowhere to go
    expect(freeBand({ x: -50, y: -50, w: 900, h: 900 }, 400, 760)).toBeNull(); // bigger than the panel
    // the push: toward the free part from inside, fading out over the margin outside, nothing beyond
    const p = { x: 0, y: 0, w: 0 };
    const box = { x: 100, y: 100, w: 200, h: 200 };
    pushOut(110, 150, box, 40, { x: 200, y: 600 }, p);
    expect(p.w).toBe(1);
    expect(p.y).toBeGreaterThan(0.9); // down, to the free part (not left, the nearest side)
    pushOut(200, 320, box, 40, { x: 200, y: 600 }, p);
    expect(p).toMatchObject({ x: 0, y: 1, w: 0.5 });
    pushOut(200, 350, box, 40, { x: 200, y: 600 }, p);
    expect(p.w).toBe(0);
  });

  it('sharks keep clear of each other: they look ahead, and one shark takes a school at a time', () => {
    // a deep overlap: some part of one body inside the other's by more than half their combined width
    const half = (sh: { kind: Parameters<typeof sharkHalfWidth>[0] }, s: number) => Math.max(0, sharkHalfWidth(sh.kind, s));
    const deep = (a: (typeof sharks)[number], b: (typeof sharks)[number]) => {
      for (let i = 0; i < SHARK_NODES; i++)
        for (let j = 0; j < SHARK_NODES; j++) {
          const reach = half(a, i / (SHARK_NODES - 1)) * a.length + half(b, j / (SHARK_NODES - 1)) * b.length;
          if (Math.hypot(a.nodes[i * 2]! - b.nodes[j * 2]!, a.nodes[i * 2 + 1]! - b.nodes[j * 2 + 1]!) < reach * 0.5) return true;
        }
      return false;
    };
    let sharks = new Ocean('light', world()).world.sharks;
    const share = (text: { x: number; y: number; w: number; h: number } | null) => {
      let frames = 0;
      let hit = 0;
      for (const seed of [1, 2, 3]) {
        const w = world({ rand: seeded(seed), calm: text ? 1 : 0, text });
        const o = ocean(w);
        sharks = o.world.sharks;
        run(o, w, 10);
        run(o, w, 60, () => {
          frames++;
          if (sharks.some((a, i) => sharks.slice(i + 1).some((b) => deep(a, b)))) hit++;
        });
      }
      return hit / frames;
    };
    // measured (400×760, five sharks): deep overlaps in 30% of frames swimming free before (theirs), 9% now;
    // reading a short conversation 43% → 21% (five sharks share the strip below the text)
    expect(share(null)).toBeLessThan(0.15);
    expect(share({ x: 16, y: 64, w: 368, h: 300 })).toBeLessThan(0.3);
  }, 240_000);

  it('the biggest shark is drawn on top; a smaller one beneath it sinks (fainter) and comes back up', () => {
    const w = world();
    const o = ocean(w);
    const [big, small] = [...o.world.sharks].sort((a, b) => b.length - a.length);
    // lay the small one across the big one's middle
    for (let k = 0; k < SHARK_NODES; k++) {
      big!.nodes[k * 2] = 120 + k * (big!.length / (SHARK_NODES - 1));
      big!.nodes[k * 2 + 1] = 400;
      small!.nodes[k * 2] = 200;
      small!.nodes[k * 2 + 1] = 330 + k * (small!.length / (SHARK_NODES - 1));
    }
    for (const sh of o.world.sharks) if (sh !== big && sh !== small) for (let k = 0; k < SHARK_NODES * 2; k++) sh.nodes[k] = -5000;
    big!.heading = 0;
    small!.heading = Math.PI / 2;
    o.renderer.prepare(o.world, 1 / 60);
    const r = o.renderer as unknown as {
      sharkKind: Uint8Array;
      sharkFlag: Uint8Array;
      cellWidth: number;
      cellHeight: number;
      cols: number;
    };
    const at = (x: number, y: number) => Math.floor(y / r.cellHeight) * r.cols + Math.floor(x / r.cellWidth);
    const kinds = ['classic', 'hammerhead', 'tiger', 'zebra', 'greathammer', 'mako', 'thresher', 'nurse', 'whale']; // their SHAPES order
    expect(r.sharkFlag[at(200, 400)]).toBeGreaterThan(0);
    expect(kinds[r.sharkKind[at(200, 400)]!]).toBe(big!.kind); // where they cross, the bigger one shows
    // sinking: eased over about a third of a second, both ways
    small!.under = 0;
    (o.world as unknown as { easeUnder: (dt: number) => void }).easeUnder(0.5);
    expect(small!.under).toBeGreaterThan(0.7);
    expect(big!.under).toBe(0);
    for (let k = 0; k < SHARK_NODES; k++) small!.nodes[k * 2] = 380;
    (o.world as unknown as { easeUnder: (dt: number) => void }).easeUnder(0.5);
    expect(small!.under).toBeLessThan(0.3);
  });

  it('an app event is a splash: once, where it happened, scattering the fish; none on a still frame', () => {
    const w = world();
    const o = ocean(w);
    run(o, w, 1);
    const near = (p: Pt) => o.world.fish.filter((f) => f.alive && Math.hypot(f.x - p.x, f.y - p.y) < 200);
    // put some fish where the splash will be
    const at = { x: 200, y: 400 };
    for (const f of o.world.fish.slice(0, 20)) {
      f.x = at.x + 40;
      f.y = at.y;
      f.alarm = 0;
    }
    w.events = [{ kind: 'touch', ...at, t: w.t }];
    o.update(1 / 60, w);
    o.update(1 / 60, w); // the same event again: no second splash
    const splashes = o.world.events.filter((e) => e.kind === 'splash');
    expect(splashes).toHaveLength(1);
    expect(splashes[0]).toMatchObject(at);
    expect(near(at).some((f) => f.alarm > 0.5)).toBe(true);

    const s = world({ still: true });
    const so = ocean(s);
    s.events = [{ kind: 'send', x: 200, y: 400, t: 0 }];
    so.update(1 / 60, s);
    expect(so.world.events.filter((e) => e.kind === 'splash')).toHaveLength(0);
  });

  it('while the assistant thinks, the sharks hunt', () => {
    const hunting = (mood: number) => {
      let n = 0;
      let on = 0;
      for (const seed of [1, 2, 3]) {
        const w = world({ rand: seeded(seed), mood });
        const o = ocean(w);
        for (const sh of sharksOf(o)) sh.hunger = 0; // fed: only the assistant's thinking makes them hunt now
        run(o, w, 8, () => {
          for (const sh of sharksOf(o)) {
            n++;
            if (sh.hunger > 0.3 && sh.target?.alive) on++;
          }
        });
      }
      return on / n;
    };
    // fed sharks don't hunt for ~10 s (hunger grows 0.03/s, they hunt above 0.3); thinking makes them hungry at once
    expect(hunting(0)).toBe(0);
    expect(hunting(1)).toBeGreaterThan(0.3);
  }, 60_000);

  it('the pointer is a predator only while it is over the panel', () => {
    const w = world({ pointer: { x: 100, y: 100 } });
    const o = ocean(w);
    o.update(1 / 60, w);
    expect(o.world.pointer).toMatchObject({ x: 100, y: 100, active: true });
    w.pointer = null;
    o.update(1 / 60, w);
    expect(o.world.pointer.active).toBe(false);
  });

  it('draws onto the scene layer it is given, leaving its state as it was', () => {
    for (const theme of ['light', 'dark'] as const) {
      const { ctx, calls } = recorder();
      const w = world({ dpr: 1.25 });
      const scene = oceanScene(theme);
      const actors = scene.populate(w);
      for (let f = 0; f < 30; f++) for (const a of actors) a.update(1 / 30, w);
      for (const a of actors) a.draw(ctx, w);
      const saves = calls.filter((c) => c.op === 'save').length;
      expect(saves).toBeGreaterThan(0);
      expect(calls.filter((c) => c.op === 'restore').length).toBe(saves);
      expect(calls.filter((c) => c.op === 'fillText').length, theme).toBeGreaterThan(200); // the characters
    }
  });

  it('a resize re-fits the water to the panel', () => {
    const w = world();
    const o = ocean(w);
    run(o, w, 1);
    w.w = 900;
    w.h = 700;
    run(o, w, 1);
    expect(o.world.width).toBe(900);
    expect(o.world.height).toBe(700);
  });
});

describe("the sharks' sea: light, seabed, visitors, wakes, riders", () => {
  const run = (actors: Actor[], w: World, seconds: number, each?: () => void) => {
    for (let f = 0; f < seconds * 30; f++) {
      w.t += 1 / 30;
      for (const a of actors) a.update(1 / 30, w);
      each?.();
    }
  };

  it('is drawn bottom to top: light, seabed, specks, the far shark, a visitor, shadows, wakes, the sharks, riders, bubbles, ripples', () => {
    const actors = oceanScene('light').populate(world());
    // (the busy extras are wrapped in Quieted, which fades them while you read)
    expect(actors.map((a) => ((a as { inner?: Actor }).inner ?? a).constructor.name)).toEqual([
      'Sunlight',
      'Seabed',
      'Specks',
      'FarShark',
      'Visitors',
      'Shadows',
      'VWakes',
      'Ocean',
      'Riders',
      'Bubbles',
      'Ripples',
    ]);
  });

  it('caustics: a thin web of light, the same for the same time', () => {
    let lit = 0;
    let n = 0;
    for (let x = 0; x < 400; x += 6)
      for (let y = 0; y < 760; y += 6) {
        const v = smooth(0.2, 0.85, caustic(x, y, 4));
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
        n++;
        if (v > 0.5) lit++;
      }
    expect(lit / n).toBeGreaterThan(0.04);
    expect(lit / n).toBeLessThan(0.25);
    expect(caustic(123, 456, 7)).toBe(caustic(123, 456, 7));
  });

  it('line characters follow the direction', () => {
    expect(bladeGlyph(0)).toBe('-');
    expect(bladeGlyph(Math.PI / 4)).toBe('\\'); // down-right, y down
    expect(bladeGlyph(Math.PI / 2)).toBe('|');
    expect(bladeGlyph((3 * Math.PI) / 4)).toBe('/');
    expect(bladeGlyph(-Math.PI / 4)).toBe('/');
  });

  it('the seabed keeps to the edges, out of the reading column (all but the sand ripples)', () => {
    const w = world();
    const bed = new Seabed('light', w);
    const { ctx, calls } = recorder();
    bed.update(1 / 30, w);
    bed.draw(ctx, w);
    // rocks are filled cells; grass is green characters: both within a quarter of the panel of an edge
    const near = (x: number) => x < w.w * 0.25 || x > w.w * 0.75;
    const rocks = calls.filter((c) => c.op === 'fillRect' && !c.style.startsWith('rgba(52,58,64')); // not their shadows
    expect(rocks.length).toBeGreaterThan(20);
    for (const c of rocks) expect(near(c.args[0] as number), `rock cell at x ${c.args[0]}`).toBe(true);
    const grass = calls.filter((c) => c.op === 'fillText' && /rgba\((88|70|108|62),/.test(c.style));
    expect(grass.length).toBeGreaterThan(20);
    for (const c of grass) expect(near(c.args[1] as number)).toBe(true);
  });

  it('a visitor comes after 25-40 s, one at a time, a manta then a turtle, crosses and leaves; never on a still frame', () => {
    const w = world();
    const v = new Visitors('light', w);
    run([v], w, 24);
    expect(v.current).toBeNull();
    run([v], w, 17);
    expect(v.current?.kind).toBe('manta');
    const first = v.current!;
    let seen = false;
    let gone = 0;
    const kinds: string[] = [];
    let last: unknown = null;
    run([v], w, 400, () => {
      if (v.current && v.current !== last) kinds.push(v.current.kind);
      last = v.current;
      if (v.current === first) {
        const x = first.x;
        const y = first.y;
        if (x > 0 && x < w.w && y > 0 && y < w.h) seen = true;
      } else if (!gone) gone = w.t;
    });
    expect(seen).toBe(true); // it crossed the panel
    expect(gone).toBeGreaterThan(0); // and left
    expect(kinds.slice(0, 3)).toEqual(['manta', 'turtle', 'manta']); // in turn, one at a time

    const s = world({ still: true });
    const sv = new Visitors('light', s);
    run([sv], s, 60);
    expect(sv.current).toBeNull();
  }, 60_000);

  it("a visitor's characters ride with its body: moved by whole cells, the same characters, moved", () => {
    const w = world();
    const g = gridOf(w);
    const v = new Visitor('turtle', w, 1);
    v.heading = 0;
    const shot = (x: number, y: number) => {
      v.x = x;
      v.y = y;
      const { ctx, calls } = recorder();
      v.draw(ctx, w, 'light', g, 'rgba(0,0,0,0.1)');
      return calls
        .filter((c) => c.op === 'fillText')
        .map((c) => `${Math.round(((c.args[1] as number) - x) * 10)},${Math.round(((c.args[2] as number) - y) * 10)}:${c.args[0]}`)
        .sort();
    };
    const a = shot(200, 300);
    expect(a.length).toBeGreaterThan(30);
    expect(shot(200 + g.cw * 3, 300 + g.ch * 2)).toEqual(a);
  });

  it("points along a shark's body: on the spine, ahead of the snout, and to its left", () => {
    const w = world();
    const o = new Ocean('light', w);
    const sh = o.world.sharks[0]!;
    const n = sh.nodes;
    expect(bodyPoint(sh, 0, 0).x).toBeCloseTo(n[0]!, 5);
    expect(bodyPoint(sh, 1, 0).y).toBeCloseTo(n[(SHARK_NODES - 1) * 2 + 1]!, 5);
    const ahead = bodyPoint(sh, -0.1, 0);
    expect(Math.hypot(ahead.x - n[0]!, ahead.y - n[1]!)).toBeCloseTo(sh.length * 0.1, 3);
    // to its left (y down): a quarter turn counter-clockwise from the way it swims
    const p = bodyPoint(sh, 0.3, 10);
    const c = bodyPoint(sh, 0.3, 0);
    const cross = Math.cos(c.angle) * (p.y - c.y) - Math.sin(c.angle) * (p.x - c.x);
    expect(cross).toBeCloseTo(-10, 3);
  });

  it('V-wakes: only from a shark on the move, spreading out from its path, gone after 1.8 s, none on a still frame', () => {
    const w = world();
    const o = new Ocean('light', w);
    const wakes = new VWakes('light', () => o.world);
    for (const sh of o.world.sharks) sh.speed = 10;
    wakes.update(1 / 30, w);
    expect(wakes.marks).toHaveLength(0);
    run([o, wakes], w, 3);
    expect(wakes.marks.length).toBeGreaterThan(10);
    const t = o.world.time;
    for (const m of wakes.marks) expect(t - m.born).toBeLessThan(1.8);
    // the marks just left: a pair per shark, spreading sideways, away from the path (perpendicular to the way it
    // swims), each to its own side, at the Kelvin rate
    wakes.marks = [];
    (wakes as unknown as { last: Map<number, number> }).last.clear();
    for (const sh of o.world.sharks) sh.speed = 60;
    wakes.update(1 / 30, w);
    expect(wakes.marks).toHaveLength(o.world.sharks.length * 2);
    o.world.sharks.forEach((sh, i) => {
      const at = bodyPoint(sh, 0.3, 0);
      const [l, r] = [wakes.marks[i * 2]!, wakes.marks[i * 2 + 1]!];
      for (const m of [l, r]) {
        const along = (m.vx * Math.cos(at.angle) + m.vy * Math.sin(at.angle)) / Math.hypot(m.vx, m.vy);
        expect(Math.abs(along)).toBeLessThan(1e-6);
        expect(Math.hypot(m.vx, m.vy)).toBeCloseTo(60 * Math.tan((19.47 * Math.PI) / 180), 3);
        // moving away from the spine
        const out = (m.x - at.x) * m.vx + (m.y - at.y) * m.vy;
        expect(out).toBeGreaterThan(0);
      }
    });
    const s = world({ still: true });
    const so = new Ocean('light', s);
    const sw = new VWakes('light', () => so.world);
    run([so, sw], s, 3);
    expect(sw.marks).toHaveLength(0);
  });

  it('remoras and pilot fish keep with the biggest shark', () => {
    const w = world();
    const o = new Ocean('light', w);
    const riders = new Riders('light', () => o.world.sharks, w);
    let far = 0;
    let n = 0;
    run([o, riders], w, 20, () => {
      const big = o.world.sharks.reduce((a, b) => (b.length > a.length ? b : a));
      for (const r of (riders as unknown as { riders: { x: number; y: number }[] }).riders) {
        n++;
        const head = { x: big.nodes[0]!, y: big.nodes[1]! };
        if (Math.hypot(r.x - head.x, r.y - head.y) > big.length * 0.8) far++;
      }
    });
    expect(far / n).toBeLessThan(0.02);
  });

  it('bubbles now and then, which pop; none on a still frame', () => {
    const w = world();
    const o = new Ocean('light', w);
    const b = new Bubbles('light', () => o.world.sharks, w);
    let most = 0;
    run([o, b], w, 30, () => (most = Math.max(most, b.bubbles.length)));
    expect(most).toBeGreaterThan(1);
    for (const x of b.bubbles) expect(x.age).toBeLessThan(x.life);
    const s = world({ still: true });
    const sb = new Bubbles('light', () => o.world.sharks, s);
    run([sb], s, 30);
    expect(sb.bubbles).toHaveLength(0);
  });

  it("the sharks' shadows: cells beside them on the seabed, faint; none without a lift", () => {
    const w = world();
    const o = new Ocean('light', w);
    run([o], w, 1);
    const shadows = (lift: { x: number; y: number } | null) => {
      o.renderer.shadowLift = lift;
      o.renderer.prepare(o.world, 1 / 60);
      const { ctx, calls } = recorder();
      o.renderer.paintShadows(ctx);
      return calls.filter((c) => c.op === 'fillRect');
    };
    const cells = shadows({ x: 0.07, y: 0.09 });
    expect(cells.length).toBeGreaterThan(20);
    expect(new Set(cells.map((c) => c.style))).toEqual(new Set(['rgba(52,58,64,0.075)']));
    expect(shadows(null)).toHaveLength(0);
  });

  it('the far shark is faint, slower, and keeps out of the text while you read', () => {
    const w = world();
    const far = new FarShark('light', w);
    const near = new Ocean('light', w);
    run([far, near], w, 2);
    expect(far.world.time).toBeLessThan(near.world.time * 0.7);
    const { ctx, calls } = recorder();
    far.draw(ctx);
    const drawn = calls.filter((c) => c.op === 'fillRect' || c.op === 'fillText');
    expect(drawn.length).toBeGreaterThan(0);
    for (const c of drawn) expect(c.alpha).toBeLessThanOrEqual(0.16);
    w.calm = 1;
    w.text = { x: 10, y: 10, w: 380, h: 300 };
    far.update(1 / 30, w);
    expect(far.world.avoid).toEqual(w.text);
  });
});

describe('the sharks while you read: quiet shadows, not a faded copy', () => {
  /** A canvas the renderer can make in tests: records what's drawn onto it, keeps image data. */
  class FakeCanvas {
    width: number;
    height: number;
    constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return new Proxy({} as Record<string, unknown>, {
        get: (_t, k) =>
          k === 'canvas'
            ? this
            : k === 'createImageData'
              ? (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h })
              : () => {},
        set: () => true,
      });
    }
  }
  afterEach(() => vi.unstubAllGlobals());

  it('a conversation opening makes the renderer quiet, as deep as the reading setting says', () => {
    const w = world();
    const o = new Ocean('light', w);
    o.update(1 / 60, w);
    expect(o.renderer.quiet).toBe(0);
    w.calm = 1;
    o.update(1 / 60, w);
    expect(o.renderer.quiet).toBe(1);
    expect(o.renderer.quietDepth).toBe(QUIET_DEPTH.balanced);
    w.reading = 'vivid';
    o.update(1 / 60, w);
    expect(o.renderer.quietDepth).toBeGreaterThan(QUIET_DEPTH.balanced);
    // eased: half-way through the change, half-way between the looks
    w.calm = 0.5;
    o.update(1 / 60, w);
    expect(o.renderer.quiet).toBeCloseTo(0.5, 1);
    expect(quietness({ ...w, calm: 0.02 })).toBe(0);
  });

  it('quiet: no characters on the sharks, one smooth image of their shapes instead; full detail when not reading', () => {
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    const draw = (calm: number) => {
      const w = world({ calm, dpr: 1 });
      const o = new Ocean('light', w);
      o.world.fish = [];
      for (let f = 0; f < 30; f++) o.update(1 / 60, w);
      const { ctx, calls } = recorder();
      o.draw(ctx);
      const glyphs = calls.filter((c) => c.op === 'fillText').length;
      const images = calls.filter((c) => c.op === 'drawImage').length;
      const deep = (o.renderer as unknown as { deep: { img: { data: Uint8ClampedArray } } | null }).deep;
      let covered = 0;
      if (deep) for (let i = 3; i < deep.img.data.length; i += 4) if (deep.img.data[i]! > 0) covered++;
      return { glyphs, images, covered };
    };
    const full = draw(0);
    const quiet = draw(1);
    expect(full.glyphs).toBeGreaterThan(100); // the detailed look: characters on every cell
    expect(full.images).toBe(0);
    expect(quiet.glyphs).toBe(0);
    expect(quiet.images).toBe(1); // the shapes, scaled up smoothly
    expect(quiet.covered).toBeGreaterThan(500); // and the image really holds the sharks' shapes
  });

  it('the engine leaves a quiet-reading scene at full strength (it quiets itself), and still frosts the messages', () => {
    const actor: Actor = { update() {}, draw: (c) => c.fillRect(0, 0, 10, 10) };
    const blit = (quietReading: boolean) => {
      const main = recorder();
      const layer = recorder();
      const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [], quietReading };
      paint(main.ctx, layer.ctx, scene, world({ calm: 1, text: { x: 20, y: 100, w: 300, h: 200 } }), [actor]);
      return { alpha: main.calls.find((c) => c.op === 'drawImage')!.alpha, cut: layer.calls.some((c) => c.comp === 'destination-out') };
    };
    expect(blit(true)).toEqual({ alpha: 1, cut: true });
    expect(blit(false).alpha).toBeCloseTo(CALM_ALPHA);
  });

  it('busy extras step back while you read, each by its own amount', () => {
    const drawn: number[] = [];
    const inner: Actor = { update() {}, draw: (c) => drawn.push(c.globalAlpha) };
    // a fresh context each time (the recorder doesn't track save/restore)
    new Quieted(inner, 1).draw(recorder().ctx, world({ calm: 1 }));
    expect(drawn).toHaveLength(0); // gone: not drawn at all
    new Quieted(inner, 0.5).draw(recorder().ctx, world({ calm: 1 }));
    expect(drawn[0]).toBeCloseTo(0.5);
    new Quieted(inner, 1).draw(recorder().ctx, world({ calm: 0 }));
    expect(drawn[1]).toBeCloseTo(1); // not reading: untouched
  });
});

describe('the animation setting', () => {
  afterEach(() => localStorage.clear());

  it('is on by default, remembered off, and announced', () => {
    expect(animationEnabled()).toBe(true);
    const seen: unknown[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener('askthepage-motion-change', on);
    setAnimationEnabled(false);
    expect(animationEnabled()).toBe(false);
    expect(localStorage.getItem('askthepage-motion')).toBe('off');
    setAnimationEnabled(true);
    expect(animationEnabled()).toBe(true);
    window.removeEventListener('askthepage-motion-change', on);
    expect(seen).toEqual([false, true]);
  });

  it('storage that throws: still works (on), and turning it off does not crash', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(animationEnabled()).toBe(true);
    expect(() => setAnimationEnabled(false)).not.toThrow();
    get.mockRestore();
    set.mockRestore();
  });
});

describe('the fade follows the lines of text', () => {
  let linesFor: (r: Range) => DOMRectList = () => [] as unknown as DOMRectList;
  const proto = Range.prototype as unknown as { getClientRects?: () => DOMRectList };
  beforeEach(() => {
    proto.getClientRects = function (this: Range) {
      return linesFor(this);
    };
  });
  afterEach(() => {
    document.body.innerHTML = '';
    delete proto.getClientRects;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const box = (left: number, top: number, w: number, h: number) =>
    ({ left, top, right: left + w, bottom: top + h, width: w, height: h, x: left, y: top }) as DOMRect;

  /** A message list: the viewport y 100..600, one message with two text nodes on one line, one on the next, a
   *  code block (a whole box) and text inside the code (not measured as lines). */
  function build() {
    document.body.innerHTML = `<div data-slot="message-scroller-viewport"><div data-slot="message-scroller-content">
      <div data-slot="message-scroller-item" id="m"><p id="p"><span id="a">Hello</span> <b id="b">world</b></p><p id="c">second line</p><pre id="code">x = 1</pre></div>
    </div></div>`;
    const set = (sel: string, r: DOMRect) => ((document.querySelector(sel) as HTMLElement).getBoundingClientRect = () => r);
    set('[data-slot=message-scroller-viewport]', box(0, 100, 400, 500));
    set('#m', box(16, 120, 368, 200));
    set('#code', box(16, 260, 368, 40));
    const lineOf: Record<string, DOMRect[]> = {
      Hello: [box(16, 120, 40, 20)],
      world: [box(60, 121, 44, 20)], // the same line, 4 px further on: merged with "Hello"
      'second line': [box(16, 150, 90, 20), box(16, 172, 30, 20)], // wraps onto two lines
      'x = 1': [box(20, 270, 40, 20)], // inside the code block: the block counts as a whole
      ' ': [box(56, 120, 4, 20)], // blank: ignored
    };
    // jsdom has no layout: a text node's line boxes come from the table above
    linesFor = (range) => (lineOf[range.startContainer.nodeValue ?? ''] ?? []) as unknown as DOMRectList;
  }

  it('measures each line, merges words on one line, keeps code blocks whole', async () => {
    build();
    const { textLayout } = await import('@/lib/scenes/signals');
    const layout = textLayout()!;
    expect(layout.block).toEqual({ x: 16, y: 120, w: 368, h: 200 });
    const lines = layout.lines!.map((r) => [r.x, r.y, r.w, r.h]);
    expect(lines).toContainEqual([16, 120, 88, 21]); // "Hello world", one box
    expect(lines).toContainEqual([16, 150, 90, 20]);
    expect(lines).toContainEqual([16, 172, 30, 20]);
    expect(lines).toContainEqual([16, 260, 368, 40]); // the code block, whole
    expect(lines.some(([, y]) => y === 270)).toBe(false); // nothing for the text inside it
  });

  it('only what is on screen, and the block alone when there are too many lines to follow', async () => {
    build();
    const { textLayout } = await import('@/lib/scenes/signals');
    (document.querySelector('[data-slot=message-scroller-viewport]') as HTMLElement).getBoundingClientRect = () => box(0, 155, 400, 100);
    const lines = textLayout()!.lines!;
    for (const r of lines) {
      expect(r.y).toBeGreaterThanOrEqual(155);
      expect(r.y + r.h).toBeLessThanOrEqual(255);
    }
    // thousands of separate little boxes, all on screen (scattered, so none merge)
    linesFor = () =>
      Array.from({ length: 2000 }, (_, i) => box(16 + ((i * 37) % 340), 160 + ((i * 7) % 90), 8, 6)) as unknown as DOMRectList;
    expect(textLayout()!.lines).toBeNull();
  });

  it('is measured again only after a scroll, a resize or a change to the messages', async () => {
    build();
    const { trackText } = await import('@/lib/scenes/signals');
    let n = 0;
    const t = trackText(() => {
      n++;
      return null;
    });
    expect(t.get().fresh).toBe(true);
    expect(t.get().fresh).toBe(false);
    expect(t.get().fresh).toBe(false);
    expect(n).toBe(1);
    document.querySelector('[data-slot=message-scroller-viewport]')!.dispatchEvent(new Event('scroll'));
    expect(t.get().fresh).toBe(true);
    window.dispatchEvent(new Event('resize'));
    expect(t.get().fresh).toBe(true);
    document.querySelector('#c')!.textContent = 'a new answer streaming in';
    await new Promise((r) => setTimeout(r, 0)); // mutation records are delivered as a microtask
    expect(t.get().fresh).toBe(true);
    expect(n).toBe(4);
    t.stop();
    window.dispatchEvent(new Event('resize'));
    expect(t.get().fresh).toBe(false); // stopped: no longer listening
  });

  it('the line mask is drawn once and reused while the lines stay the same', () => {
    let maskDraws = 0;
    class FakeOffscreen {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return new Proxy({} as Record<string, unknown>, {
          get: (_t, k) => {
            if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
            if (k === 'canvas') return this;
            return (...a: unknown[]) => {
              if (k === 'fillRect' && this.width === 400 && this.height === 760) maskDraws++; // the line mask only
              return a;
            };
          },
          set: () => true,
        });
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreen);
    const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [] };
    const lines = [
      { x: 16, y: 120, w: 200, h: 20 },
      { x: 16, y: 150, w: 120, h: 20 },
    ];
    const main = recorder();
    const layer = recorder();
    const w = world({ calm: 1, text: { x: 16, y: 120, w: 368, h: 60 }, lines });
    paint(main.ctx, layer.ctx, scene, w, []);
    const first = maskDraws;
    expect(first).toBeGreaterThanOrEqual(18); // two soft-edged boxes (9 fills each)
    paint(main.ctx, layer.ctx, scene, { ...w, lines: lines.map((r) => ({ ...r })) }, []); // the same lines, new objects
    expect(maskDraws).toBe(first);
    // per frame, two copies onto the layer: the frosted block, then the line mask (the recorder doesn't track
    // save/restore, so they're told apart by order)
    const blits = layer.calls.filter((c) => c.op === 'drawImage');
    expect(blits).toHaveLength(4);
    expect(blits[0]!.alpha).toBeCloseTo(READING.balanced.frost);
    // behind a line: the frosted block cut further, down to UNDER_TEXT of the scene
    expect(blits[1]!.alpha).toBeCloseTo(1 - UNDER_TEXT / CALM_ALPHA / READING.balanced.frost);
    paint(main.ctx, layer.ctx, scene, { ...w, lines: [{ x: 16, y: 200, w: 50, h: 20 }] }, []); // new text: drawn again
    expect(maskDraws).toBeGreaterThan(first);
  });

  it('the frost settles from frame to frame, but a still frame shows only itself (never the theme before it)', () => {
    const drawn: { image: unknown; alpha: number }[] = [];
    class Fake {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        const state: Record<string, unknown> = { globalAlpha: 1 };
        return new Proxy(state, {
          get: (_t, k) =>
            k === 'drawImage'
              ? (image: unknown) => drawn.push({ image, alpha: state.globalAlpha as number })
              : (state[k as string] ?? (() => {})),
          set: (_t, k, v) => ((state[k as string] = v), true),
        });
      }
    }
    vi.stubGlobal('OffscreenCanvas', Fake);
    const owner = {};
    const [a, b, c] = [new Fake(40, 60), new Fake(40, 60), new Fake(40, 60)] as unknown as OffscreenCanvas[];
    const first = settled(owner, a!, 0, 0, 40, 60, world({ t: 1 }));
    drawn.length = 0;
    const second = settled(owner, b!, 0, 0, 40, 60, world({ t: 1.05 }));
    const past = drawn.find((d) => d.image === first)!.alpha; // most of what was there, some of what is new
    expect(past).toBeGreaterThan(0.6);
    expect(drawn.at(-1)!.image).toBe(b);
    expect(drawn.at(-1)!.alpha).toBeCloseTo(1 - past);
    // two canvases by turns: nothing new is made for a third frame
    expect(second).not.toBe(first);
    expect(settled(owner, b!, 0, 0, 40, 60, world({ t: 1.1 }))).toBe(first);
    // "reduce motion": exactly this frame, and nothing of it is left for the next
    expect(settled(owner, c!, 0, 0, 40, 60, world({ t: 1.1, still: true }))).toBe(c);
    drawn.length = 0;
    settled(owner, a!, 0, 0, 40, 60, world({ t: 1.15 }));
    expect(drawn.map((d) => d.image)).toEqual([a]);
    vi.unstubAllGlobals();
  });

  it('reading levels: Subtle shows less, Vivid more: away from the text, in the frosted block, and behind a line', () => {
    class Fake {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return new Proxy({} as Record<string, unknown>, {
          get: (_t, k) =>
            k === 'canvas' ? this : k === 'createLinearGradient' || k === 'createRadialGradient' ? () => ({ addColorStop() {} }) : () => {},
          set: () => true,
        });
      }
    }
    vi.stubGlobal('OffscreenCanvas', Fake);
    const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [] };
    const actor: Actor = { update() {}, draw: (c) => c.fillRect(0, 0, 10, 10) };
    const strength = (reading: 'subtle' | 'balanced' | 'vivid') => {
      const main = recorder();
      const layer = recorder();
      const lines = [{ x: 20, y: 120, w: 200, h: 20 }];
      paint(main.ctx, layer.ctx, scene, world({ calm: 1, reading, text: { x: 16, y: 110, w: 368, h: 200 }, lines }), [actor]);
      const blit = main.calls.find((c) => c.op === 'drawImage')!.alpha;
      const [frost = NaN, cut = NaN] = layer.calls.filter((c) => c.op === 'drawImage').map((c) => c.alpha); // frost, then the line cut
      return { outside: blit, block: blit * frost, under: blit * frost * (1 - cut) };
    };
    const s = strength('subtle');
    const b = strength('balanced');
    const v = strength('vivid');
    vi.unstubAllGlobals();
    expect(b.outside).toBeCloseTo(CALM_ALPHA);
    expect(b.under).toBeCloseTo(UNDER_TEXT); // behind a line: the level the worst-case contrast was measured at
    for (const [lo, hi] of [
      [s, b],
      [b, v],
    ] as const) {
      expect(lo.outside).toBeLessThan(hi.outside);
      expect(lo.block).toBeLessThan(hi.block);
      expect(lo.under).toBeLessThan(hi.under);
    }
    expect(v.under).toBeCloseTo(2 * b.under, 1);
  });
});

describe('the reading setting', () => {
  afterEach(() => localStorage.clear());
  it('is Balanced by default, remembered otherwise, and ignores anything unknown', () => {
    expect(readingLevel()).toBe('balanced');
    setReadingLevel('vivid');
    expect(readingLevel()).toBe('vivid');
    setReadingLevel('balanced');
    expect(localStorage.getItem('askthepage-reading')).toBeNull();
    localStorage.setItem('askthepage-reading', 'loud');
    expect(readingLevel()).toBe('balanced');
  });
});
