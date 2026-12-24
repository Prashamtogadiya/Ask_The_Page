// The rest of the sharks' sea, written for AskThePage and drawn the ascii-sharks way: on its cells (the renderer's
// grid), in its colours (its tone ramp on paper), with characters that belong to a place on a body so they ride
// with it. Sunlight on the seabed, the seabed at the edges, drifting specks, a shark far below, a manta or a sea
// turtle passing beneath now and then, V-wakes, remoras and pilot fish with the biggest shark, bubbles.
import { type AnyCanvas, makeCanvas } from '../canvas';
import { type Actor, between, MONO, pick, type World as SceneWorld } from '../engine';
import type { RGB } from '../tiles';
import { clamp, hash3, useRandom } from './math';
import { AsciiRenderer, cellSize, sharkHalfWidth, type Theme, themeInk } from './renderer';
import { type Shark, SHARK_NODES, type SharkKind, World } from './world';

// ================================================================ the cell grid (the renderer's)
interface Grid {
  cw: number;
  ch: number;
  cols: number;
  rows: number;
}

export function gridOf(w: SceneWorld): Grid {
  const [cw, ch] = cellSize(w.w);
  return { cw, ch, cols: Math.ceil(w.w / cw), rows: Math.ceil(w.h / ch) };
}

/** Set ctx up for characters centred in cells (CSS px), in the renderer's font. */
function cellText(ctx: CanvasRenderingContext2D, w: SceneWorld, g: Grid, weight = 600) {
  ctx.setTransform(w.dpr, 0, 0, w.dpr, 0, 0);
  ctx.font = `${weight} ${Math.round(g.ch * 0.74)}px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
}

const glyph = (ctx: CanvasRenderingContext2D, g: Grid, c: number, r: number, ch: string) =>
  ctx.fillText(ch, c * g.cw + g.cw / 2, r * g.ch + g.ch / 2 + 1);

const rgba = ([r, g, b]: RGB, a: number) => `rgba(${r},${g},${b},${a.toFixed(3)})`;

/** The character for a line running at `angle` (radians, y down): - \ | / */
export function bladeGlyph(angle: number): string {
  const a = ((angle % Math.PI) + Math.PI) % Math.PI;
  return a < Math.PI / 8 || a > (7 * Math.PI) / 8 ? '-' : a < (3 * Math.PI) / 8 ? '\\' : a < (5 * Math.PI) / 8 ? '|' : '/';
}

/** Colours of the extras, per theme (the panel uses paper; the black stage is kept working). */
const COLORS: Record<
  Theme,
  {
    light: RGB;
    trough: RGB;
    sparkle: RGB;
    sand: RGB;
    grass: RGB[];
    speck: RGB;
    rider: RGB;
    pilot: RGB;
    bubble: RGB;
    vwake: RGB;
    shadow: string;
  }
> = {
  light: {
    light: [150, 196, 208], // on paper, light reads as a pale, cool line (white on near-white wouldn't show)
    trough: [150, 196, 208],
    sparkle: [72, 116, 124],
    sand: [128, 116, 98],
    grass: [
      [88, 132, 98],
      [70, 116, 86],
      [108, 146, 104],
      [62, 104, 82],
    ],
    speck: [96, 88, 74],
    rider: [70, 68, 64],
    pilot: [44, 56, 76],
    bubble: [70, 110, 128],
    vwake: [52, 60, 66],
    shadow: 'rgba(52,58,64,0.075)',
  },
  dark: {
    light: [110, 230, 255],
    trough: [0, 0, 0],
    sparkle: [110, 230, 255],
    sand: [120, 130, 150],
    grass: [
      [60, 150, 110],
      [50, 130, 96],
    ],
    speck: [150, 170, 200],
    rider: [200, 208, 220],
    pilot: [150, 190, 255],
    bubble: [150, 220, 255],
    vwake: [110, 230, 255],
    shadow: 'rgba(0,0,0,0.5)',
  },
};

// ================================================================ sunlight on the seabed (caustics)
export const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** The bright, shifting web that sunlight focuses onto a shallow seabed: three waves crossing at about 120° sum to
 *  zero along connected curves that close into cells, like real caustics; a slow swell bends them. 0 .. 1 (on a
 *  line). */
export function caustic(x: number, y: number, t: number): number {
  const k = (Math.PI * 2) / 135; // cells about 135 px across
  const wx = x + 20 * Math.sin(y * k * 0.53 + t * 0.7);
  const wy = y + 20 * Math.sin(x * k * 0.47 - t * 0.6);
  const n =
    Math.sin(wx * k + t) +
    Math.sin((wx * 0.5 + wy * 0.866) * k * 0.97 - t * 0.8) +
    Math.sin((-wx * 0.5 + wy * 0.866) * k * 1.05 + t * 0.9);
  const focus = 0.7 + 0.3 * Math.sin(x * k * 0.31 + y * k * 0.23 + t * 0.5) * Math.sin(y * k * 0.19 - x * k * 0.11 - t * 0.4);
  return Math.exp(-(n * n) / 0.1) * focus;
}

const LIGHT_STEP = 8; // CSS px per sample of the light field (scaled up smoothly: light is soft)

/** Caustic light: a soft web drifting over the floor (worked out at low resolution, every third frame, scaled up
 *  smoothly), the floor a shade deeper between its lines, and a `~` in the cells on its brightest lines. */
export class Sunlight implements Actor {
  private field: Float32Array | null = null;
  private img: { canvas: AnyCanvas; ctx: CanvasRenderingContext2D; data: ImageData } | null = null;
  private cols = 0;
  private rows = 0;
  private frame = 0;
  private t = 0;
  private sparkles: { c: number; r: number; v: number }[] = []; // the cells on the brightest lines, with the light
  constructor(private theme: Theme) {}
  /** How much a sample of the field shows: on paper the lines alone; on the black stage a dim floor and bright lines. */
  private alpha(v: number) {
    return this.theme === 'light' ? 0.26 * v : 0.04 + 0.3 * v;
  }
  update(dt: number, w: SceneWorld) {
    this.t += dt * 0.14 * (1 - 0.65 * w.calm); // a lazy swell; slower while you read
  }
  private ensure(w: SceneWorld): boolean {
    const cols = Math.ceil(w.w / LIGHT_STEP) + 1;
    const rows = Math.ceil(w.h / LIGHT_STEP) + 1;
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
  /** The light at a point (0 .. 1), as last worked out. */
  at(x: number, y: number): number {
    if (!this.field) return 0;
    const i = clamp(Math.round(x / LIGHT_STEP), 0, this.cols - 1);
    const j = clamp(Math.round(y / LIGHT_STEP), 0, this.rows - 1);
    return this.field[j * this.cols + i]!;
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    if (!this.ensure(w) || !this.img || !this.field) return;
    const { cols, rows, field } = this;
    const c = COLORS[this.theme];
    const px = this.img.data.data;
    if (this.frame++ % 3 === 0 || w.still) {
      const [lr, lg, lb] = c.light;
      const [tr, tg, tb] = c.trough;
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const v = smooth(0.2, 0.85, caustic(i * LIGHT_STEP, j * LIGHT_STEP, this.t));
          const k = j * cols + i;
          field[k] = v;
          px[k * 4] = tr + (lr - tr) * v;
          px[k * 4 + 1] = tg + (lg - tg) * v;
          px[k * 4 + 2] = tb + (lb - tb) * v;
          px[k * 4 + 3] = 255 * this.alpha(v);
        }
      }
      this.img.ctx.putImageData(this.img.data, 0, 0);
      const g = gridOf(w);
      this.sparkles = [];
      for (let r = 0; r < g.rows; r++) {
        for (let col = 0; col < g.cols; col++) {
          const v = this.at((col + 0.5) * g.cw, (r + 0.5) * g.ch);
          if (v >= 0.8 && hash3(col, r, 11) <= 0.45) this.sparkles.push({ c: col, r, v });
        }
      }
    }
    ctx.save();
    ctx.setTransform(w.dpr, 0, 0, w.dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.img.canvas, 0, 0, cols - 1, rows - 1, 0, 0, (cols - 1) * LIGHT_STEP, (rows - 1) * LIGHT_STEP);
    const g = gridOf(w);
    cellText(ctx, w, g, 500);
    for (const sp of this.sparkles) {
      ctx.fillStyle = rgba(c.sparkle, 0.32 * sp.v);
      glyph(ctx, g, sp.c, sp.r, '~');
    }
    ctx.restore();
  }
}

// ================================================================ the seabed at the edges
const ROCK_RAMP = '.:;oO0@'; // rounded characters, sparse where lit, dense in shadow

/** The seabed at the edges of the panel (out of the reading column's way): ripples in the sand, a few rocks built of
 *  cells like the sharks (lit from the upper left), and two patches of seagrass streaming in the current and
 *  swaying. The sand and rocks are drawn once per panel size. */
export class Seabed implements Actor {
  private rocks: { x: number; y: number; r: number; seed: number }[];
  private grass: { x: number; y: number; len: number; phase: number; lean: number; c: RGB }[] = [];
  private still: { key: string; canvas: AnyCanvas } | null = null;
  private t = 0;
  constructor(
    private theme: Theme,
    w: SceneWorld,
  ) {
    // a rock and a pebble or two beside it, at the edges
    this.rocks = [];
    for (const [fx, fy, r] of [
      [0.03, 0.3, 32],
      [0.97, 0.77, 38],
      [0.93, 0.06, 26],
      [0.08, 0.97, 30],
    ] as const) {
      const x = w.w * fx;
      const y = w.h * fy;
      this.rocks.push({ x, y, r, seed: Math.floor(w.rand() * 1e6) });
      for (let i = 0; i < 2; i++) {
        const a = w.rand() * Math.PI * 2;
        const d = r * between(w.rand, 1.25, 1.7);
        this.rocks.push({ x: x + Math.cos(a) * d, y: y + Math.sin(a) * d, r: r * between(w.rand, 0.22, 0.36), seed: Math.floor(w.rand() * 1e6) });
      }
    }
    const greens = COLORS[theme].grass;
    for (const [fx, fy, n] of [
      [0.06, 0.85, 9],
      [0.95, 0.42, 7],
    ] as const) {
      for (let i = 0; i < n; i++) {
        this.grass.push({
          x: w.w * fx + between(w.rand, -26, 26),
          y: w.h * fy + between(w.rand, -30, 30),
          len: Math.round(between(w.rand, 4, 8)),
          phase: w.rand() * 6.28,
          lean: between(w.rand, -0.3, 0.3),
          c: pick(w.rand, greens),
        });
      }
    }
  }
  update(dt: number, w: SceneWorld) {
    this.t += dt * (1 - 0.5 * w.calm);
  }
  /** How much of a rock covers a point: 0 (none) .. 1, and how lit it is there. */
  private rockAt(x: number, y: number): { lit: number } | null {
    for (const r of this.rocks) {
      const dx = x - r.x;
      const dy = y - r.y;
      const a = Math.atan2(dy, dx);
      const edge = r.r * (0.78 + 0.22 * Math.sin(a * 3 + r.seed) + 0.1 * Math.sin(a * 7 + r.seed * 0.3));
      const d = Math.hypot(dx / 1.25, dy);
      if (d > edge) continue;
      // a dome lit from the upper left: brightest just up-left of the middle, darker toward the lower right edge
      const nx = dx / (edge * 1.25);
      const ny = dy / edge;
      return { lit: clamp(0.62 - 0.55 * (nx + ny) - 0.25 * (d / edge) ** 2, 0, 1) };
    }
    return null;
  }
  private drawStill(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    const g = gridOf(w);
    const c = COLORS[this.theme];
    const ink = themeInk(this.theme);
    ctx.save();
    cellText(ctx, w, g, 400);
    // ripples in the sand: long, gently wavy crests
    ctx.fillStyle = rgba(c.sand, 0.2);
    for (let r = 0; r < g.rows; r++) {
      for (let col = 0; col < g.cols; col++) {
        const x = (col + 0.5) * g.cw;
        const y = (r + 0.5) * g.ch;
        const crest = Math.sin((y + 16 * Math.sin(x / 70) + 6 * Math.sin(x / 23)) / 10);
        if (crest > 0.94 && hash3(col, r, 5) < 0.5) glyph(ctx, g, col, r, crest > 0.985 ? '~' : '-');
      }
    }
    // the rocks' shadows: the cells a rock covers, one down and one right (where they're bare sand)
    ctx.fillStyle = c.shadow;
    for (let r = 0; r < g.rows; r++) {
      for (let col = 0; col < g.cols; col++) {
        if (this.rockAt((col + 0.5) * g.cw, (r + 0.5) * g.ch) || !this.rockAt((col - 0.5) * g.cw, (r - 0.5) * g.ch)) continue;
        ctx.fillRect(col * g.cw + 1, r * g.ch + 1, g.cw - 1, g.ch - 1);
      }
    }
    // rocks: cells sampled like a shark's (the centre and four points: covered → a solid cell, partly → an edge)
    cellText(ctx, w, g, 600);
    const SUB = [0.25, 0.3, 0.75, 0.3, 0.25, 0.72, 0.75, 0.72];
    for (let r = 0; r < g.rows; r++) {
      for (let col = 0; col < g.cols; col++) {
        const x = col * g.cw;
        const y = r * g.ch;
        const centre = this.rockAt(x + g.cw / 2, y + g.ch / 2);
        let hits = centre ? 1 : 0;
        for (let k = 0; k < SUB.length; k += 2) if (this.rockAt(x + SUB[k]! * g.cw, y + SUB[k + 1]! * g.ch)) hits++;
        if (!hits) continue;
        const key = hash3(col, r, 77);
        if (centre && hits >= 3) {
          const level = 128 + centre.lit * 96;
          ctx.fillStyle = ink.tone(level, 1.08, 1.03, 0.9);
          ctx.fillRect(x + 1, y + 1, g.cw - 1, g.ch - 1);
          ctx.fillStyle = ink.tone(level - 85, 1.08, 1.03, 0.9);
          glyph(ctx, g, col, r, ROCK_RAMP[clamp(Math.floor((1 - centre.lit) * (ROCK_RAMP.length - 0.01) + (key - 0.5) * 0.8), 0, ROCK_RAMP.length - 1)]!);
        } else {
          ctx.fillStyle = ink.tone(150, 1.08, 1.03, 0.9);
          glyph(ctx, g, col, r, ".',`"[Math.floor(key * 4)]!);
        }
      }
    }
    ctx.restore();
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    const key = `${w.w}x${w.h}@${w.dpr}`;
    if (this.still?.key !== key) {
      const made = makeCanvas(Math.round(w.w * w.dpr), Math.round(w.h * w.dpr));
      if (made) {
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
    // seagrass: each blade a chain of characters from its root, lying along the current, swaying toward its tip
    const g = gridOf(w);
    ctx.save();
    cellText(ctx, w, g, 600);
    const seen = new Set<number>();
    for (const b of this.grass) {
      let x = b.x;
      let y = b.y;
      for (let k = 0; k < b.len; k++) {
        const angle = 0.5 + b.lean + Math.sin(this.t * 0.9 + b.phase + k * 0.45) * 0.07 * (k + 1);
        x += Math.cos(angle) * g.cw * 1.05;
        y += Math.sin(angle) * g.ch * 0.8;
        const col = Math.floor(x / g.cw);
        const r = Math.floor(y / g.ch);
        const cell = (r + 64) * 4096 + col + 64;
        if (seen.has(cell)) continue;
        seen.add(cell);
        ctx.fillStyle = rgba(b.c, 0.85 - 0.05 * k);
        glyph(ctx, g, col, r, bladeGlyph(angle));
      }
    }
    ctx.restore();
  }
}

// ================================================================ specks drifting in the water
export class Specks implements Actor {
  private specks: { x: number; y: number; phase: number; speed: number; ch: string }[] = [];
  constructor(
    private theme: Theme,
    w: SceneWorld,
  ) {
    const n = Math.round((w.w * w.h) / 16000);
    for (let i = 0; i < n; i++) {
      this.specks.push({ x: w.rand() * w.w, y: w.rand() * w.h, phase: w.rand() * 6.28, speed: between(w.rand, 3, 8), ch: w.rand() < 0.7 ? '.' : '·' });
    }
  }
  update(dt: number, w: SceneWorld) {
    const slow = 1 - 0.65 * w.calm;
    for (const s of this.specks) {
      // a slow current toward the lower right, wavering
      s.x += (s.speed * 0.8 + Math.sin(w.t * 0.3 + s.phase) * 3) * dt * slow;
      s.y += (s.speed * 0.5 + Math.cos(w.t * 0.23 + s.phase) * 2) * dt * slow;
      if (s.x > w.w + 4) s.x -= w.w + 8;
      if (s.y > w.h + 4) s.y -= w.h + 8;
    }
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    const g = gridOf(w);
    ctx.save();
    cellText(ctx, w, g, 600);
    ctx.fillStyle = rgba(COLORS[this.theme].speck, 0.42);
    for (const s of this.specks) glyph(ctx, g, Math.floor(s.x / g.cw), Math.floor(s.y / g.ch), s.ch);
    ctx.restore();
  }
}

// ================================================================ a shark far below
/** A small shark deep below the others: their simulation and renderer on their own, drawn as a flat silhouette at a
 *  sixth of the strength, slower (it's further away). It keeps out of the text while you read, like the others. */
export class FarShark implements Actor {
  readonly world: World;
  private renderer: AsciiRenderer;
  private acc = 0;
  private sized = '';
  constructor(theme: Theme, w: SceneWorld) {
    useRandom(w.rand);
    const kinds: SharkKind[] = ['classic', 'tiger', 'hammerhead', 'mako'];
    this.world = new World([{ kind: pick(w.rand, kinds), size: 0.45 }], 0, false, true);
    this.world.maxLength = 240; // the same cap as the sharks above it
    this.renderer = new AsciiRenderer(theme);
    this.renderer.stage = 'silhouette';
    this.renderer.setFontFamily(MONO);
  }
  update(dt: number, w: SceneWorld) {
    useRandom(w.rand);
    const key = `${w.w}x${w.h}@${w.dpr}`;
    if (key !== this.sized && w.w > 0 && w.h > 0) {
      this.sized = key;
      this.renderer.resize(w.w, w.h, w.dpr);
      this.world.resize(w.w, w.h, this.renderer.cellWidth, this.renderer.cellHeight);
    }
    this.world.avoid = w.calm > 0.5 ? (w.text ?? null) : null;
    this.acc += dt * 0.55 * (1 - 0.65 * w.calm);
    for (let n = 0; this.acc >= 1 / 60 && n < 8; n++) {
      this.world.step(1 / 60);
      this.acc -= 1 / 60;
    }
    if (this.acc > 1 / 60) this.acc = 0;
  }
  draw(ctx: CanvasRenderingContext2D) {
    ctx.save();
    ctx.globalAlpha *= 0.16;
    this.renderer.render(this.world, 1 / 60, ctx);
    ctx.restore();
  }
}

// ================================================================ visitors: a manta, a sea turtle (from above)
/** A body shape in the body frame: x behind the head (0 .. ~L), y across; [shade 0 (light) .. 1 (dark), part]
 *  where part 1 is the pale or skin part; null outside. */
type Shape = (x: number, y: number) => [number, number] | null;

/** A manta: a broad diamond with swept, pointed wings (their span pulsing with the slow wingbeat), two horn-like
 *  cephalic fins ahead, white chevrons on the shoulders, a thin tail. */
function mantaShape(L: number, flap: number, cw: number): Shape {
  const S = L * 0.92 * flap; // half the wingspan
  const half = (u: number) => {
    if (u < 0.06 || u > 0.66) return 0;
    // the leading edge sweeps straight back from the head to a pointed tip; the trailing edge curves in to the tail
    if (u < 0.4) return S * (0.16 + 0.84 * ((u - 0.06) / 0.34) ** 1.2);
    return S * (1 - (u - 0.4) / 0.26) ** 1.8;
  };
  return (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    if (u >= 0 && u < 0.13 && ay > S * 0.08 && ay < S * 0.2) return [0.75, 0]; // cephalic fins
    if (u > 0.62 && u < 1.15 && ay < Math.max(cw * 0.5, L * 0.012)) return [0.7, 0]; // the tail
    const h = half(u);
    if (h === 0 || ay > h) return null;
    const chevron = u > 0.14 && u < 0.42 && ay > S * 0.14 && ay < S * 0.55 && Math.abs(u - 0.14 - (ay / S) * 0.32) < 0.07;
    if (chevron) return [0.12, 1];
    return [0.55 + 0.35 * (ay / (h + 1e-6)), 0]; // darker toward the wingtips
  };
}

/** A sea turtle in one moment of its stroke (0..1): an oval shell with scutes and a pale rim, a small head, long
 *  front flippers sweeping back and forth, small rear ones. */
function turtleShape(L: number, stroke: number): Shape {
  const W = L * 0.36;
  const sweep = Math.sin(stroke * Math.PI * 2);
  const flipper = (x: number, y: number, rootU: number, len: number, angle: number, width: number) => {
    const dx = x - L * rootU;
    const dy = y - W * 0.82;
    const along = dx * Math.sin(angle) + dy * Math.cos(angle);
    const across = dx * Math.cos(angle) - dy * Math.sin(angle);
    return along > 0 && along < len && Math.abs(across) < width * (1 - along / (len * 1.15));
  };
  return (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    const e = ((u - 0.52) / 0.34) ** 2 + (ay / W) ** 2;
    if (e <= 1) {
      if (e > 0.8) return [0.3, 0]; // the pale rim
      const v = ay / W;
      const seam = Math.abs(Math.sin((u - 0.18) * Math.PI * 5)) < 0.22 || Math.abs(v - 0.42) < 0.07;
      return [seam ? 0.88 : 0.45 + 0.2 * v, 0];
    }
    if (u >= 0.04 && u < 0.2 && ay < W * 0.3 * Math.sqrt((u - 0.04) / 0.16)) return [0.55, 1]; // the head
    if (flipper(x, ay, 0.32, L * 0.62, 1.05 - 0.45 * sweep, W * 0.3)) return [0.65, 1]; // front flippers
    if (flipper(x, ay, 0.8, L * 0.2, 1.7 + 0.2 * sweep, W * 0.24)) return [0.6, 1]; // rear flippers
    return null;
  };
}

const BODY_RAMP = ':;t%SX8#@'; // sparse on light, dense in shadow (as the sharks' skin)
const SUB = [0.25, 0.3, 0.75, 0.3, 0.25, 0.72, 0.75, 0.72];

type VisitorKind = 'manta' | 'turtle';

const LOOK: Record<VisitorKind, { tint: [number, number, number]; part: [number, number, number] }> = {
  manta: { tint: [0.9, 0.96, 1.1], part: [1, 1, 1] }, // a slate back, white chevrons
  turtle: { tint: [1.16, 1.02, 0.74], part: [1.02, 1, 0.9] }, // an olive-amber shell, grey-brown skin
};

/** A visitor swimming once across the panel, beneath the sharks and the fish: a rigid body (a manta's wings beat, a
 *  turtle's flippers stroke), each of its cells keyed to its place on the body, so its characters ride with it. */
export class Visitor {
  x: number;
  y: number;
  heading: number;
  readonly length: number;
  dead = false;
  private target: { x: number; y: number };
  private phase = 0;
  private age = 0;
  private entered = false;
  private speed: number;
  constructor(
    readonly kind: VisitorKind,
    w: SceneWorld,
    private id: number,
  ) {
    this.length = Math.min(w.w * 0.9, 380) * (kind === 'manta' ? 0.44 : 0.36);
    this.speed = kind === 'manta' ? between(w.rand, 32, 40) : between(w.rand, 26, 32);
    const out = this.length * 1.1;
    const fromStart = w.rand() < 0.5;
    const vertical = w.h > w.w * 1.4 && w.rand() < 0.5; // a tall panel: top to bottom too
    const t = between(w.rand, 0.2, 0.8);
    const s = between(w.rand, 0.2, 0.8);
    const [sx, sy, ex, ey] = vertical
      ? [w.w * t, fromStart ? -out : w.h + out, w.w * s, fromStart ? w.h + out * 2 : -out * 2]
      : [fromStart ? -out : w.w + out, w.h * t, fromStart ? w.w + out * 2 : -out * 2, w.h * s];
    this.x = sx;
    this.y = sy;
    this.heading = Math.atan2(ey - sy, ex - sx);
    this.target = { x: ex, y: ey };
  }
  update(dt: number, w: SceneWorld) {
    const slow = 1 - 0.65 * w.calm;
    this.age += dt;
    this.phase += dt * (this.kind === 'manta' ? 0.55 : 0.7) * Math.PI * 2 * slow;
    const want = Math.atan2(this.target.y - this.y, this.target.x - this.x) + Math.sin(this.age * 0.4) * 0.15;
    let d = want - this.heading;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    this.heading += clamp(d, -0.3 * dt, 0.3 * dt);
    this.x += Math.cos(this.heading) * this.speed * slow * dt;
    this.y += Math.sin(this.heading) * this.speed * slow * dt;
    const r = this.length * 1.1;
    const inView = this.x > -r && this.x < w.w + r && this.y > -r && this.y < w.h + r;
    if (inView) this.entered = true;
    else if (this.entered || this.age > 120) this.dead = true;
  }
  private shape(g: Grid): Shape {
    return this.kind === 'manta'
      ? mantaShape(this.length, 1 - 0.28 * (0.5 + 0.5 * Math.sin(this.phase)), g.cw)
      : turtleShape(this.length, (((this.phase / (Math.PI * 2)) % 1) + 1) % 1);
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld, theme: Theme, g: Grid, shadow: string) {
    const L = this.length;
    const shape = this.shape(g);
    const cos = Math.cos(this.heading);
    const sin = Math.sin(this.heading);
    const local = (px: number, py: number) => {
      const dx = px - this.x;
      const dy = py - this.y;
      return shape(-(dx * cos + dy * sin), -dx * sin + dy * cos);
    };
    const reach = L * 1.2;
    const c0 = Math.max(0, Math.floor((this.x - reach) / g.cw));
    const c1 = Math.min(g.cols - 1, Math.floor((this.x + reach) / g.cw));
    const r0 = Math.max(0, Math.floor((this.y - reach) / g.ch));
    const r1 = Math.min(g.rows - 1, Math.floor((this.y + reach) / g.ch));
    if (c0 > c1 || r0 > r1) return;
    const solid: { c: number; r: number; shade: number; part: number; key: number }[] = [];
    const edge: { c: number; r: number; key: number }[] = [];
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const x = c * g.cw;
        const y = r * g.ch;
        const centre = local(x + g.cw / 2, y + g.ch / 2);
        let hits = centre ? 1 : 0;
        for (let k = 0; k < SUB.length; k += 2) if (local(x + SUB[k]! * g.cw, y + SUB[k + 1]! * g.ch)) hits++;
        if (!hits) continue;
        // keyed to the place on the body (not the cell), so a character rides along with the skin
        const dx = x + g.cw / 2 - this.x;
        const dy = y + g.ch / 2 - this.y;
        const bx = -(dx * cos + dy * sin);
        const by = -dx * sin + dy * cos;
        const key = hash3(Math.round(bx / (g.cw * 0.9)), Math.round(by / (g.cw * 0.9)), this.id);
        if (centre && hits >= 3) solid.push({ c, r, shade: centre[0], part: centre[1], key });
        else edge.push({ c, r, key });
      }
    }
    const ink = themeInk(theme);
    const look = LOOK[this.kind];
    ctx.save();
    ctx.setTransform(w.dpr, 0, 0, w.dpr, 0, 0);
    // its shadow on the seabed: the same cells, lower right (it swims deeper than the sharks: closer to the floor)
    const sc = Math.round((L * 0.05) / g.cw) + 1;
    const sr = Math.round((L * 0.06) / g.ch) + 1;
    const body = new Set(solid.map((s) => s.r * 4096 + s.c));
    ctx.fillStyle = shadow;
    for (const s of solid) if (!body.has((s.r + sr) * 4096 + s.c + sc)) ctx.fillRect((s.c + sc) * g.cw + 1, (s.r + sr) * g.ch + 1, g.cw - 1, g.ch - 1);
    // deeper than the sharks: paler and fainter, so the sharks stay in front
    ctx.globalAlpha *= 0.85;
    cellText(ctx, w, g, 600);
    for (const s of solid) {
      const [tr, tg, tb] = s.part ? look.part : look.tint;
      // deep water lightens it: its darkest is a mid grey (the sharks go down to near black)
      const level = 150 + (1 - s.shade) * 80;
      ctx.fillStyle = ink.tone(level, tr, tg, tb);
      ctx.fillRect(s.c * g.cw + 1, s.r * g.ch + 1, g.cw - 1, g.ch - 1);
      const jitter = Math.floor(s.key * 3) - 1;
      ctx.fillStyle = ink.tone(level - 95, tr, tg, tb);
      glyph(ctx, g, s.c, s.r, BODY_RAMP[clamp(Math.floor(s.shade * 8.99) + jitter, 0, BODY_RAMP.length - 1)]!);
    }
    ctx.fillStyle = ink.tone(140, look.tint[0], look.tint[1], look.tint[2]);
    for (const e of edge) glyph(ctx, g, e.c, e.r, ".',`"[Math.floor(e.key * 4)]!);
    ctx.restore();
  }
}

/** Now and then a visitor passes beneath: the first soon (so it's seen), then one every minute or two, one at a
 *  time, a manta and a turtle in turn; never on a still frame. */
export class Visitors implements Actor {
  current: Visitor | null = null;
  private next: number;
  private count = 0;
  constructor(
    private theme: Theme,
    w: SceneWorld,
  ) {
    this.next = w.t + between(w.rand, 25, 40);
  }
  update(dt: number, w: SceneWorld) {
    if (this.current) {
      this.current.update(dt, w);
      if (this.current.dead) {
        this.current = null;
        this.next = w.t + between(w.rand, 70, 120);
      }
      return;
    }
    if (w.still || w.t < this.next) return;
    this.current = new Visitor(this.count % 2 === 0 ? 'manta' : 'turtle', w, ++this.count);
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    this.current?.draw(ctx, w, this.theme, gridOf(w), COLORS[this.theme].shadow);
  }
}

// ================================================================ along a shark's body
/** A point on a shark's body: u along it (0 the snout .. 1 the tail; below 0, ahead of the snout), v across it (px,
 *  to its left). On their spine of twenty nodes. */
export function bodyPoint(sh: Shark, u: number, v: number): { x: number; y: number; angle: number } {
  const n = sh.nodes;
  const N = SHARK_NODES;
  let x: number;
  let y: number;
  let tx: number;
  let ty: number;
  if (u <= 0) {
    tx = Math.cos(sh.heading);
    ty = Math.sin(sh.heading);
    x = n[0]! - tx * u * sh.length;
    y = n[1]! - ty * u * sh.length;
  } else {
    const f = clamp(u, 0, 1) * (N - 1);
    const k = Math.min(N - 2, Math.floor(f));
    const t = f - k;
    x = n[k * 2]! + (n[(k + 1) * 2]! - n[k * 2]!) * t;
    y = n[k * 2 + 1]! + (n[(k + 1) * 2 + 1]! - n[k * 2 + 1]!) * t;
    tx = n[k * 2]! - n[(k + 1) * 2]!; // toward the head
    ty = n[k * 2 + 1]! - n[(k + 1) * 2 + 1]!;
    const l = Math.hypot(tx, ty) || 1;
    tx /= l;
    ty /= l;
  }
  // left of the way it swims (y down): (ty, -tx)
  return { x: x + ty * v, y: y - tx * v, angle: Math.atan2(ty, tx) };
}

const biggest = (sharks: Shark[]) => sharks.reduce<Shark | null>((a, b) => (!a || b.length > a.length ? b : a), null);

// ================================================================ V-wakes
const KELVIN = Math.tan((19.47 * Math.PI) / 180); // how fast a wake's arm spreads sideways, × the swimming speed
const KELVIN_LIFE = 1.8; // seconds a mark lasts

/** The V-shaped wake behind a swimming shark: marks left beside it, behind the pectoral fins, each spreading outward
 *  at the Kelvin rate (arms 19.5° either side of its path) and fading: together they draw the V. In the sharks' own
 *  (simulation) time. */
export class VWakes implements Actor {
  marks: { x: number; y: number; vx: number; vy: number; born: number; glyph: string; strength: number }[] = [];
  private last = new Map<number, number>();
  constructor(
    private theme: Theme,
    private sharks: () => { sharks: Shark[]; time: number },
  ) {}
  update(_dt: number, w: SceneWorld) {
    const { sharks, time } = this.sharks();
    this.marks = this.marks.filter((m) => time - m.born < KELVIN_LIFE && time >= m.born);
    if (w.still) return;
    for (const sh of sharks) {
      if (sh.speed < 26 || time - (this.last.get(sh.id) ?? -1) < 0.1 || this.marks.length > 240) continue;
      this.last.set(sh.id, time);
      const hw = sharkHalfWidth(sh.kind, 0.3) * sh.length;
      for (const side of [1, -1]) {
        const p = bodyPoint(sh, 0.3, side * hw * 1.15);
        const back = p.angle + Math.PI;
        // outward from the path, at the Kelvin rate
        const ox = Math.sin(p.angle) * side;
        const oy = -Math.cos(p.angle) * side;
        this.marks.push({
          x: p.x,
          y: p.y,
          vx: ox * sh.speed * KELVIN,
          vy: oy * sh.speed * KELVIN,
          born: time,
          glyph: bladeGlyph(back + side * 0.34), // the arm runs back and out to its side
          strength: clamp((sh.speed - 26) / 40, 0.35, 1),
        });
      }
    }
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    if (w.still || !this.marks.length) return;
    const { time } = this.sharks();
    const g = gridOf(w);
    const c = COLORS[this.theme].vwake;
    const best = new Map<number, { a: number; ch: string; c: number; r: number }>();
    for (const m of this.marks) {
      const age = time - m.born;
      const x = m.x + m.vx * age;
      const y = m.y + m.vy * age;
      const col = Math.floor(x / g.cw);
      const r = Math.floor(y / g.ch);
      if (col < 0 || r < 0 || col >= g.cols || r >= g.rows) continue;
      const a = (1 - age / KELVIN_LIFE) * 0.42 * m.strength;
      const key = r * 4096 + col;
      if ((best.get(key)?.a ?? 0) < a) best.set(key, { a, ch: m.glyph, c: col, r });
    }
    ctx.save();
    cellText(ctx, w, g, 500);
    for (const b of best.values()) {
      ctx.fillStyle = rgba(c, b.a);
      glyph(ctx, g, b.c, b.r, b.ch);
    }
    ctx.restore();
  }
}

// ================================================================ remoras and pilot fish
/** Small fish that keep to a place by the biggest shark: two remoras beside its body, three pilot fish just ahead
 *  of its snout. They follow with a little lag and wobble, so they ride rather than being painted on. */
export class Riders implements Actor {
  private riders: { u: number; v: number; glyph: string; pilot: boolean; x: number; y: number; phase: number; host: number }[];
  constructor(
    private theme: Theme,
    private sharks: () => Shark[],
    w: SceneWorld,
  ) {
    const spots: [number, number, string, boolean][] = [
      [0.42, 1.35, '=', false],
      [0.5, -1.3, '=', false],
      [-0.07, 0, '≡', true],
      [-0.035, 0.8, '≡', true],
      [-0.035, -0.8, '≡', true],
    ];
    this.riders = spots.map(([u, v, glyph, pilot]) => ({ u, v, glyph, pilot, x: NaN, y: NaN, phase: w.rand() * 6.28, host: -1 }));
  }
  update(dt: number, w: SceneWorld) {
    const host = biggest(this.sharks());
    if (!host) return;
    for (const r of this.riders) {
      r.phase += dt * 3;
      const hw = sharkHalfWidth(host.kind, Math.max(0, r.u)) * host.length;
      const p = bodyPoint(host, r.u, r.v * hw + Math.sin(r.phase) * 2);
      if (r.host !== host.id || !Number.isFinite(r.x)) {
        r.x = p.x;
        r.y = p.y;
        r.host = host.id;
      }
      const k = Math.min(1, dt * 7 * (1 - 0.65 * w.calm) + dt * 2);
      r.x += (p.x - r.x) * k;
      r.y += (p.y - r.y) * k;
    }
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    if (!this.sharks().length) return;
    const g = gridOf(w);
    const c = COLORS[this.theme];
    ctx.save();
    cellText(ctx, w, g, 700);
    for (const r of this.riders) {
      if (!Number.isFinite(r.x)) continue;
      ctx.fillStyle = rgba(r.pilot ? c.pilot : c.rider, 0.88);
      glyph(ctx, g, Math.floor(r.x / g.cw), Math.floor(r.y / g.ch), r.glyph);
    }
    ctx.restore();
  }
}

// ================================================================ bubbles
/** Now and then a few bubbles from a shark's gills: they grow as they rise toward the surface (toward you), drift a
 *  little, and pop. */
export class Bubbles implements Actor {
  bubbles: { x: number; y: number; age: number; life: number; dx: number }[] = [];
  private next: number;
  constructor(
    private theme: Theme,
    private sharks: () => Shark[],
    w: SceneWorld,
  ) {
    this.next = w.t + between(w.rand, 3, 6);
  }
  update(dt: number, w: SceneWorld) {
    const slow = 1 - 0.65 * w.calm;
    for (const b of this.bubbles) {
      b.age += dt * slow;
      b.x += b.dx * dt * slow;
      b.y -= 4 * dt * slow;
    }
    this.bubbles = this.bubbles.filter((b) => b.age < b.life);
    if (w.still || w.t < this.next) return;
    this.next = w.t + between(w.rand, 4, 9) / slow;
    const sharks = this.sharks();
    if (!sharks.length) return;
    const sh = pick(w.rand, sharks);
    const n = 2 + Math.floor(w.rand() * 3);
    for (let i = 0; i < n; i++) {
      const side = w.rand() < 0.5 ? 1 : -1;
      const hw = sharkHalfWidth(sh.kind, 0.2) * sh.length;
      const p = bodyPoint(sh, between(w.rand, 0.14, 0.24), side * hw * between(w.rand, 0.9, 1.4));
      this.bubbles.push({ x: p.x, y: p.y, age: -i * 0.25, life: between(w.rand, 1.4, 2.4), dx: between(w.rand, -4, 4) });
    }
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    if (!this.bubbles.length) return;
    const g = gridOf(w);
    const c = COLORS[this.theme].bubble;
    ctx.save();
    cellText(ctx, w, g, 600);
    for (const b of this.bubbles) {
      if (b.age < 0) continue;
      const k = b.age / b.life;
      ctx.fillStyle = rgba(c, 0.75 * (1 - k * 0.6));
      glyph(ctx, g, Math.floor(b.x / g.cw), Math.floor(b.y / g.ch), k < 0.3 ? '.' : k < 0.65 ? 'o' : k < 0.9 ? 'O' : '°');
    }
    ctx.restore();
  }
}
