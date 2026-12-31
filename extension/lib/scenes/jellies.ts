// Jellies of four kinds, each from a real animal (original shapes, drawn in code):
// - sea nettle (Chrysaora): a tall striped bell, long ribbon-like oral arms and long thin tentacles;
// - moon jelly (Aurelia): a broad, see-through saucer with its four horseshoe gonads showing, a fringe of short
//   tentacles;
// - Atolla: a deep-red bell with a dark ring groove and a scalloped rim, many short tentacles and one long one
//   (Atolla really trails a single oversized tentacle);
// - comb jelly (a ctenophore): a small clear egg with eight rows of beating combs. Its rainbow isn't light of its own:
//   the moving combs scatter light, so the colours travel along the rows. It glides steadily (cilia), no pulse.
//
// Movement: a bell's power stroke is short and its recovery long (the contraction takes about a third of a pulse),
// so each pulse is a push and a long glide; the tentacles bunch up as the bell contracts and stream out again a
// moment later; between pulses a jelly sinks a little. The comb jelly is neutrally buoyant.
//
// Light: each jelly glows (a soft light behind its tiles that brightens on every stroke). Touched (the pointer
// over its bell) or hit by the ripple of a finished answer, a jelly sets off a "burglar alarm": a ring of blue
// light runs round its bell, as Atolla does when it's attacked.
import { type Actor, between, type World } from './engine';
import { glow, glyphMode, rippleAt } from './sea';
import { CELL, CellGrid, devCell, drawCells, FULL, freeGoal, hash2, type Look, type RGB, rgba, wallPull } from './tiles';

export type JellyKind = 'nettle' | 'moon' | 'atolla' | 'comb';
export type JellyPalette = 'amber' | 'abyss';

interface Species {
  look: Look;
  glow: RGB;
  size: [number, number]; // mid-depth size range (px)
}

const INK_AMBER = { dark: [60, 30, 14] as RGB, light: [255, 240, 220] as RGB };
const INK_ABYSS = { dark: [8, 30, 44] as RGB, light: [226, 248, 255] as RGB };

const SPECIES: Record<JellyPalette, Record<JellyKind, Species>> = {
  amber: {
    nettle: {
      look: {
        ramps: [
          [
            [255, 232, 196],
            [255, 208, 146],
            [246, 172, 100],
            [214, 132, 70],
          ], // bell
          [
            [255, 176, 140],
            [246, 124, 92],
            [204, 84, 64],
          ], // rim, stripes, oral arms
          [
            [255, 190, 120],
            [236, 140, 76],
          ], // tentacles
        ],
        ink: INK_AMBER,
        edge: [255, 168, 108],
        edgeGlyphs: ['|', ':', '¦', '|', '.'],
        dither: 0.4,
        dark: true,
        softEdge: 0.6, // thin tentacles stay as line characters
        fill: 4.2,
      },
      glow: [255, 170, 90],
      size: [44, 52],
    },
    moon: {
      look: {
        ramps: [
          [
            [255, 246, 236],
            [246, 228, 210],
            [226, 202, 180],
            [198, 170, 150],
          ], // the clear bell
          [
            [240, 176, 206],
            [214, 134, 180],
            [174, 98, 150],
          ], // gonads
          [
            [255, 228, 208],
            [236, 196, 170],
          ], // fringe
        ],
        ink: INK_AMBER,
        edge: [255, 214, 190],
        edgeGlyphs: ["'", ':', '.', ','],
        dither: 0.3,
        dark: true,
        softEdge: 0.55,
        fill: 4.2,
      },
      glow: [255, 214, 190],
      size: [36, 42],
    },
    atolla: {
      look: {
        ramps: [
          [
            [240, 120, 104],
            [214, 80, 72],
            [176, 50, 52],
            [132, 30, 40],
          ], // bell
          [
            [156, 34, 44],
            [114, 20, 32],
            [80, 12, 24],
          ], // the ring groove
          [
            [236, 104, 90],
            [196, 64, 62],
          ], // tentacles
        ],
        ink: INK_AMBER,
        edge: [232, 96, 84],
        edgeGlyphs: ['|', ':', '.', ','],
        dither: 0.4,
        dark: true,
        softEdge: 0.6,
        fill: 4.2,
      },
      glow: [220, 70, 70],
      size: [36, 42],
    },
    comb: {
      look: {
        ramps: [
          [
            [236, 240, 246],
            [206, 214, 228],
            [176, 188, 206],
          ], // clear body
          [
            [226, 234, 244],
            [190, 204, 224],
          ], // tentacles
        ],
        ink: INK_AMBER,
        edge: [214, 222, 236],
        edgeGlyphs: ['.', "'", ':', ','],
        dither: 0.25,
        dark: true,
        softEdge: 0.75, // see-through: mostly pale tiles
        fill: 4.2,
      },
      glow: [200, 220, 255],
      size: [22, 27],
    },
  },
  abyss: {
    nettle: {
      look: {
        ramps: [
          [
            [200, 250, 255],
            [144, 228, 242],
            [90, 192, 216],
            [54, 150, 180],
          ],
          [
            [124, 222, 255],
            [74, 172, 232],
            [42, 122, 192],
          ],
          [
            [144, 232, 242],
            [84, 192, 212],
          ],
        ],
        ink: INK_ABYSS,
        edge: [110, 214, 236],
        edgeGlyphs: ['|', ':', '¦', '|', '.'],
        dither: 0.4,
        dark: true,
        softEdge: 0.6,
        fill: 4.2,
      },
      glow: [90, 220, 255],
      size: [44, 52],
    },
    moon: {
      look: {
        ramps: [
          [
            [238, 247, 255],
            [208, 228, 248],
            [172, 200, 232],
            [138, 170, 208],
          ],
          [
            [194, 174, 255],
            [154, 134, 238],
            [116, 100, 204],
          ],
          [
            [204, 234, 255],
            [164, 208, 242],
          ],
        ],
        ink: INK_ABYSS,
        edge: [176, 216, 250],
        edgeGlyphs: ["'", ':', '.', ','],
        dither: 0.3,
        dark: true,
        softEdge: 0.55,
        fill: 4.2,
      },
      glow: [160, 210, 255],
      size: [36, 42],
    },
    atolla: {
      look: {
        ramps: [
          [
            [220, 96, 96],
            [186, 60, 66],
            [150, 38, 48],
            [110, 22, 36],
          ],
          [
            [130, 26, 38],
            [96, 16, 28],
            [66, 10, 20],
          ],
          [
            [210, 84, 84],
            [170, 50, 56],
          ],
        ],
        ink: INK_ABYSS,
        edge: [206, 80, 80],
        edgeGlyphs: ['|', ':', '.', ','],
        dither: 0.4,
        dark: true,
        softEdge: 0.6,
        fill: 4.2,
      },
      glow: [190, 50, 60],
      size: [36, 42],
    },
    comb: {
      look: {
        ramps: [
          [
            [228, 242, 252],
            [196, 220, 238],
            [164, 194, 220],
          ],
          [
            [214, 236, 250],
            [176, 210, 236],
          ],
        ],
        ink: INK_ABYSS,
        edge: [200, 228, 246],
        edgeGlyphs: ['.', "'", ':', ','],
        dither: 0.25,
        dark: true,
        softEdge: 0.75,
        fill: 4.2,
      },
      glow: [170, 230, 255],
      size: [22, 27],
    },
  },
};

const ALARM_COLOR: RGB = [110, 210, 255];
export const ALARM_TIME = 1.8; // seconds the ring runs
const ALARM_COOLDOWN = 5; // a jelly won't flash again for this long (no strobing)
const STROKE = 0.3; // the power stroke: this share of each pulse

/** How far into its power stroke a bell is (0 relaxed .. 1 fully contracted), for a pulse phase in radians. */
export function stroke(phase: number): number {
  const p = (((phase / (Math.PI * 2)) % 1) + 1) % 1;
  return p < STROKE ? Math.sin((Math.PI * p) / STROKE) : 0;
}

let jellySeed = 1;

export class Jelly implements Actor {
  private x: number;
  private y: number;
  private vx = 0;
  private vy = 0;
  private heading: number; // the way the bell points, and swims
  private target = { x: 0, y: 0 };
  private retarget = 0;
  private phase: number;
  private spin: number; // the comb jelly turns slowly about its long axis
  private readonly size: number;
  private readonly still: boolean;
  private readonly seed = jellySeed++;
  private readonly spec: Species;
  private shown = new Map<number, number>(); // last frame's tile states (hysteresis, see drawCells)
  private alarm = 0; // seconds of the alarm ring left
  private cooldown = 0;
  private boost = 0; // a brief brightening (a question's ripple passing)
  private heard = -1; // the last ripple it reacted to (its event time)
  private grid: CellGrid | null = null; // this frame's tiles (they travel with the jelly)
  /** The other jellies at its depth, to keep a little apart (set by the scene). */
  others: Jelly[] = [];

  get head() {
    return { x: this.x, y: this.y };
  }
  get halfWidth() {
    return this.size;
  }
  /** Seconds of the alarm ring left (tests). */
  get alarmLeft() {
    return this.alarm;
  }

  /** depth 0: far away (small, dim, slow, no alarm); 1: the main jellies.
   *  pose: a still jelly at a fixed place and heading, between pulses (the preview tool and tests judge shapes). */
  constructor(
    w: World,
    readonly kind: JellyKind = 'nettle',
    readonly palette: JellyPalette = 'amber',
    readonly depth: 0 | 1 = 1,
    pose?: { x: number; y: number; heading: number; size?: number },
  ) {
    this.spec = SPECIES[palette][kind];
    const [lo, hi] = depth ? this.spec.size : [14, 20];
    this.size = pose?.size ?? between(w.rand, lo, hi);
    this.x = pose?.x ?? between(w.rand, w.w * 0.2, w.w * 0.8);
    this.y = pose?.y ?? between(w.rand, w.h * 0.15, w.h * 0.85);
    this.heading = pose?.heading ?? w.rand() * Math.PI * 2;
    this.phase = pose ? -Math.PI / 2 : w.rand() * 6.28;
    this.spin = w.rand() * 6.28;
    this.still = !!pose;
    this.pickTarget(w);
  }

  private pickTarget(w: World) {
    this.target = freeGoal(w, { x0: 0.15, x1: 0.85, y0: 0.12, y1: 0.88 });
    this.retarget = between(w.rand, 5, 10);
  }

  /** The bell's size now: [half-width R, height H] (a contracting bell narrows and lengthens a little). */
  private bell(c: number): [number, number] {
    const s = this.size;
    switch (this.kind) {
      case 'moon':
        return [s * 1.12 * (1 - 0.1 * c), s * 0.95 * (1 + 0.12 * c)];
      case 'atolla':
        return [s * 0.95 * (1 - 0.1 * c), s * 0.88 * (1 + 0.1 * c)];
      case 'comb':
        return [s * 0.6, s * 1.7];
      default:
        return [s * (1 - 0.12 * c), s * 1.05 * (1 + 0.08 * c)];
    }
  }

  /** The middle of the bell (CSS px): where it glows from and what the pointer touches. */
  center(): { x: number; y: number; r: number } {
    const [R, H] = this.bell(0);
    return { x: this.x + Math.cos(this.heading) * H * 0.5, y: this.y + Math.sin(this.heading) * H * 0.5, r: Math.max(R, H * 0.5) };
  }

  private flash() {
    if (this.cooldown > 0) return;
    this.alarm = ALARM_TIME;
    this.cooldown = ALARM_COOLDOWN;
  }

  update(dt: number, w: World) {
    if (this.still) return;
    const slow = 1 - 0.65 * w.calm;
    const mood = w.mood ?? 0;
    const far = this.depth === 0;
    this.alarm = Math.max(0, this.alarm - dt);
    this.cooldown -= dt;
    this.boost = Math.max(0, this.boost - dt * 1.6);
    // while the assistant thinks, the jellies pulse faster (and glow brighter, see draw)
    this.phase += dt * (this.kind === 'comb' ? 1.2 : 3 * (far ? 0.7 : 1) * (1 + 0.9 * mood)) * slow;
    this.spin += dt * 0.35 * slow;
    this.retarget -= dt;
    if (this.retarget <= 0 || Math.hypot(this.target.x - this.x, this.target.y - this.y) < 50) this.pickTarget(w);
    let desired = Math.atan2(this.target.y - this.y, this.target.x - this.x);
    for (const o of this.others) {
      if (o === this) continue;
      const d = Math.hypot(o.x - this.x, o.y - this.y);
      if (d < (this.size + o.size) * 1.8) desired = Math.atan2(this.y - o.y, this.x - o.x);
    }
    const wall = wallPull(w, this.x, this.y, Math.cos(this.heading), Math.sin(this.heading), this.size * 3);
    if (wall.level > 0) desired = wall.angle;
    let diff = desired - this.heading;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    const rate = 0.7 * (1 + 2.5 * wall.level) * slow; // a slow, drifting turn
    this.heading += Math.max(-rate * dt, Math.min(rate * dt, diff));
    // the bell contracts → a push along the way it points; water drag slows it between strokes. The comb jelly
    // rows itself along steadily instead.
    const thrust = (this.kind === 'comb' ? 24 : 10 + 150 * stroke(this.phase)) * slow * (far ? 0.5 : 1);
    this.vx += Math.cos(this.heading) * thrust * dt;
    this.vy += Math.sin(this.heading) * thrust * dt;
    if (this.kind !== 'comb') this.vy += 6 * dt * slow; // a little heavier than water: it sinks between pulses
    const drag = Math.exp(-1.7 * dt);
    this.vx *= drag;
    this.vy *= drag;
    // a soft wall: it drifts on after a pulse, so near an edge the water pushes it back (the bell stays in view)
    const m = this.size * 0.5;
    if (this.x < m) this.vx += (m - this.x) * 4 * dt;
    if (this.x > w.w - m) this.vx -= (this.x - (w.w - m)) * 4 * dt;
    if (this.y < m) this.vy += (m - this.y) * 4 * dt;
    if (this.y > w.h - m) this.vy -= (this.y - (w.h - m)) * 4 * dt;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    if (far || w.still) return;
    // the burglar alarm: touched by the pointer, or reached by the ripple of a finished answer
    const c = this.center();
    if (w.pointer && Math.hypot(w.pointer.x - c.x, w.pointer.y - c.y) < c.r * 1.15) this.flash();
    const e = rippleAt(w, c.x, c.y, c.r);
    if (e && e.t !== this.heard) {
      this.heard = e.t;
      if (e.kind === 'done') this.flash();
      else this.boost = 1;
    }
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    const c = this.still ? 0 : stroke(this.phase);
    const lagged = this.still ? 0 : stroke(this.phase - 0.75); // the tentacles follow a moment later
    const [R, H] = this.bell(c);
    const far = this.depth === 0;
    const hx = Math.cos(this.heading);
    const hy = Math.sin(this.heading);
    const cx = this.x + hx * H * 0.5;
    const cy = this.y + hy * H * 0.5;
    ctx.save();
    if (far) ctx.globalAlpha *= 0.42;
    // the glow, behind the tiles: brighter on each stroke, while the assistant thinks, and when a ripple passes
    const mood = w.mood ?? 0;
    const g = (far ? 0.1 : 0.15) + 0.12 * c + 0.07 * mood + 0.22 * this.boost;
    glow(ctx, cx, cy, Math.max(R, H) * (this.kind === 'comb' ? 2.2 : 1.9), this.spec.glow, g);
    const look = this.spec.look;
    // the tiles travel with the jelly (see CellGrid): the whole jelly moves as one piece, each tile keeping its look
    const grid = new CellGrid(w, look.ramps.length, { x: this.x, y: this.y });
    this.grid = grid;
    const dc = devCell(w);
    const noiseAt = (wx: number, wy: number) => {
      const { gx, gy } = grid.at(wx, wy);
      return hash2(gx * 3 + this.seed * 131, gy * 5);
    };
    // local frame: x across the bell, y backwards (negative = the dome, pointing the way it swims)
    const add = (lx: number, ly: number, shade: number, tone: number, weight: number) => {
      const wx = this.x - hy * lx - hx * ly;
      const wy = this.y + hx * lx - hy * ly;
      grid.add(wx, wy, shade, tone, noiseAt(wx, wy), weight);
    };
    // the bell, rasterised from the screen side: each tile near it is sampled at 3×3 points, each turned into the
    // bell's own frame and tested against its outline, so a tile's coverage is exact at any angle and the bell keeps
    // its shape as it turns (splatting a turned lattice instead fills tiles unevenly)
    const reach = Math.hypot(R, H) + CELL;
    const g0x = Math.floor(((this.x - reach) * w.dpr - grid.ox) / dc);
    const g1x = Math.floor(((this.x + reach) * w.dpr - grid.ox) / dc);
    const g0y = Math.floor(((this.y - reach) * w.dpr - grid.oy) / dc);
    const g1y = Math.floor(((this.y + reach) * w.dpr - grid.oy) / dc);
    const weight = (look.fill ?? FULL) / FULL; // nine samples per tile; a fully covered tile counts as full
    for (let gx = g0x; gx <= g1x; gx++) {
      for (let gy = g0y; gy <= g1y; gy++) {
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) {
            const wx = (grid.ox + (gx + (i + 0.5) / 3) * dc) / w.dpr;
            const wy = (grid.oy + (gy + (j + 0.5) / 3) * dc) / w.dpr;
            const dx = wx - this.x;
            const dy = wy - this.y;
            const lx = -hy * dx + hx * dy; // the inverse of add()'s turn
            const ly = -hx * dx - hy * dy;
            const v = this.bellAt(lx, ly, R, H);
            if (v) grid.add(wx, wy, v[0], v[1], noiseAt(wx, wy), weight);
          }
        }
      }
    }
    this.appendages(add, R, H, lagged);
    if (far) this.distant(ctx, w, grid);
    else drawCells(ctx, w, grid, look, this.still ? undefined : this.shown);
    if (this.kind === 'comb') this.combRows(ctx, w, R, H, far);
    if (this.alarm > 0 && !w.still) this.alarmRing(ctx, w, cx, cy, Math.max(R, H * 0.6));
    ctx.restore();
  }

  /** A far jelly is a dim light, not a body: its bell as faint characters in its glow colour, its tentacles as
   *  dots (solid tiles that small and that far away read as bricks). */
  private distant(ctx: CanvasRenderingContext2D, w: World, grid: CellGrid) {
    ctx.save();
    const dc = glyphMode(ctx, w, 600);
    const full = this.spec.look.fill ?? FULL;
    for (const c of grid.cells.values()) {
      const density = c.n / full;
      if (density < 0.2) continue;
      const bell = density >= 0.45;
      const r = hash2(c.gx, c.gy);
      ctx.fillStyle = rgba(this.spec.glow, bell ? 0.85 : 0.5);
      ctx.fillText(
        bell ? (r < 0.4 ? ':' : r < 0.75 ? '*' : '+') : r < 0.5 ? '.' : "'",
        grid.ox + c.gx * dc + Math.floor(dc / 2),
        grid.oy + c.gy * dc + Math.floor(dc / 2) + 1,
      );
    }
    ctx.restore();
  }

  /** The bell's outline and shading at (lx across, ly back), or null outside it: [shade, tone]. */
  private bellAt(lx: number, ly: number, R: number, H: number): readonly [number, number] | null {
    if (ly < -H || ly > 0) return null;
    const t = ly / H; // -1 at the top of the dome, 0 at the rim
    switch (this.kind) {
      case 'moon': {
        const half = R * Math.max(0, 1 - t * t) ** 0.4; // a broad, rounded saucer
        if (Math.abs(lx) > half) return null;
        if (ly > -Math.max(H * 0.16, CELL * 0.8)) return [0.45, 2]; // the fringed rim
        // two of the four horseshoe gonads show through the clear bell
        for (const side of [-1, 1]) {
          const d = Math.hypot(lx - side * R * 0.32, (ly + H * 0.45) * 1.3);
          if (Math.abs(d - R * 0.15) < R * 0.075) return [0.72, 1];
        }
        return [0.08 + 0.3 * Math.abs(lx / (half + 1e-6)), 0];
      }
      case 'atolla': {
        const half = R * Math.max(0, 1 - t * t) ** 0.4;
        if (Math.abs(lx) > half) return null;
        if (ly > -H * 0.18 && Math.cos((lx / R) * Math.PI * 5) < -0.55) return null; // the scalloped rim (lappets)
        if (t > -0.52 && t < -0.34) return [0.85, 1]; // the dark ring groove
        if (ly > -Math.max(H * 0.18, CELL)) return [0.55, 0];
        return [0.3 + 0.45 * Math.abs(lx / (half + 1e-6)), 0];
      }
      case 'comb': {
        const ry = H / 2;
        const e = (lx / R) ** 2 + ((ly + ry) / ry) ** 2; // a clear egg, its long axis the way it swims
        return e > 1 ? null : [0.1 + 0.3 * Math.sqrt(e), 0];
      }
      default: {
        const half = R * Math.sqrt(Math.max(0, 1 - t * t));
        if (Math.abs(lx) > half) return null;
        if (ly > -Math.max(H * 0.2, CELL)) return [0.6, 1]; // the rim: at least a tile deep, so it doesn't flicker
        const s = Math.max(-1, Math.min(1, lx / (half + 1e-6)));
        if (Math.sin(Math.acos(s) * 7) > 0.5 && t > -0.85) return [0.55, 1]; // the sea nettle's radial stripes
        return [0.15 + 0.5 * Math.abs(s), 0];
      }
    }
  }

  /** Tentacles and arms, as lines: a light sample every 2 px (so every tile a line crosses is touched, and a character
   *  there stays put rather than blinking as the line sways between sparse points). */
  private appendages(
    add: (lx: number, ly: number, shade: number, tone: number, weight: number) => void,
    R: number,
    H: number,
    lagged: number,
  ) {
    const s = this.size;
    const p = this.phase;
    const line = (0.4 * 2) / (CELL * 1.1); // weight per sample: light, so crossing lines stay line characters
    const bunch = 1 - 0.28 * lagged; // the tentacles bunch up as the bell contracts, then stream out
    const spread = 1 - 0.3 * lagged;
    if (this.kind === 'comb') {
      // two long tentacles from the sides, trailing behind, with fine side branches
      const ry = H / 2;
      for (const side of [-1, 1]) {
        const len = s * 3.4;
        for (let d = 0; d <= len; d += 2) {
          const sway = Math.sin(p - d / 18 + side) * (2 + d * 0.1);
          const lx = side * (R * 0.85 + d * 0.12) + sway;
          const ly = -ry + d;
          add(lx, ly, 0.35, 1, line);
          if (d > 8 && d % 8 === 0) for (let b = 2; b <= 6; b += 2) add(lx + side * b, ly + b * 0.4, 0.3, 1, line);
        }
      }
      return;
    }
    if (this.kind === 'moon') {
      const n = 16;
      for (let k = 0; k < n; k++) {
        const x0 = (-R + (2 * R * k) / (n - 1)) * 0.96;
        const len = s * (0.32 + 0.18 * hash2(k, this.seed)) * bunch;
        for (let d = CELL * 0.6; d <= len; d += 2) add(x0 + Math.sin(p - d / 9 + k) * (1 + d * 0.1), d, 0.3, 2, line);
      }
      for (const side of [-1, -0.35, 0.35, 1]) {
        for (let d = CELL * 0.6; d <= s * 0.85; d += 2) add(side * R * 0.16 + Math.sin(p * 0.8 - d / 10 + side * 2) * 3, d, 0.5, 2, line);
      }
      return;
    }
    if (this.kind === 'atolla') {
      const n = 12;
      for (let k = 0; k < n; k++) {
        const x0 = (-R + (2 * R * k) / (n - 1)) * 0.92;
        for (let d = CELL * 0.5; d <= s * 0.34 * bunch; d += 2) add(x0 + Math.sin(p - d / 8 + k) * 1.5, d, 0.3, 2, line);
      }
      // the one long tentacle, trailing far behind and swaying wide
      for (let d = CELL * 0.5; d <= s * 4 * bunch; d += 2) add(R * 0.3 + Math.sin(p * 0.6 - d / 22) * (3 + d * 0.16), d, 0.35, 2, line);
      return;
    }
    // sea nettle: long thin tentacles from the rim, and two ribbon-like oral arms (two strands each) in the middle
    const n = 6;
    for (let k = 0; k < n; k++) {
      const x0 = (-R * 0.95 + (1.9 * R * k) / (n - 1)) * spread;
      const len = s * (2.8 + (0.8 * ((k * 37) % 5)) / 5) * bunch;
      for (let d = CELL; d <= len; d += 2) {
        const lag = Math.sin(p - d / 16 + k * 1.7) * (2 + d * 0.12);
        add(x0 * (1 + d / (len * 6)) + lag, d, 0.3, 2, (0.4 * 2) / (CELL * 1.1));
      }
    }
    for (const side of [-1, 1]) {
      for (const strand of [0, 4]) {
        for (let d = CELL * 0.8; d <= s * 2.1 * bunch; d += 2) {
          add(side * (R * 0.18 + strand) + Math.sin(p * 0.8 - d / 14 + side) * (3 + d * 0.06), d, 0.5, 1, (0.4 * 2) / (CELL * 0.9));
        }
      }
    }
  }

  /** The comb jelly's eight rows of combs (the four facing us show): rainbow light travelling along each row. */
  private combRows(ctx: CanvasRenderingContext2D, w: World, R: number, H: number, far: boolean) {
    const ry = H / 2;
    const hx = Math.cos(this.heading);
    const hy = Math.sin(this.heading);
    ctx.save();
    const dc = glyphMode(ctx, w, 600);
    const gap = Math.max(1, Math.round(w.dpr));
    const seen = new Set<number>();
    for (let k = 0; k < 8; k++) {
      const theta = (k * Math.PI) / 4 + this.spin;
      const front = Math.cos(theta);
      if (front < 0.1) continue;
      for (let u = 0.12; u <= 0.88; u += 0.04) {
        const ly = -H * u;
        const half = R * Math.sqrt(Math.max(0, 1 - ((ly + ry) / ry) ** 2));
        const lx = half * Math.sin(theta);
        const wx = this.x - hy * lx - hx * ly;
        const wy = this.y + hx * lx - hy * ly;
        const { gx, gy } = this.grid ? this.grid.at(wx, wy) : { gx: Math.floor((wx * w.dpr) / dc), gy: Math.floor((wy * w.dpr) / dc) };
        const ox = this.grid?.ox ?? 0;
        const oy = this.grid?.oy ?? 0;
        const key = (gy + 64) * 4096 + (gx + 64);
        if (seen.has(key)) continue;
        seen.add(key);
        const hue = (w.t * 140 + u * 260 + k * 45) % 360;
        const a = (0.35 + 0.65 * front) * (far ? 0.6 : 1);
        ctx.fillStyle = `hsla(${hue.toFixed(0)},90%,62%,${(0.3 * a).toFixed(2)})`;
        ctx.fillRect(ox + gx * dc, oy + gy * dc, dc - gap, dc - gap);
        ctx.fillStyle = `hsla(${hue.toFixed(0)},95%,78%,${a.toFixed(2)})`;
        ctx.fillText(':', ox + gx * dc + Math.floor((dc - gap) / 2), oy + gy * dc + Math.floor((dc - gap) / 2) + 1);
      }
    }
    ctx.restore();
  }

  /** The burglar alarm: a ring of blue light running round the bell (bright head, fading tail), and a blue glow. */
  private alarmRing(ctx: CanvasRenderingContext2D, w: World, cx: number, cy: number, r: number) {
    const age = ALARM_TIME - this.alarm;
    const env = Math.min(1, age * 6) * Math.min(1, this.alarm / 0.6);
    glow(ctx, cx, cy, r * 2.6, ALARM_COLOR, 0.28 * env);
    ctx.save();
    const dc = glyphMode(ctx, w, 700);
    const rr = r * 1.18 + 4;
    const n = Math.max(10, Math.round((2 * Math.PI * rr) / (CELL * 0.9)));
    const head = age * 7; // radians: about a turn a second
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const gx = Math.floor(((cx + Math.cos(a) * rr) * w.dpr) / dc);
      const gy = Math.floor(((cy + Math.sin(a) * rr) * w.dpr) / dc);
      const key = (gy + 64) * 4096 + (gx + 64);
      if (seen.has(key)) continue;
      seen.add(key);
      const lead = Math.max(0, Math.cos(a - head)) ** 3;
      const b = 0.18 + 0.82 * lead;
      ctx.fillStyle = rgba(ALARM_COLOR, env * b);
      ctx.fillText(lead > 0.6 ? '*' : lead > 0.15 ? 'o' : '.', gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
    }
    ctx.restore();
  }
}
