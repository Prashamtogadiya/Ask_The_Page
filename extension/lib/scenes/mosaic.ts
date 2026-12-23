// ASCII-mosaic sharks: silhouettes rasterised onto a grid of small tinted tiles, each with a character,
// swimming along curved paths with bodies that bend through the turn. Original shapes, drawn in code.
//
// How it works:
// 1. A shark is a spine that follows its own path: the head steers toward wandering targets with a limited
//    turn rate; body points sit at fixed distances back along the head's trail, so the body bends like a
//    real one. A travelling wave adds the tail sweep.
// 2. The silhouette (body, pectoral fins, forked tail) is defined in the shark's own frame and sampled once.
// 3. Every frame each sample is mapped through the bent spine onto the screen and counted into grid cells;
//    count → tile opacity and character (dense core, sparse dotted edges), lateral position → shading.
import { between, MONO, type Actor, type Scene, type World } from './engine';

const CELL = 9; // tile size in CSS px (the grid in the backdrop uses the same pitch)
const GLYPHS = ['.', ':', '-', '+', 'x', 'o', 's', '%', '$', '8', 'B', '#'];

interface Sample {
  x: number; // 0 (nose) .. L (tail tip), along the body
  y: number; // lateral offset, - left / + right
  shade: number; // 0 light .. 1 dark (back darker than the flanks)
}

/** Side-view body: height above (dorsal) and below (belly) the spine at u = x/L (0 nose .. 1 tail). */
function dorsalHeight(u: number, W: number): number {
  if (u < 0.1) return W * 0.55 * Math.pow(u / 0.1, 0.75); // pointed snout
  if (u < 0.36) return W * (0.55 + 0.4 * ((u - 0.1) / 0.26));
  if (u < 0.86) return W * (0.95 - 0.8 * Math.pow((u - 0.36) / 0.5, 1.2));
  return W * 0.15 * Math.max(0, 1 - (u - 0.86) / 0.14);
}
function bellyHeight(u: number, W: number): number {
  if (u < 0.12) return W * 0.38 * Math.pow(u / 0.12, 0.7);
  if (u < 0.34) return W * (0.38 + 0.37 * ((u - 0.12) / 0.22));
  if (u < 0.86) return W * (0.75 - 0.65 * Math.pow((u - 0.34) / 0.52, 1.1));
  return W * 0.1 * Math.max(0, 1 - (u - 0.86) / 0.14);
}

function inTriangle(px: number, py: number, a: number[], b: number[], c: number[]): boolean {
  const s = (p1: number[], p2: number[], p3x: number, p3y: number) =>
    (p3x - p2[0]!) * (p1[1]! - p2[1]!) - (p1[0]! - p2[0]!) * (p3y - p2[1]!);
  const d1 = s(a, b, px, py);
  const d2 = s(b, c, px, py);
  const d3 = s(c, a, px, py);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Sample a side-view shark (y < 0 = back, y > 0 = belly) on a fine lattice (~2 samples per tile edge).
 *  Shading is countershaded: dark back, light belly; plus an eye and gill slits. */
function silhouette(L: number, W: number): Sample[] {
  const out: Sample[] = [];
  const step = CELL / 2.2;
  const up = (u: number) => -dorsalHeight(u, W);
  const down = (u: number) => bellyHeight(u, W);
  const fins: number[][][] = [
    // first dorsal fin: tall, swept back
    [[L * 0.32, up(0.32)], [L * 0.5, up(0.5)], [L * 0.47, up(0.47) - W * 1.35]],
    // second dorsal (small)
    [[L * 0.7, up(0.7)], [L * 0.76, up(0.76)], [L * 0.77, up(0.77) - W * 0.4]],
    // pectoral fin: long, swept back and down
    [[L * 0.22, down(0.22)], [L * 0.32, down(0.32)], [L * 0.42, down(0.4) + W * 1.15]],
    // pelvic fin (small)
    [[L * 0.6, down(0.6)], [L * 0.66, down(0.66)], [L * 0.7, down(0.68) + W * 0.42]],
    // tail: heterocercal (upper lobe longer)
    [[L * 0.84, up(0.84)], [L * 0.93, 0], [L * 1.12, -W * 1.55]],
    [[L * 0.86, 0], [L * 0.93, 0], [L * 1.03, W * 0.9]],
  ];
  for (let x = 0; x <= L * 1.13; x += step) {
    for (let y = -W * 2.6; y <= W * 2.2; y += step) {
      const u = x / L;
      const inBody = u <= 1 && y >= up(u) && y <= down(u);
      const inFin = !inBody && fins.some(([a, b, c]) => inTriangle(x, y, a!, b!, c!));
      if (!inBody && !inFin) continue;
      let shade = y < 0 ? 0.55 + 0.4 * Math.min(1, -y / (dorsalHeight(u, W) + 1e-6)) : 0.42 - 0.32 * Math.min(1, y / (bellyHeight(u, W) + 1e-6));
      if (inFin) shade = y < 0 ? 0.85 : 0.6;
      if (Math.hypot(x - L * 0.09, y + W * 0.2) < W * 0.13) shade = 1; // eye
      if (u > 0.18 && u < 0.26 && Math.abs((u - 0.18) % 0.025) < 0.006 && y > up(u) * 0.3 && y < down(u) * 0.6) shade = 0.95; // gills
      out.push({ x, y, shade: Math.max(0, Math.min(1, shade)) });
    }
  }
  return out;
}

/** Deterministic 0..1 value per grid cell, so a tile keeps its tint as the shark moves over it. */
function cellHash(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const PALETTES = {
  slate: { tile: [96, 106, 122], ink: [38, 44, 54] },
  sand: { tile: [128, 112, 92], ink: [52, 44, 34] },
  steel: { tile: [86, 112, 136], ink: [30, 42, 56] },
} as const;
type PaletteName = keyof typeof PALETTES;

export class MosaicShark implements Actor {
  private samples: Sample[];
  private trail: { x: number; y: number }[] = [];
  private angle: number;
  private target = { x: 0, y: 0 };
  private retarget = 0;
  private readonly L: number;
  private readonly W: number;
  private readonly speed: number;
  private readonly palette: PaletteName;
  private readonly phase: number;
  private x: number;
  private y: number;
  private side = 1; // +1 belly toward the screen's bottom; animates through 0 when the shark rolls over

  private readonly still: boolean;

  /** pose: a fixed position/heading with no tail wave (used by the preview tool to judge the silhouette). */
  constructor(w: World, scale: number, palette: PaletteName, pose?: { x: number; y: number; angle: number }) {
    this.still = !!pose;
    this.L = Math.min(w.w * 0.85, 360) * scale;
    this.W = this.L * 0.14;
    this.speed = between(w.rand, 13, 20) * (0.8 + scale * 0.3);
    this.palette = palette;
    this.phase = w.rand() * 6.28;
    this.samples = silhouette(this.L, this.W);
    this.x = between(w.rand, w.w * 0.1, w.w * 0.9);
    this.y = between(w.rand, w.h * 0.1, w.h * 0.9);
    this.angle = w.rand() * Math.PI * 2;
    if (pose) ({ x: this.x, y: this.y, angle: this.angle } = pose);
    this.side = Math.cos(this.angle) >= 0 ? 1 : -1; // start upright (no roll at the start)
    // start with a straight body behind the head
    for (let d = this.L * 1.2; d >= 0; d -= 2) {
      this.trail.push({ x: this.x - Math.cos(this.angle) * d, y: this.y - Math.sin(this.angle) * d });
    }
    this.pickTarget(w);
  }

  private pickTarget(w: World) {
    // wander inside a margin around the panel (sharks may swim partly off-screen, never far away)
    this.target = { x: between(w.rand, -w.w * 0.15, w.w * 1.15), y: between(w.rand, -w.h * 0.05, w.h * 1.05) };
    this.retarget = between(w.rand, 6, 12);
  }

  update(dt: number, w: World) {
    this.retarget -= dt;
    const dx = this.target.x - this.x;
    const dy = this.target.y - this.y;
    if (this.retarget <= 0 || dx * dx + dy * dy < 60 * 60) this.pickTarget(w);
    // steer with a limited turn rate → smooth arcs
    let diff = Math.atan2(dy, dx) - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    // turn radius ≈ speed / rate ≈ 140 px: long, graceful arcs for a ~300 px shark (0.6 folded it into an L)
    this.angle += Math.max(-0.12 * dt, Math.min(0.12 * dt, diff));
    // side view: keep the back up. Turning from right to left, the shark rolls (its profile thins to an
    // edge and opens on the other side) instead of flipping belly-up.
    const want = Math.cos(this.angle) >= 0 ? 1 : -1;
    this.side += (want - this.side) * Math.min(1, dt * 1.5);
    this.x += Math.cos(this.angle) * this.speed * dt;
    this.y += Math.sin(this.angle) * this.speed * dt;
    const last = this.trail[this.trail.length - 1]!;
    if (Math.hypot(this.x - last.x, this.y - last.y) > 1.5) this.trail.push({ x: this.x, y: this.y });
    // keep just enough trail for the body
    let length = 0;
    for (let i = this.trail.length - 1; i > 0; i--) {
      length += Math.hypot(this.trail[i]!.x - this.trail[i - 1]!.x, this.trail[i]!.y - this.trail[i - 1]!.y);
      if (length > this.L * 1.15) {
        this.trail.splice(0, i - 1);
        break;
      }
    }
  }

  /** Spine frame at distance d back from the head: position and unit normal. */
  private frames(): { px: number; py: number; nx: number; ny: number }[] {
    const out: { px: number; py: number; nx: number; ny: number }[] = [];
    const want = Math.ceil((this.L * 1.08) / 3) + 1;
    let i = this.trail.length - 1;
    let acc = 0;
    let target = 0;
    let a = this.trail[i]!;
    while (out.length < want && i > 0) {
      const b = this.trail[i - 1]!;
      const seg = Math.hypot(a.x - b.x, a.y - b.y) || 1e-6;
      while (target <= acc + seg && out.length < want) {
        const t = (target - acc) / seg;
        const tx = (a.x - b.x) / seg;
        const ty = (a.y - b.y) / seg;
        out.push({ px: a.x + (b.x - a.x) * t, py: a.y + (b.y - a.y) * t, nx: -ty, ny: tx });
        target += 3;
      }
      acc += seg;
      a = b;
      i--;
    }
    return out;
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    const frames = this.frames();
    if (frames.length < 2) return;
    const cells = new Map<number, { n: number; shade: number; gx: number; gy: number }>();
    const cols = Math.ceil(w.w / CELL) + 40;
    for (const s of this.samples) {
      const fi = Math.min(frames.length - 1, Math.round(s.x / 3));
      const f = frames[fi]!;
      const u = s.x / this.L;
      // travelling wave: stronger toward the tail
      const wave = this.still ? 0 : Math.sin(w.t * 3.2 + this.phase - u * 5) * this.W * 0.55 * u * u;
      const lateral = s.y * this.side + wave;
      const px = f.px + f.nx * lateral;
      const py = f.py + f.ny * lateral;
      const gx = Math.floor(px / CELL);
      const gy = Math.floor(py / CELL);
      if (gx < -2 || gy < -2 || gx * CELL > w.w + CELL || gy * CELL > w.h + CELL) continue;
      const key = (gy + 20) * cols + (gx + 20);
      const c = cells.get(key);
      if (c) {
        c.n++;
        c.shade += s.shade;
      } else cells.set(key, { n: 1, shade: s.shade, gx, gy });
    }
    const { tile, ink } = PALETTES[this.palette];
    ctx.font = `${CELL - 1}px ${MONO}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    for (const c of cells.values()) {
      const density = Math.min(1, c.n / 4.8); // ~4.8 samples fill a tile
      const shade = c.shade / c.n;
      const x = c.gx * CELL;
      const y = c.gy * CELL;
      if (density > 0.45) {
        // tinted tile: darker where the body is darker, with a stable per-cell variation (no flicker)
        const h = cellHash(c.gx, c.gy);
        const mix = PALETTES[h < 0.18 ? 'sand' : h < 0.32 ? 'steel' : this.palette].tile;
        const k = h > 0.9 ? 0.18 : 0.45 + 0.5 * shade + (h - 0.5) * 0.18; // a few near-white tiles
        ctx.fillStyle = `rgba(${Math.round(mix[0] * k + 255 * (1 - k))},${Math.round(mix[1] * k + 255 * (1 - k))},${Math.round(mix[2] * k + 255 * (1 - k))},${(0.3 + 0.55 * density).toFixed(2)})`;
        ctx.fillRect(x + 0.5, y + 0.5, CELL - 1, CELL - 1);
      }
      const g = GLYPHS[Math.min(GLYPHS.length - 1, Math.floor((density * 0.6 + shade * 0.4) * GLYPHS.length))]!;
      ctx.fillStyle = `rgba(${ink[0]},${ink[1]},${ink[2]},${(0.35 + 0.5 * density).toFixed(2)})`;
      ctx.fillText(g, x + CELL / 2, y + CELL / 2 + 0.5);
    }
    ctx.textAlign = 'start';
  }
}

/** Short dashes and dots drifting slowly, mostly near the edges (plankton). */
class Plankton implements Actor {
  private x = 0;
  private y = 0;
  private vx = 0;
  private vy = 0;
  private ch = '-';
  constructor(w: World) {
    this.reset(w, true);
  }
  private reset(w: World, anywhere: boolean) {
    const edge = w.rand() < 0.75;
    this.x = edge ? (w.rand() < 0.5 ? between(w.rand, 0, w.w * 0.18) : between(w.rand, w.w * 0.82, w.w)) : between(w.rand, 0, w.w);
    this.y = anywhere ? between(w.rand, 0, w.h) : w.h + 6;
    this.vx = between(w.rand, -3, 3);
    this.vy = -between(w.rand, 2, 7);
    this.ch = w.rand() < 0.6 ? '-' : w.rand() < 0.5 ? '--' : '.';
  }
  update(dt: number, w: World) {
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    if (this.y < -6) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D) {
    ctx.font = `${CELL}px ${MONO}`;
    ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(40,44,52,0.55)';
    ctx.fillText(this.ch, Math.round(this.x), Math.round(this.y));
  }
}

export function sharks(): Scene {
  return {
    alpha: 0.78,
    backdrop(ctx, w) {
      ctx.fillStyle = '#f7f7f6';
      ctx.fillRect(0, 0, w.w, w.h);
      ctx.strokeStyle = 'rgba(20,24,30,0.045)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0.5; x < w.w; x += CELL) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, w.h);
      }
      for (let y = 0.5; y < w.h; y += CELL) {
        ctx.moveTo(0, y);
        ctx.lineTo(w.w, y);
      }
      ctx.stroke();
    },
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 9000); i++) actors.push(new Plankton(w));
      actors.push(new MosaicShark(w, 1.0, 'slate'), new MosaicShark(w, 0.78, 'sand'), new MosaicShark(w, 0.62, 'steel'));
      return actors;
    },
  };
}
