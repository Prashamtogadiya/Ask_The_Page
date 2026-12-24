// The world around the animals: ripples from app events, light from above, marine snow at three depths. Ripples
// sit on the tile grid; snow glides a device pixel at a time; light itself (rays, glows) is soft by nature.
import { type Actor, between, MONO, pick, type SceneEvent, type World } from './engine';
import { CELL, devCell, hash2, type RGB, rgba } from './tiles';

/** Set up ctx for drawing characters centred in device-pixel tiles; returns the tile size (device px). */
export function glyphMode(ctx: CanvasRenderingContext2D, w: World, weight = 500): number {
  const dc = devCell(w);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.font = `${weight} ${Math.max(6, Math.round(dc * 0.74))}px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  return dc;
}

/** A character in the tile under (x, y) CSS px. */
export function glyphAt(ctx: CanvasRenderingContext2D, w: World, dc: number, x: number, y: number, ch: string): void {
  const gx = Math.floor((x * w.dpr) / dc);
  const gy = Math.floor((y * w.dpr) / dc);
  ctx.fillText(ch, gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
}

/** A soft round glow (light in water): brightest in the middle, gone at r. */
export function glow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, c: RGB, a: number): void {
  if (a <= 0.003 || r <= 0) return;
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, rgba(c, Math.min(1, a)));
  g.addColorStop(0.45, rgba(c, Math.min(1, a) * 0.42));
  g.addColorStop(1, rgba(c, 0));
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

// ================================================================ ripples (a question sent, an answer done)
export const RIPPLE_LIFE = 2.6; // seconds
export const RIPPLE_SPEED = 170; // px/s
/** How far a ripple has spread `age` seconds after its event (the jellies and fish use the same front). */
export const rippleRadius = (age: number) => 24 + RIPPLE_SPEED * age;

/** Rings of characters spreading from where the event happened: one ring for a question sent (from the message
 *  box) or a click anywhere, two when an answer is done. `glow`: on a dark scene the front also glows, a soft band of
 *  light travelling with it. Never on a still frame. */
export class Ripples implements Actor {
  constructor(
    private color: RGB,
    private glowColor?: RGB,
  ) {}
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    if (w.still || !w.events?.length) return;
    ctx.save();
    const dc = glyphMode(ctx, w);
    const seen = new Set<number>();
    for (const e of w.events) {
      const rings = e.kind === 'done' ? [0, 0.35] : [0];
      for (const delay of rings) {
        const age = w.t - e.t - delay;
        if (age < 0 || age > RIPPLE_LIFE) continue;
        const r = rippleRadius(age);
        const fade = (1 - age / RIPPLE_LIFE) ** 1.5 * (delay ? 0.6 : 1);
        if (this.glowColor) glowRing(ctx, w, e.x, e.y, r, this.glowColor, 0.2 * fade);
        const steps = Math.max(12, Math.ceil((2 * Math.PI * r) / (CELL * 0.7)));
        for (let i = 0; i < steps; i++) {
          const a = (i / steps) * Math.PI * 2;
          const x = e.x + Math.cos(a) * r;
          const y = e.y + Math.sin(a) * r;
          if (x < -CELL || y < -CELL || x > w.w + CELL || y > w.h + CELL) continue;
          const gx = Math.floor((x * w.dpr) / dc);
          const gy = Math.floor((y * w.dpr) / dc);
          const key = (gy + 64) * 4096 + (gx + 64);
          if (seen.has(key)) continue;
          seen.add(key);
          const h = hash2(gx, gy);
          ctx.fillStyle = rgba(this.color, 0.75 * fade * (0.6 + 0.4 * h));
          ctx.fillText(h < 0.5 ? 'o' : h < 0.8 ? '°' : '.', gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
        }
      }
    }
    ctx.restore();
  }
}

/** A soft ring of light: brightest on radius r, gone 22 px either side. */
function glowRing(ctx: CanvasRenderingContext2D, w: World, x: number, y: number, r: number, c: RGB, a: number) {
  if (a <= 0.004) return;
  const band = 22;
  const inner = Math.max(0, r - band);
  const g = ctx.createRadialGradient(x, y, inner, x, y, r + band);
  const mid = (r - inner) / (r + band - inner);
  g.addColorStop(0, rgba(c, 0));
  g.addColorStop(mid, rgba(c, a));
  g.addColorStop(1, rgba(c, 0));
  ctx.save();
  ctx.setTransform(w.dpr, 0, 0, w.dpr, 0, 0);
  ctx.fillStyle = g;
  // only the ring's square (clipped to the panel): no fill over the whole canvas for a small ripple
  const x0 = Math.max(0, x - r - band);
  const y0 = Math.max(0, y - r - band);
  ctx.fillRect(x0, y0, Math.min(w.w, x + r + band) - x0, Math.min(w.h, y + r + band) - y0);
  ctx.restore();
}

/** Whether the front of a recent ripple is passing (x, y) now (within `band` px). Returns the event, or null. */
export function rippleAt(w: World, x: number, y: number, band = CELL * 1.6): SceneEvent | null {
  if (w.still) return null;
  for (const e of w.events ?? []) {
    const age = w.t - e.t;
    if (age < 0 || age > RIPPLE_LIFE) continue;
    if (Math.abs(Math.hypot(x - e.x, y - e.y) - rippleRadius(age)) < band) return e;
  }
  return null;
}

// ================================================================ light from above
/** Soft shafts of light from the surface, slanting the same way (sunlight is parallel), slowly swaying and
 *  breathing, fading out by the middle of the panel. */
export class LightRays implements Actor {
  private rays: { x: number; width: number; a: number; phase: number; speed: number }[] = [];
  private readonly tilt: number;
  constructor(
    w: World,
    private color: RGB,
    strength = 1,
  ) {
    this.tilt = between(w.rand, 0.12, 0.26) * (w.rand() < 0.5 ? -1 : 1);
    const n = Math.max(2, Math.round(w.w / 140));
    for (let i = 0; i < n; i++) {
      this.rays.push({
        x: ((i + 0.2 + 0.6 * w.rand()) / n) * w.w,
        width: between(w.rand, 26, 70),
        a: between(w.rand, 0.035, 0.07) * strength,
        phase: w.rand() * 6.28,
        speed: between(w.rand, 0.05, 0.11),
      });
    }
  }
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const reach = w.h * 0.62;
    ctx.save();
    for (const r of this.rays) {
      const sway = Math.sin(w.t * r.speed + r.phase) * 18;
      const breathe = 0.72 + 0.28 * Math.sin(w.t * r.speed * 2.3 + r.phase * 1.7);
      const x0 = r.x + sway;
      const dx = Math.tan(this.tilt) * reach;
      const g = ctx.createLinearGradient(0, 0, 0, reach);
      g.addColorStop(0, rgba(this.color, r.a * breathe));
      g.addColorStop(0.55, rgba(this.color, r.a * breathe * 0.4));
      g.addColorStop(1, rgba(this.color, 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(x0 - r.width / 2, 0);
      ctx.lineTo(x0 + r.width / 2, 0);
      ctx.lineTo(x0 + dx + r.width * 0.9, reach);
      ctx.lineTo(x0 + dx - r.width * 0.9, reach);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}

// ================================================================ marine snow at three depths
export type Depth = 0 | 1 | 2; // far, middle, near
const SNOW = [
  { speed: 0.4, glyphs: ['·', '.'], alpha: 0.5, weight: 400 },
  { speed: 1, glyphs: ['.', '-', '.', "'"], alpha: 0.8, weight: 500 },
  { speed: 1.8, glyphs: ['-', '~', '*'], alpha: 1, weight: 600 },
] as const;

/** Specks of marine snow sinking (or plankton rising): far ones small, faint and slow, near ones bigger, brighter
 *  and faster, so the dark has depth. */
export class Snow implements Actor {
  private x = 0;
  private y = 0;
  private vx = 0;
  private vy = 0;
  private ch = '.';
  private wobble = 0;
  constructor(
    w: World,
    private color: RGB,
    readonly depth: Depth,
    private down = true,
  ) {
    this.reset(w, true);
  }
  private reset(w: World, anywhere: boolean) {
    const d = SNOW[this.depth];
    this.x = between(w.rand, 0, w.w);
    this.y = anywhere ? between(w.rand, 0, w.h) : this.down ? -6 : w.h + 6;
    this.vx = between(w.rand, -2.5, 2.5) * d.speed;
    this.vy = (this.down ? 1 : -1) * between(w.rand, 5, 11) * d.speed;
    this.ch = pick(w.rand, d.glyphs);
    this.wobble = w.rand() * 6.28;
  }
  update(dt: number, w: World) {
    const slow = 1 - 0.6 * w.calm;
    this.x += (this.vx + Math.sin(w.t * 0.6 + this.wobble) * 2 * SNOW[this.depth].speed) * dt * slow;
    this.y += this.vy * dt * slow;
    if (this.y < -8 || this.y > w.h + 8 || this.x < -20 || this.x > w.w + 20) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const d = SNOW[this.depth];
    ctx.save();
    glyphMode(ctx, w, d.weight);
    ctx.fillStyle = rgba(this.color, d.alpha);
    ctx.fillText(this.ch, Math.round(this.x * w.dpr), Math.round(this.y * w.dpr)); // glides, a device pixel at a time
    ctx.restore();
  }
}

/** Marine snow for a panel: most of it far away, a little of it near. */
export function snowfall(w: World, color: RGB, perPx: number, down = true): Snow[] {
  const n = Math.round((w.w * w.h) / perPx);
  const out: Snow[] = [];
  for (let i = 0; i < n; i++) out.push(new Snow(w, color, (i % 10 < 5 ? 0 : i % 10 < 9 ? 1 : 2) as Depth, down));
  return out;
}
