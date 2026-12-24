// The living background: reading state, app signals, jellies, the shallows (caustics, visitors, riders, schools).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Actor, CALM_ALPHA, EVENT_LIFE, featherRect, paint, type Scene, seeded, step, UNDER_TEXT, type World } from '@/lib/scenes/engine';
import { ALARM_TIME, Jelly, type JellyKind, stroke } from '@/lib/scenes/jellies';
import { jellyfish, manta, shark, sharks, turtle } from '@/lib/scenes/mosaic';
import { bladeGlyph, caustic, rippleAt, rippleRadius, RIPPLE_LIFE, smooth } from '@/lib/scenes/sea';
import { messageArea, onSceneEvent, originOf, sceneEvent } from '@/lib/scenes/signals';
import { freeGoal } from '@/lib/scenes/tiles';
import { animationEnabled, readingLevel, setAnimationEnabled, setReadingLevel } from '@/lib/theme';

const world = (o: Partial<World> = {}): World => ({ w: 400, h: 760, t: 0, rand: seeded(3), dpr: 1, calm: 0, mood: 0, events: [], pointer: null, text: null, ...o });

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

  it('fades the scene behind the text while reading, not elsewhere', () => {
    expect(UNDER_TEXT).toBeLessThan(CALM_ALPHA);
    const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [] };
    const actor: Actor = { update() {}, draw: (c) => c.fillRect(0, 0, 10, 10) };
    const main = recorder();
    const layer = recorder();
    // reading, text on screen: the actors' layer gets a cut-out (destination-out) around the text
    paint(main.ctx, layer.ctx, scene, world({ calm: 1, text: { x: 20, y: 100, w: 300, h: 200 } }), [actor]);
    const cut = layer.calls.filter((c) => c.comp === 'destination-out' && c.op === 'fillRect');
    expect(cut.length).toBeGreaterThanOrEqual(9); // the middle, four sides, four corners
    expect(cut[0]!.style).toBe(`rgba(0,0,0,${1 - UNDER_TEXT / CALM_ALPHA})`);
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
  const rect = (left: number, top: number, w: number, h: number) => () => ({ left, top, right: left + w, bottom: top + h, width: w, height: h }) as DOMRect;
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
      if (f > 30 * 30) for (const j of jellies) (n++, j.head.y > 380 && below++);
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

describe('the sunlit shallows', () => {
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

  it('visitors come now and then, one at a time, never on a still frame, and leave', () => {
    const scene = sharks();
    const w = world({ rand: seeded(5) });
    let actors = scene.populate(w);
    const visitors = () => actors.filter((a) => (a as { visitor?: boolean }).visitor);
    let seen = 0;
    let most = 0;
    let firstAt = -1;
    for (let f = 0; f < 30 * 260; f++) {
      step(w, actors, 1 / 30, { calm: 0, mood: 0 });
      const before = visitors().length;
      actors = scene.spawn!(w, actors).filter((a) => !a.dead);
      if (visitors().length > before) {
        seen++;
        if (firstAt < 0) firstAt = w.t;
      }
      most = Math.max(most, visitors().length);
    }
    expect(firstAt).toBeGreaterThan(20);
    expect(firstAt).toBeLessThan(45);
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(most).toBe(1);
    // a still frame never brings one
    const still = world({ still: true, t: 500 });
    const a2 = scene.populate(still);
    expect(scene.spawn!(still, a2)).toBe(a2);
  }, 60_000);

  it('a visitor crosses the panel and is gone once out of sight', () => {
    for (const make of [manta, turtle]) {
      const w = world({ rand: seeded(11) });
      const v = make(w);
      let inView = false;
      let f = 0;
      for (; f < 30 * 120 && !v.dead; f++) {
        w.t += 1 / 30;
        v.update(1 / 30, w);
        if (v.spine.some((p) => p.x > 0 && p.x < w.w && p.y > 0 && p.y < w.h)) inView = true;
      }
      expect(inView).toBe(true);
      expect(v.dead).toBe(true);
      expect(f / 30).toBeLessThan(90);
    }
  }, 60_000); // a simulated minute or more

  it('remoras and pilot fish ride with the biggest shark', () => {
    const w = world({ rand: seeded(2) });
    const actors = sharks().populate(w);
    const riders = actors.filter((a) => a.constructor.name === 'Rider') as unknown as { x: number; y: number; host: { head: { x: number; y: number }; length: number } }[];
    expect(riders).toHaveLength(5);
    for (let f = 0; f < 30 * 60; f++) step(w, actors, 1 / 30, { calm: 0, mood: 0 });
    for (const r of riders) expect(Math.hypot(r.x - r.host.head.x, r.y - r.host.head.y)).toBeLessThan(r.host.length * 0.8);
  }, 60_000); // a simulated minute or more

  it('while the assistant thinks the school mills in a ball and the sharks circle it', () => {
    const spin = (mood: number) => {
      const w = world({ rand: seeded(4), mood });
      const actors = sharks().populate(w);
      const school = actors.find((a) => a.constructor.name === 'Boids') as unknown as { fish: { x: number; y: number; vx: number; vy: number }[]; centre: { x: number; y: number } };
      let turn = 0;
      let spread = 0;
      for (let f = 0; f < 30 * 30; f++) {
        step(w, actors, 1 / 30, { calm: 0, mood });
        if (f < 30 * 10) continue;
        const c = school.centre;
        for (const fi of school.fish) {
          const rx = fi.x - c.x;
          const ry = fi.y - c.y;
          const r = Math.hypot(rx, ry) || 1;
          turn += (rx * fi.vy - ry * fi.vx) / r / (Math.hypot(fi.vx, fi.vy) || 1);
          spread += r;
        }
      }
      return { turn: turn / (30 * 20 * school.fish.length), spread: spread / (30 * 20 * school.fish.length) };
    };
    const calm = spin(0);
    const busy = spin(1);
    expect(busy.turn).toBeGreaterThan(0.4); // most fish swim round the middle, the same way
    expect(Math.abs(calm.turn)).toBeLessThan(busy.turn / 2);
    expect(busy.spread).toBeLessThan(calm.spread); // a tighter ball
  }, 60_000);

  it('the far shark below is faint dashes, with no shadow, wake or bubbles', () => {
    const w = world();
    const r = recorder();
    const ghost = shark(w, 0.34, { x: 300, y: 300, angle: 0 }, 'reef', 0, { ghost: 0.42 });
    ghost.draw(r.ctx, w);
    const texts = r.calls.filter((c) => c.op === 'fillText');
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((c) => c.args[0] === '-')).toBe(true);
    expect(r.calls.filter((c) => c.op === 'fillRect')).toHaveLength(0);
  });

  it('a shark in the shallows leaves a V-shaped wake when it swims fast', () => {
    const w = world({ w: 2000, h: 2000, rand: seeded(6) });
    const s = shark(w, 0.6, undefined, 'reef', 0, { world: true }) as unknown as {
      place: (w: World, p: unknown) => void;
      update: (d: number, w: World) => void;
      kelvinMarks: { x: number; y: number; vx: number; vy: number }[];
      target: { x: number; y: number };
      retarget: number;
    };
    s.place(w, { x: 1000, y: 1000, angle: 0 });
    for (let f = 0; f < 60; f++) {
      s.target = { x: 9000, y: 1000 };
      s.retarget = 99;
      w.t += 1 / 30;
      s.update(1 / 30, w);
    }
    expect(s.kelvinMarks.length).toBeGreaterThan(40);
    expect(s.kelvinMarks.length).toBeLessThanOrEqual(162);
    // each arm spreads sideways at the Kelvin rate: tan(19.5°) of the swimming speed
    for (const m of s.kelvinMarks) {
      expect(Math.abs(m.vx)).toBeLessThan(1); // swimming along x: the marks spread across it, in y
      const speed = Math.hypot(m.vx, m.vy);
      expect(speed).toBeGreaterThan(30 * 0.33);
    }
  }, 60_000); // a simulated minute or more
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
    linesFor = () => Array.from({ length: 2000 }, (_, i) => box(16 + ((i * 37) % 340), 160 + ((i * 7) % 90), 8, 6)) as unknown as DOMRectList;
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
              if (k === 'fillRect') maskDraws++;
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
    const cut = layer.calls.filter((c) => c.comp === 'destination-out' && c.op === 'drawImage');
    expect(cut).toHaveLength(2); // one copy of the mask per frame
    expect(cut[0]!.alpha).toBeCloseTo(1 - UNDER_TEXT / CALM_ALPHA);
    paint(main.ctx, layer.ctx, scene, { ...w, lines: [{ x: 16, y: 200, w: 50, h: 20 }] }, []); // new text: drawn again
    expect(maskDraws).toBeGreaterThan(first);
  });

  it('reading levels: Subtle shows less, Vivid more, away from the text and behind it', () => {
    const scene: Scene = { alpha: 1, backdrop() {}, populate: () => [] };
    const actor: Actor = { update() {}, draw: (c) => c.fillRect(0, 0, 10, 10) };
    const strength = (reading: 'subtle' | 'balanced' | 'vivid') => {
      const main = recorder();
      const layer = recorder();
      paint(main.ctx, layer.ctx, scene, world({ calm: 1, reading, text: { x: 0, y: 0, w: 10, h: 10 } }), [actor]);
      const blit = main.calls.find((c) => c.op === 'drawImage')!;
      const cut = layer.calls.find((c) => c.comp === 'destination-out' && c.op === 'fillRect')!;
      const veil = Number(/rgba\(0,0,0,([\d.]+)\)/.exec(cut.style)![1]);
      return { outside: blit.alpha, under: blit.alpha * (1 - veil) };
    };
    const s = strength('subtle');
    const b = strength('balanced');
    const v = strength('vivid');
    expect(b.outside).toBeCloseTo(CALM_ALPHA);
    expect(b.under).toBeCloseTo(UNDER_TEXT);
    expect(s.outside).toBeLessThan(b.outside);
    expect(s.under).toBeLessThan(b.under);
    expect(v.outside).toBeGreaterThan(b.outside);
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
