// The world around the animals: ripples from app events, light from above, marine snow at three depths,
// caustics and a seabed for the sunlit shallows. Everything sits on the same tile grid as the animals (snapped to
// whole tiles, one character per tile), except light itself (rays, glows), which is soft by nature.
import { type Actor, between, MONO, pick, type SceneEvent, type World } from './engine';
import { type AnyCanvas, makeCanvas } from './canvas';
import { CELL, CellGrid, devCell, drawCells, hash2, type Look, type RGB, rgba } from './tiles';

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

// ================================================================ caustics (sunlit shallows, seen from above)
/** 0 below a, 1 above b, smooth in between. */
export const smooth = (a: number, b: number, v: number) => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The bright, shifting web that sunlight focuses onto a shallow seabed. Three waves crossing at about 120° sum to
 *  zero along connected curves that close into cells, like the cells of real caustics; a slow swell bends them, and
 *  the light is a narrow ridge along those curves (about 10 px wide). 0 (dark) .. 1 (on a line). */
export function caustic(x: number, y: number, t: number): number {
  const k = (Math.PI * 2) / 135; // the cells are about 135 px across
  const wx = x + 20 * Math.sin(y * k * 0.53 + t * 0.7);
  const wy = y + 20 * Math.sin(x * k * 0.47 - t * 0.6);
  const n =
    Math.sin(wx * k + t) +
    Math.sin((wx * 0.5 + wy * 0.866) * k * 0.97 - t * 0.8) +
    Math.sin((-wx * 0.5 + wy * 0.866) * k * 1.05 + t * 0.9);
  // the light along the lines comes and goes (where the surface focuses it better): irregular, like the real thing
  const focus = 0.7 + 0.3 * Math.sin(x * k * 0.31 + y * k * 0.23 + t * 0.5) * Math.sin(y * k * 0.19 - x * k * 0.11 - t * 0.4);
  return Math.exp(-(n * n) / 0.1) * focus;
}

const CAUSTIC_STEP = 8; // CSS px per sample of the light field (smoothly scaled up: light is soft)

/** Caustic light over the seabed: a soft, bright web drifting over the sand, which is a shade darker between the
 *  lines (so the web reads on a light floor), with a few pale characters on the brightest lines to tie it to the
 *  tiles. Computed at low resolution (a sample every 6 px) and scaled up smoothly; slow: a lazy swell. */
export class Caustics implements Actor {
  private field: Float32Array | null = null;
  private img: { canvas: AnyCanvas; ctx: CanvasRenderingContext2D; data: ImageData } | null = null;
  private cols = 0;
  private rows = 0;
  private frame = 0;
  constructor(
    private light: RGB,
    private trough: RGB,
    private ink: RGB,
    private speed = 0.14,
  ) {}
  update() {}
  private ensure(w: World): boolean {
    const cols = Math.ceil(w.w / CAUSTIC_STEP) + 1;
    const rows = Math.ceil(w.h / CAUSTIC_STEP) + 1;
    if (this.img && cols === this.cols && rows === this.rows) return true;
    const made = makeCanvas(cols, rows);
    if (!made) return false; // no canvas (tests)
    this.cols = cols;
    this.rows = rows;
    this.field = new Float32Array(cols * rows);
    this.img = { canvas: made.canvas, ctx: made.ctx, data: made.ctx.createImageData(cols, rows) };
    this.frame = 0;
    return true;
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    if (!this.ensure(w) || !this.img || !this.field) return;
    const { cols, rows, field } = this;
    const px = this.img.data.data;
    // the light changes slowly: work it out every third frame (and always on the first, and on a still frame)
    if (this.frame++ % 3 === 0 || w.still) {
      const t = w.t * this.speed;
      const [lr, lg, lb] = this.light;
      const [tr, tg, tb] = this.trough;
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const v = smooth(0.2, 0.85, caustic(i * CAUSTIC_STEP, j * CAUSTIC_STEP, t));
          const k = j * cols + i;
          field[k] = v;
          // between the lines a faint darker sand; on them, bright light
          px[k * 4] = tr + (lr - tr) * v;
          px[k * 4 + 1] = tg + (lg - tg) * v;
          px[k * 4 + 2] = tb + (lb - tb) * v;
          px[k * 4 + 3] = 255 * (0.09 + 0.7 * v);
        }
      }
      this.img.ctx.putImageData(this.img.data, 0, 0);
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    // sample i sits at i × STEP px: the field's first cols-1 steps span (cols-1) × STEP px of the panel
    ctx.drawImage(this.img.canvas, 0, 0, cols - 1, rows - 1, 0, 0, (cols - 1) * CAUSTIC_STEP, (rows - 1) * CAUSTIC_STEP);
    // pale characters along the brightest lines, one per tile
    const dc = glyphMode(ctx, w);
    const tile = dc / w.dpr;
    const gcols = Math.ceil(w.w / tile);
    const grows = Math.ceil(w.h / tile);
    for (let gx = 0; gx < gcols; gx++) {
      for (let gy = 0; gy < grows; gy++) {
        const i = Math.min(cols - 1, Math.round(((gx + 0.5) * tile) / CAUSTIC_STEP));
        const j = Math.min(rows - 1, Math.round(((gy + 0.5) * tile) / CAUSTIC_STEP));
        const v = field[j * cols + i]!;
        if (v < 0.8 || hash2(gx, gy) > 0.5) continue;
        ctx.fillStyle = rgba(this.ink, 0.3 * v);
        ctx.fillText('~', gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
      }
    }
    ctx.restore();
  }
}

// ================================================================ the seabed: sand ripples, rocks, seagrass
const ROCK_LOOK: Look = {
  ramps: [
    [
      [206, 198, 184],
      [176, 166, 150],
      [146, 136, 120],
      [114, 106, 94],
      [84, 78, 70],
    ],
  ],
  ink: { dark: [60, 54, 46], light: [240, 236, 228] },
  edge: [150, 140, 122],
  edgeGlyphs: ['.', ':', "'", ','],
  dither: 0.55,
  fill: 4.8,
};
const GRASS: RGB[] = [
  [96, 150, 104],
  [74, 128, 88],
  [120, 166, 112],
  [62, 110, 80],
];

/** A still seabed at the edges of the panel (out of the reading column's way): faint ripples in the sand, a few
 *  rocks, and two patches of seagrass streaming in the current and swaying. Laid out once per panel size. */
export class Seabed implements Actor {
  private rocks: { x: number; y: number; r: number; seed: number }[];
  private grass: { x: number; y: number; len: number; phase: number; lean: number; c: RGB }[] = [];
  private sand: { x: number; y: number; ch: string }[] = [];
  private rockGrid: CellGrid | null = null;
  private rockDpr = 0;
  private still: { key: string; canvas: AnyCanvas } | null = null; // the sand and rocks, drawn once
  constructor(w: World) {
    const corner = (fx: number, fy: number, r: number) => ({ x: w.w * fx, y: w.h * fy, r, seed: Math.floor(w.rand() * 1e6) });
    this.rocks = [corner(0.02, 0.32, 30), corner(0.97, 0.78, 36), corner(0.9, 0.06, 22), corner(0.08, 0.97, 26)];
    // seagrass: a patch low on the left, one on the right
    for (const [fx, fy, n] of [
      [0.06, 0.86, 9],
      [0.95, 0.42, 7],
    ] as const) {
      for (let i = 0; i < n; i++) {
        this.grass.push({
          x: w.w * fx + between(w.rand, -26, 26),
          y: w.h * fy + between(w.rand, -30, 30),
          len: between(w.rand, 4, 8),
          phase: w.rand() * 6.28,
          lean: between(w.rand, -0.3, 0.3),
          c: pick(w.rand, GRASS),
        });
      }
    }
    // sand ripples: long, gently wavy crests across the floor (characters on every other crest tile)
    for (let y = 0; y < w.h; y += CELL) {
      for (let x = 0; x < w.w; x += CELL) {
        const crest = Math.sin((y + 16 * Math.sin(x / 70) + 6 * Math.sin(x / 23)) / 10);
        if (crest > 0.94 && hash2(Math.floor(x / CELL), Math.floor(y / CELL)) < 0.55) this.sand.push({ x, y, ch: crest > 0.985 ? '~' : '-' });
      }
    }
  }
  update() {}
  private rocksAt(w: World): CellGrid {
    if (this.rockGrid && this.rockDpr === w.dpr) return this.rockGrid;
    const grid = new CellGrid(w, 1);
    for (const r of this.rocks) {
      for (let x = -r.r * 1.3; x <= r.r * 1.3; x += CELL / 2.2) {
        for (let y = -r.r; y <= r.r; y += CELL / 2.2) {
          // a lumpy outline: the radius wanders with the angle
          const a = Math.atan2(y, x);
          const edge = r.r * (0.78 + 0.22 * Math.sin(a * 3 + r.seed) + 0.1 * Math.sin(a * 7 + r.seed * 0.3));
          const d = Math.hypot(x / 1.25, y);
          if (d > edge) continue;
          const px = r.x + x;
          const py = r.y + y;
          // lit from the top left: the far side is darker
          grid.add(px, py, 0.25 + 0.55 * Math.max(0, (x + y) / (2 * r.r) + 0.5), 0, hash2(Math.floor(px / CELL), Math.floor(py / CELL)));
        }
      }
    }
    this.rockGrid = grid;
    this.rockDpr = w.dpr;
    return grid;
  }
  /** The parts that never move: ripples in the sand and the rocks. */
  private drawStill(ctx: CanvasRenderingContext2D, w: World) {
    ctx.save();
    const dc = glyphMode(ctx, w, 400);
    ctx.fillStyle = 'rgba(150,126,90,0.22)';
    for (const s of this.sand) glyphAt(ctx, w, dc, s.x, s.y, s.ch);
    ctx.restore();
    drawCells(ctx, w, this.rocksAt(w), ROCK_LOOK);
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    // the sand and rocks: drawn once per panel size, then copied (one image instead of hundreds of characters)
    const key = `${w.w}x${w.h}@${w.dpr}`;
    if (this.still?.key !== key) {
      const made = makeCanvas(w.w * w.dpr, w.h * w.dpr);
      if (made) {
        made.ctx.setTransform(w.dpr, 0, 0, w.dpr, 0, 0);
        this.drawStill(made.ctx, w);
        this.still = { key, canvas: made.canvas };
      }
    }
    if (this.still?.key === key) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(this.still.canvas, 0, 0);
      ctx.restore();
    } else this.drawStill(ctx, w); // no canvas to draw into (tests)
    let dc: number;
    // seagrass: each blade a chain of characters from its root, leaning with the current and swaying
    ctx.save();
    dc = glyphMode(ctx, w, 600);
    const seen = new Set<number>();
    const slow = 1 - 0.5 * w.calm;
    for (const g of this.grass) {
      let x = g.x;
      let y = g.y;
      for (let k = 0; k < g.len; k++) {
        // seen from above a blade lies along the current (toward the lower right), swaying more toward its tip
        const angle = 0.5 + g.lean + Math.sin(w.t * 0.9 * slow + g.phase + k * 0.45) * 0.07 * (k + 1);
        x += Math.cos(angle) * CELL * 0.9;
        y += Math.sin(angle) * CELL * 0.9;
        const gx = Math.floor((x * w.dpr) / dc);
        const gy = Math.floor((y * w.dpr) / dc);
        const key = (gy + 64) * 4096 + (gx + 64);
        if (seen.has(key)) continue;
        seen.add(key);
        ctx.fillStyle = rgba(g.c, 0.85 - 0.04 * k);
        ctx.fillText(bladeGlyph(angle), gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
      }
    }
    ctx.restore();
  }
}

/** The character for a line running at `angle` (radians, y down): - \\ | / */
export function bladeGlyph(angle: number): string {
  const a = ((angle % Math.PI) + Math.PI) % Math.PI;
  return a < Math.PI / 8 || a > (7 * Math.PI) / 8 ? '-' : a < (3 * Math.PI) / 8 ? '\\' : a < (5 * Math.PI) / 8 ? '|' : '/';
}

/** A faint warm darkening toward the corners (sunlight pools in the middle). */
export function vignette(ctx: CanvasRenderingContext2D, w: World, c: RGB, a: number): void {
  const r = Math.hypot(w.w, w.h) / 2;
  const g = ctx.createRadialGradient(w.w / 2, w.h / 2, r * 0.45, w.w / 2, w.h / 2, r);
  g.addColorStop(0, rgba(c, 0));
  g.addColorStop(1, rgba(c, a));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w.w, w.h);
}
