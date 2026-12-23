// ASCII-mosaic creatures: silhouettes rasterised every frame onto a grid of tiles, each with a character,
// drawn on whole device pixels so they stay crisp at any display scale. Original shapes, in code.
//
// The look: each tile is quantised to a few steps of a colour ramp (white → grey → near-black for sharks),
// with strong tile-to-tile dither that is attached to the body (so the texture travels with the animal), a
// character that contrasts with its tile, rare muted accent tiles, and bare characters along the edges.
// Depth: a far "ghost" animal drawn only with dashes, a fast school of tiny fish, bubbles, drifting dashes.
//
// Swimmers (sharks, koi, whales) are a spine that follows its own trail: the head steers toward wandering
// targets, body points sit at fixed distances back along the trail, so the body bends through each curve; a
// travelling wave adds the tail sweep. The head's path never curves tighter than the body allows (see STEER),
// so a turning body never folds onto itself. Side-view animals roll instead of turning belly-up.
// Jellyfish swim bell first in any direction: each pulse pushes them on, drag slows them between pulses, and
// the tentacles trail behind with a lag. The bell is rasterised from the screen side, so it keeps its shape.
import { type Actor, between, MONO, pick, type Scene, type World } from './engine';

const CELL = 11; // CSS px per tile (device size = round(CELL * dpr))
const LIGHT_GLYPHS = ['t', ';', ':', '%', 'X', 'S', 'x', '+'];
const DARK_GLYPHS = ['%', 'S', 'X', '8', '#', '@', '$', '&'];
const EDGE_GLYPHS = ['.', ',', "'", ';', '`', '.'];
type RGB = readonly [number, number, number];
type Ramp = readonly RGB[]; // light → dark

interface Sample {
  x: number; // along the body (0 = head)
  y: number; // across the body
  shade: number; // 0 light .. 1 dark
  tone: number; // index into the creature's ramps
  noise: number; // 0..1, fixed per body tile: the dither travels with the animal
}

interface Cell {
  gx: number;
  gy: number;
  n: number;
  shade: number;
  noise: number;
  tones: number[]; // sample counts per tone
}

const STEP = CELL / 3; // body sampling pitch: 3×3 samples per tile, so tile coverage is measured finely
const FULL = 9 * 0.92; // samples in a fully covered tile (a little under 9: lattice phase varies)

const devCell = (w: World) => Math.max(5, Math.round(CELL * w.dpr));

/** Accumulate world-space points (CSS px) into device-pixel grid cells. */
class CellGrid {
  cells = new Map<number, Cell>();
  constructor(
    private w: World,
    private nTones: number,
  ) {}
  /** weight: how much this sample counts toward the tile's coverage (1 = one lattice sample). */
  add(px: number, py: number, shade: number, tone: number, noise: number, weight = 1) {
    const dc = devCell(this.w);
    const gx = Math.floor((px * this.w.dpr) / dc);
    const gy = Math.floor((py * this.w.dpr) / dc);
    if (gx < -1 || gy < -1 || gx * dc > this.w.w * this.w.dpr + dc || gy * dc > this.w.h * this.w.dpr + dc) return;
    const key = (gy + 64) * 4096 + (gx + 64);
    let c = this.cells.get(key);
    if (!c) {
      c = { gx, gy, n: 0, shade: 0, noise, tones: new Array(this.nTones).fill(0) };
      this.cells.set(key, c);
    }
    c.n += weight;
    c.shade += shade * weight;
    c.tones[tone] = (c.tones[tone] ?? 0) + weight;
  }
}

/** Deterministic 0..1 for a pair of integers. */
function hash2(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

interface Look {
  ramps: Ramp[]; // one per tone
  ink: { dark: RGB; light: RGB }; // characters on light / dark tiles
  edge: RGB; // bare characters on the sparse edge cells
  edgeGlyphs?: string[]; // which characters (default: dots, colons, o, x)
  dither: number; // tile-to-tile variation (0..1)
  accents?: Ramp[]; // rare tinted tiles
  accentRate?: number;
  inkAccents?: RGB[]; // coloured characters on grey tiles (more common than tinted tiles)
  inkAccentRate?: number;
  fill?: number; // samples per tile for full density
  ghost?: number; // draw only sparse dashes at this opacity (a far animal)
  softEdge?: number; // density below which a cell is a pale see-through tile (default 0.22); bare characters below that
  dark?: boolean; // on a dark backdrop: soft edges glow faintly in the animal's colour
}

const pickFrom = <T,>(xs: readonly T[], r: number) => xs[Math.min(xs.length - 1, Math.floor(r * xs.length))]!;
const lum = (c: RGB) => (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
const rgba = (c: RGB, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(2)})`;

/** Draw the cells crisply in device pixels: quantised tile + contrasting character, or a bare character. */
function drawCells(ctx: CanvasRenderingContext2D, w: World, grid: CellGrid, look: Look) {
  const dc = devCell(w);
  const gap = Math.max(1, Math.round(w.dpr)); // ≈1 CSS px of paper between tiles
  const full = look.fill ?? FULL;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // device pixels: whole-pixel tiles, no blur
  ctx.font = `500 ${Math.max(6, Math.round(dc * 0.74))}px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const c of grid.cells.values()) {
    const density = Math.min(1, c.n / full);
    const x = c.gx * dc;
    const y = c.gy * dc;
    const cx = x + Math.floor((dc - gap) / 2);
    const cy = y + Math.floor((dc - gap) / 2) + 1;
    const r1 = hash2(c.gx, c.gy); // per screen tile: which character
    if (look.ghost) {
      if (r1 > 0.36 || density < 0.5) continue; // a far animal: sparse dashes centred in the cells
      ctx.fillStyle = rgba(look.edge, look.ghost);
      ctx.fillText('-', cx, cy);
      continue;
    }
    const r2 = hash2(Math.floor(c.noise * 1e6), 7); // per body tile: accents travel with the animal
    let tone = 0;
    for (let i = 1; i < c.tones.length; i++) if ((c.tones[i] ?? 0) > (c.tones[tone] ?? 0)) tone = i;
    if (density >= 0.5) {
      // inside the body a tile is never paper-pale (that reads as a hole); pale tiles belong to the soft edge
      const level = Math.max(0.16, Math.min(0.999, c.shade / c.n + (c.noise - 0.5) * look.dither));
      const tinted = look.accents && r2 < (look.accentRate ?? 0.03);
      const ramp = tinted ? pickFrom(look.accents!, hash2(Math.floor(c.noise * 1e6), 11)) : (look.ramps[tone] ?? look.ramps[0]!);
      const fill = ramp[Math.floor(level * ramp.length)]!;
      ctx.fillStyle = rgba(fill, 0.95);
      ctx.fillRect(x, y, dc - gap, dc - gap);
      const dark = lum(fill) < 0.55;
      const inkAccent = look.inkAccents && !tinted && r2 > 1 - (look.inkAccentRate ?? 0.08);
      ctx.fillStyle = inkAccent
        ? rgba(pickFrom(look.inkAccents!, hash2(Math.floor(c.noise * 1e6), 13)), 0.95)
        : rgba(dark ? look.ink.light : look.ink.dark, dark ? 0.92 : 0.8);
      ctx.fillText(pickFrom(dark ? DARK_GLYPHS : LIGHT_GLYPHS, r1), cx, cy);
    } else if (density >= (look.softEdge ?? 0.22)) {
      // the soft edge: a pale, see-through tile in the animal's own colour, with a faint character
      const ramp = look.ramps[tone] ?? look.ramps[0]!;
      ctx.fillStyle = rgba(ramp[look.dark ? Math.floor(ramp.length / 2) : 0]!, look.dark ? 0.3 : 0.6);
      ctx.fillRect(x, y, dc - gap, dc - gap);
      ctx.fillStyle = rgba(look.dark ? look.ink.light : look.ink.dark, look.dark ? 0.45 : 0.3);
      ctx.fillText(pickFrom(LIGHT_GLYPHS, r1), cx, cy);
    } else {
      ctx.fillStyle = rgba(look.edge, 0.55);
      ctx.fillText(pickFrom(look.edgeGlyphs ?? EDGE_GLYPHS, r1), cx, cy);
    }
  }
  ctx.restore();
}

/** Flat paper + a faint, fine grid. Like the reference: about 8 CSS px apart (finer than the tiles, so it reads
 *  as texture rather than boxes) and only ~4% darker than the paper at 2× (thinner lines on lower-density
 *  screens are drawn lighter, so they look the same). The art is what draws the eye, not the grid. */
function gridBackdrop(ctx: CanvasRenderingContext2D, w: World, paper: string, line: RGB, strength = 0.045) {
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, w.w, w.h);
  const pitch = Math.max(4, Math.round(8 * w.dpr));
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.strokeStyle = rgba(line, strength * Math.min(1, w.dpr / 2));
  ctx.lineWidth = 1;
  ctx.beginPath();
  const W = Math.ceil(w.w * w.dpr);
  const H = Math.ceil(w.h * w.dpr);
  for (let x = 0; x <= W; x += pitch) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, H);
  }
  for (let y = 0; y <= H; y += pitch) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(W, y + 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

/** Turning back at the edges: look ahead; if that point is beyond the panel, turn away from that edge (the
 *  heading reflected off it, like a fish turning along a glass wall), harder the further out. So an animal may poke
 *  past an edge, but never leaves the page entirely. (Turning toward the centre instead would send every animal at
 *  the edges toward the same spot, into each other.) */
function wallPull(w: World, x: number, y: number, cos: number, sin: number, ahead: number): { level: number; angle: number } {
  const px = x + cos * ahead;
  const py = y + sin * ahead;
  const out = Math.max(-px, px - w.w, -py, py - w.h, 0);
  const already = Math.max(-x, x - w.w, -y, y - w.h, 0);
  if (out === 0 && already === 0) return { level: 0, angle: 0 };
  // already out (rare: it was dodging): straight back in, toward the middle
  if (already > 0) return { level: 1, angle: Math.atan2(w.h / 2 - y, w.w / 2 - x) };
  // reflect the heading off whichever edges it's heading through
  let dx = cos;
  let dy = sin;
  if (px < 0 && dx < 0) dx = -dx;
  if (px > w.w && dx > 0) dx = -dx;
  if (py < 0 && dy < 0) dy = -dy;
  if (py > w.h && dy > 0) dy = -dy;
  const level = Math.min(1, out / ahead);
  return { level, angle: Math.atan2(dy, dx) };
}

function inTriangle(px: number, py: number, a: number[], b: number[], c: number[]): boolean {
  const s = (p1: number[], p2: number[], x: number, y: number) =>
    (x - p2[0]!) * (p1[1]! - p2[1]!) - (p1[0]! - p2[0]!) * (y - p2[1]!);
  const d1 = s(a, b, px, py);
  const d2 = s(b, c, px, py);
  const d3 = s(c, a, px, py);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

/** Sample a shape on a fine lattice (3 samples per tile edge). `at` returns [shade, tone] or null if outside. */
function lattice(
  seed: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  at: (x: number, y: number) => [number, number] | null,
  step = STEP,
) {
  const out: Sample[] = [];
  for (let x = x0; x <= x1; x += step) {
    for (let y = y0; y <= y1; y += step) {
      const v = at(x, y);
      if (!v) continue;
      const noise = hash2(Math.floor(x / CELL) + seed * 131, Math.floor(y / CELL) + seed * 71);
      out.push({ x, y, shade: Math.max(0, Math.min(1, v[0])), tone: v[1], noise });
    }
  }
  return out;
}

// ================================================================ swimmers (shark, koi, whale)
interface SwimmerSpec {
  length: number; // body length L (CSS px)
  samples: Sample[]; // in the body frame: x 0..~1.1L from the head, y across
  speed: [number, number];
  turnRadius: number; // px: long, graceful arcs
  wave: { amp: number; freq: number }; // tail sweep (amp in px at the tail)
  sideView: boolean; // roll rather than turn belly-up
  look: Look;
  bubbles?: RGB; // now and then a few bubbles appear ahead of the head
  wake?: { colors: RGB[]; width: number }; // grid dots left in the cells the tail just crossed, fading out
  halfWidth: number; // body half-width (px): how much room it needs when passing others
  reach?: number; // how far the shape extends behind the head, in body lengths (default 1.15)
}

const WAKE_LIFE = 1.2; // seconds a wake dot stays

/** Steering: each step a swimmer tries headings within ±120° of its own, each at three paces (slower, the same,
 *  faster). It follows each along the path it can really swim (turning as tightly as it may, then straight) and
 *  scores it: clear of the others a few seconds ahead (its head into their bodies, and their heads into its body),
 *  inside the panel (a head may poke out by `margin`), close to its goal, a gentle turn, an even pace. It takes
 *  the best. Tuned by simulation (see tests/themes.test.ts). */
export const STEER = {
  candidates: 8, // per side, 15° apart (17 in all)
  ahead: [0.2, 0.45, 0.75, 1.1], // edge checks: path points, in own body lengths (along the arc it can actually swim)
  beyond: [3.5, 5], // further edge checks (× the tightest turn radius): a way back in past the end of a turn
  times: [
    [0.5, 1],
    [1.2, 0.8],
    [2, 0.55],
    [3, 0.3],
  ] as [number, number][], // checks against the others: [seconds ahead, weight]; nearer trouble matters more
  paces: [1, 0.5, 1.35], // it may also slow down and let another pass, or speed up to clear the way
  wSlow: 4, // weight: per unit of pace changed
  farOut: 2, // how steeply the edge cost grows past the poke-out
  wBody: 0.6, // weight of another's head reaching our body (vs. ours reaching theirs)
  clearance: 2.0, // × the two half-widths, + one tile
  margin: 0.22, // how far a head may poke past an edge, × body length
  wPath: 30, // weight: too close to another
  wWall: 6, // weight: beyond the edge (+ margin)
  wGoal: 12, // weight: per radian away from the goal
  wTurn: 3, // weight: per radian of turn
  gain: 4.5, // how much tighter it turns when the way straight ahead is blocked (down to the tightest turn)
  tightest: 0.38, // the tightest turn radius, × the body's full length: a body never folds onto itself
  // with the head already off the page it may turn tighter, × body length: a U-turn's arc is then shorter than the
  // body, so part of it always stays on the page; the tighter bend is where the head is, off the page, unseen
  atEdge: 0.3,
};
// Simulated (400×760 panel, 3 sets of 8 seeds × 4 min): bodies touching on screen 66% of the time with no steering
// → 1–2% (sharks), ~1% (koi, whales); in view 99%+; partly past an edge 1–6% of the time; never wholly off the page;
// on the page no body comes within 2.5 half-widths of itself.

/** The three sharks' sizes (× the panel-based length). */
export const SHARK_SIZES = [0.58, 0.49, 0.42];

interface Bubble {
  x: number;
  y: number;
  age: number;
  life: number;
  ch: string;
}

class Swimmer implements Actor {
  private trail: { x: number; y: number }[] = [];
  private angle: number;
  private x: number;
  private y: number;
  private side = 1;
  private facing = 1;
  private target = { x: 0, y: 0 };
  private retarget = 0;
  private readonly speed: number;
  private readonly minRadius: number;
  private pace = 1; // braking when blocked (eased)
  private readonly phase: number;
  private readonly still: boolean;
  private bubbles: Bubble[] = [];
  private nextBubble: number;
  private wake = new Map<number, { gx: number; gy: number; t: number; c: RGB }>();
  /** The animals this one keeps clear of (set by the scene; they share one array). */
  pod: Swimmer[] | null = null;
  vx = 0;
  vy = 0;
  /** Points along the body, head to tail (updated every step): what others steer around. */
  spine: { x: number; y: number }[] = [];
  get halfWidth() {
    return this.spec.halfWidth;
  }

  /** Body length (px), for tests. */
  get length() {
    return this.spec.length;
  }

  /** Head position, for tests. */
  get head() {
    return { x: this.x, y: this.y };
  }

  /** pose: fixed position/heading and no tail wave (the preview tool uses it to judge a silhouette). */
  constructor(
    w: World,
    private spec: SwimmerSpec,
    pose?: { x: number; y: number; angle: number },
  ) {
    this.still = !!pose;
    this.speed = between(w.rand, spec.speed[0], spec.speed[1]);
    this.minRadius = STEER.tightest * spec.length * (spec.reach ?? 1.15);
    this.phase = w.rand() * 6.28;
    this.nextBubble = between(w.rand, 1, 5);
    this.x = pose?.x ?? between(w.rand, w.w * 0.1, w.w * 0.9);
    this.y = pose?.y ?? between(w.rand, w.h * 0.1, w.h * 0.9);
    this.angle = pose?.angle ?? w.rand() * Math.PI * 2;
    this.side = !spec.sideView || Math.cos(this.angle) >= 0 ? 1 : -1; // start upright (no roll at the start)
    this.facing = this.side;
    for (let d = spec.length * ((spec.reach ?? 1.15) + 0.1); d >= 0; d -= 2) {
      this.trail.push({ x: this.x - Math.cos(this.angle) * d, y: this.y - Math.sin(this.angle) * d });
    }
    this.pickTarget(w);
    this.updateSpine();
  }

  private pickTarget(w: World) {
    // targets stay inside the panel; the body's length and the turn's arc still carry it past the edges now and then
    this.target = { x: between(w.rand, w.w * 0.15, w.w * 0.85), y: between(w.rand, w.h * 0.1, w.h * 0.9) };
    this.retarget = between(w.rand, 5, 10);
  }

  update(dt: number, w: World) {
    if (this.still) return;
    const slow = 1 - 0.65 * w.calm; // calm: slower while you read
    this.retarget -= dt;
    const dx = this.target.x - this.x;
    const dy = this.target.y - this.y;
    if (this.retarget <= 0 || dx * dx + dy * dy < 70 * 70) this.pickTarget(w);
    // pick the best heading: clear of the others and the edges, near the goal (see STEER)
    const steer = this.steer(w, Math.atan2(dy, dx));
    this.pace += (steer.pace - this.pace) * Math.min(1, dt * 2.5); // eased: no sudden stops
    const speed = this.speed * slow * this.pace;
    let diff = steer.angle - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    // the radius is in space, not time, so it's the same at any speed; never tighter than the body allows (the body
    // follows the head's path, so a tighter curve would fold it onto itself)
    const radius = this.outside(w)
      ? this.spec.length * STEER.atEdge
      : Math.max(this.minRadius, this.spec.turnRadius / (1 + STEER.gain * steer.danger));
    const rate = speed / radius;
    this.angle += Math.max(-rate * dt, Math.min(rate * dt, diff));
    if (this.spec.sideView) {
      // roll over only on a clear change of direction (hysteresis): swimming nearly straight up or down,
      // small wiggles left and right would otherwise keep the body mid-roll, edge-on and paper-thin
      const c = Math.cos(this.angle);
      if (c > 0.35) this.facing = 1;
      else if (c < -0.35) this.facing = -1;
      this.side += (this.facing - this.side) * Math.min(1, dt * 1.6);
    }
    this.vx = Math.cos(this.angle) * speed;
    this.vy = Math.sin(this.angle) * speed;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    const last = this.trail[this.trail.length - 1]!;
    if (Math.hypot(this.x - last.x, this.y - last.y) > 1.5) this.trail.push({ x: this.x, y: this.y });
    let length = 0;
    for (let i = this.trail.length - 1; i > 0; i--) {
      length += Math.hypot(this.trail[i]!.x - this.trail[i - 1]!.x, this.trail[i]!.y - this.trail[i - 1]!.y);
      if (length > this.spec.length * ((this.spec.reach ?? 1.15) + 0.05)) {
        this.trail.splice(0, i - 1);
        break;
      }
    }
    this.updateSpine();
    if (this.spec.bubbles) {
      this.nextBubble -= dt;
      if (this.nextBubble <= 0) {
        this.nextBubble = between(w.rand, 3, 8);
        const n = 3 + Math.floor(w.rand() * 3);
        const ahead = { x: Math.cos(this.angle), y: Math.sin(this.angle) };
        for (let i = 0; i < n; i++) {
          // a row of bubbles just ahead of the head, appearing one after another
          const d = 14 + i * CELL;
          this.bubbles.push({ x: this.x + ahead.x * d, y: this.y + ahead.y * d - 6, age: -i * 0.12, life: between(w.rand, 1.6, 2.4), ch: 'o' });
        }
      }
      for (const b of this.bubbles) {
        b.age += dt;
        if (b.age < 0) continue;
        b.y -= 7 * dt * slow;
      }
      this.bubbles = this.bubbles.filter((b) => b.age < b.life);
    }
  }

  private updateSpine() {
    const gap = this.spec.length / 7;
    const out: { x: number; y: number }[] = [{ x: this.x, y: this.y }];
    let acc = 0;
    let next = gap;
    for (let i = this.trail.length - 1; i > 0 && out.length < 8; i--) {
      const a = this.trail[i]!;
      const b = this.trail[i - 1]!;
      acc += Math.hypot(a.x - b.x, a.y - b.y);
      if (acc >= next) {
        out.push({ x: b.x, y: b.y });
        next += gap;
      }
    }
    this.spine = out;
  }

  private outside(w: World) {
    return this.x < 0 || this.x > w.w || this.y < 0 || this.y > w.h;
  }

  /** The best heading and pace now, and how blocked the way straight ahead is (0..1). */
  private steer(w: World, goal: number): { angle: number; pace: number; danger: number } {
    const L = this.spec.length;
    const margin = L * STEER.margin;
    const others = this.pod?.filter((o) => o !== this) ?? [];
    const R = this.outside(w) ? L * STEER.atEdge : this.minRadius;
    const a0 = this.angle;
    const v = this.speed * (1 - 0.65 * w.calm);
    /** Where the head would be after swimming d px: turning toward heading a as tightly as it can, then straight. */
    const along = (a: number, d: number) => {
      let turn = a - a0;
      turn = Math.atan2(Math.sin(turn), Math.cos(turn));
      const arc = Math.abs(turn) * R;
      const sg = Math.sign(turn) || 1;
      const s = Math.min(d, arc);
      const th = a0 + (sg * s) / R;
      let px = this.x + (R / sg) * (Math.sin(th) - Math.sin(a0));
      let py = this.y - (R / sg) * (Math.cos(th) - Math.cos(a0));
      if (d > arc) {
        px += Math.cos(a) * (d - arc);
        py += Math.sin(a) * (d - arc);
      }
      return [px, py] as const;
    };
    // past the allowed poke-out: the cost grows with the square, so swinging far out costs far more than a near miss
    const beyondEdge = (p: readonly [number, number]) => {
      const e = Math.max(-margin - p[0], p[0] - w.w - margin, -margin - p[1], p[1] - w.h - margin, 0) / L;
      return e + STEER.farOut * e * e;
    };
    // the edges don't move: judged by distance along the path; further on too, past where a full turn would end, so
    // a way back in counts even when the first stretch of the turn still swings outward (a corner has a way out)
    const walls = (a: number) => {
      let out = 0;
      for (const k of STEER.ahead) out += beyondEdge(along(a, Math.max(30, L * k)));
      for (const k of STEER.beyond) out += 0.5 * beyondEdge(along(a, R * k));
      return out;
    };
    // the others do move: judged in time, at this pace (slowing down lets one cross ahead, speeding up clears the
    // way for one heading at our side). Both ways: our head into their bodies, and their heads into ours.
    const gapK = L / 7; // spine spacing
    // a slow, long animal looks further ahead in time (the horizon covers about a body length or more)
    const horizon = Math.max(1, Math.min(2.5, L / ((this.speed || 1) * 2.7)));
    const body: [number, number][] = []; // our body at time T (reused)
    const crowd = (a: number, pace: number) => {
      if (!others.length) return 0;
      let blocked = 0;
      for (const [t, weight] of STEER.times) {
        const T = t * horizon;
        const D = v * pace * T; // how far our head will have swum
        const [px, py] = along(a, D);
        // our body then: it follows the head's path, the new part and the part already swum
        body.length = 0;
        for (let j = 1; j < this.spine.length; j++) {
          const back = j * gapK - D; // > 0: still on the path we've already swum
          if (back <= 0) {
            body.push(along(a, -back) as [number, number]);
            continue;
          }
          const f = Math.min(this.spine.length - 1, back / gapK);
          const i0 = Math.floor(f);
          const i1 = Math.min(this.spine.length - 1, i0 + 1);
          const k = f - i0;
          body.push([
            this.spine[i0]!.x + (this.spine[i1]!.x - this.spine[i0]!.x) * k,
            this.spine[i0]!.y + (this.spine[i1]!.y - this.spine[i0]!.y) * k,
          ]);
        }
        for (const o of others) {
          const clear = (this.spec.halfWidth + o.halfWidth) * STEER.clearance + CELL;
          const ox = o.vx * T;
          const oy = o.vy * T;
          // our head into their body
          for (const q of o.spine) {
            const gap = Math.hypot(px - q.x - ox, py - q.y - oy);
            if (gap < clear) blocked += ((clear - gap) / clear) * weight;
          }
          // their head (straight on) into our body
          const hx = o.spine[0]!.x + ox;
          const hy = o.spine[0]!.y + oy;
          for (const [bx, by] of body) {
            const gap = Math.hypot(hx - bx, hy - by);
            if (gap < clear) blocked += ((clear - gap) / clear) * weight * STEER.wBody;
          }
        }
      }
      return blocked;
    };
    // the head already past the allowed poke-out: turn back at full strength (never let it leave the page)
    const headOut = Math.max(-this.x, this.x - w.w, -this.y, this.y - w.h, 0);
    const danger = Math.min(1, crowd(a0, 1) * 0.8 + walls(a0) * 4 + Math.max(0, headOut / margin - 0.5));
    // the further out the head already is, the more getting back in outweighs everything else
    const wall = STEER.wWall * 10 * (1 + 30 * Math.max(0, headOut / margin - 0.3));
    let best = goal;
    let bestPace = 1;
    let bestScore = Infinity;
    for (let i = -STEER.candidates; i <= STEER.candidates; i++) {
      const a = a0 + i * (Math.PI / 12);
      const outside = walls(a);
      let off = Math.abs(a - goal) % (Math.PI * 2);
      if (off > Math.PI) off = Math.PI * 2 - off;
      const base = wall * outside + STEER.wGoal * off * 0.1 + STEER.wTurn * Math.abs(i) * (Math.PI / 12) * 0.1;
      for (const pace of STEER.paces) {
        const change = STEER.wSlow * Math.abs(1 - pace);
        if (base + change >= bestScore) continue;
        const score = base + change + STEER.wPath * crowd(a, pace);
        if (score < bestScore) {
          bestScore = score;
          best = a;
          bestPace = pace;
        }
      }
    }
    // if we had to swerve hard, make the goal one on this side, so it doesn't swing straight back
    if (danger > 0.3) {
      let off = Math.abs(best - goal) % (Math.PI * 2);
      if (off > Math.PI) off = Math.PI * 2 - off;
      if (off > Math.PI / 3) {
        let pickBest = this.target;
        let pickScore = -Infinity;
        for (let i = 0; i < 6; i++) {
          const c = { x: between(w.rand, w.w * 0.18, w.w * 0.82), y: between(w.rand, w.h * 0.12, w.h * 0.88) };
          const dd = Math.hypot(c.x - this.x, c.y - this.y) || 1;
          const sc = (Math.cos(best) * (c.x - this.x) + Math.sin(best) * (c.y - this.y)) / dd;
          if (sc > pickScore) {
            pickScore = sc;
            pickBest = c;
          }
        }
        this.target = pickBest;
        this.retarget = between(w.rand, 2.5, 4);
      }
    }
    return { angle: best, pace: bestPace, danger };
  }

  private frames() {
    const out: { px: number; py: number; nx: number; ny: number }[] = [];
    const want = Math.ceil((this.spec.length * (this.spec.reach ?? 1.15)) / 3) + 1;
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

  private fillGrid(grid: CellGrid, frames: { px: number; py: number; nx: number; ny: number }[], w: World) {
    const L = this.spec.length;
    for (const s of this.spec.samples) {
      const f = frames[Math.min(frames.length - 1, Math.round(s.x / 3))]!;
      const u = s.x / L;
      const wave = this.still ? 0 : Math.sin(w.t * this.spec.wave.freq + this.phase - u * 5) * this.spec.wave.amp * u * u;
      const lateral = s.y * this.side + wave;
      grid.add(f.px + f.nx * lateral, f.py + f.ny * lateral, s.shade, s.tone, s.noise);
    }
  }

  /** Dots in the cells the tail just swept through (under the body itself nothing is drawn). */
  private drawWake(ctx: CanvasRenderingContext2D, w: World, frames: { px: number; py: number; nx: number; ny: number }[], grid: CellGrid) {
    const wake = this.spec.wake!;
    const dc = devCell(w);
    if (!this.still) {
      for (let i = Math.floor(frames.length * 0.93); i < frames.length; i += 2) {
        const f = frames[i]!;
        for (let l = -wake.width; l <= wake.width; l += CELL * 0.8) {
          const gx = Math.floor(((f.px + f.nx * l) * w.dpr) / dc);
          const gy = Math.floor(((f.py + f.ny * l) * w.dpr) / dc);
          const key = (gy + 64) * 4096 + (gx + 64);
          if (this.wake.has(key) && w.t - this.wake.get(key)!.t < 0.2) continue;
          const h = hash2(gx, gy);
          if (hash2(gy * 3, gx * 7) > 0.7) continue; // sparse
          this.wake.set(key, { gx, gy, t: w.t, c: h < 0.35 ? pickFrom(wake.colors, hash2(gy, gx)) : [196, 196, 192] });
        }
      }
    }
    const size = Math.max(2, Math.round(dc * 0.3));
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (const [key, d] of this.wake) {
      const age = w.t - d.t;
      if (age > WAKE_LIFE) {
        this.wake.delete(key);
        continue;
      }
      if (age < 0.15 || grid.cells.has(key)) continue; // still under the body
      ctx.fillStyle = rgba(d.c, 0.9 * (1 - age / WAKE_LIFE));
      ctx.fillRect(d.gx * dc + Math.floor((dc - size) / 2), d.gy * dc + Math.floor((dc - size) / 2), size, size);
    }
    ctx.restore();
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    const frames = this.frames();
    if (frames.length < 2) return;
    const grid = new CellGrid(w, this.spec.look.ramps.length);
    this.fillGrid(grid, frames, w);
    if (this.spec.wake) this.drawWake(ctx, w, frames, grid);
    drawCells(ctx, w, grid, this.spec.look);
    if (this.bubbles.length && this.spec.bubbles) {
      const dc = devCell(w);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.font = `500 ${Math.round(dc * 0.74)}px ${MONO}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const b of this.bubbles) {
        if (b.age < 0) continue;
        const fade = Math.min(1, b.age * 4) * (1 - b.age / b.life);
        const gx = Math.floor((b.x * w.dpr) / dc);
        const gy = Math.floor((b.y * w.dpr) / dc);
        ctx.fillStyle = rgba(this.spec.bubbles, 0.85 * fade);
        ctx.fillText(b.ch, gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
      }
      ctx.restore();
    }
  }
}

// ---------------------------------------------------------------- sharks (seen from above)
// Seen from above a shark is symmetric: broad blunt head, pectoral fins out to both sides, a body tapering to a
// thin tail. No roll needed, so it never turns edge-on. Kinds differ in outline and markings; palettes differ.
export type SharkKind = 'reef' | 'hammerhead' | 'tiger' | 'thresher';
export const SHARK_KINDS: SharkKind[] = ['reef', 'hammerhead', 'tiger', 'thresher'];

export const SHARK_PALETTES: Ramp[] = [
  // warm taupe
  [
    [214, 211, 204],
    [192, 188, 180],
    [164, 160, 151],
    [130, 126, 117],
    [96, 92, 83],
    [62, 58, 50],
    [36, 33, 28],
  ],
  // cool lavender steel
  [
    [212, 212, 224],
    [188, 188, 204],
    [158, 158, 178],
    [124, 124, 148],
    [92, 92, 116],
    [62, 62, 84],
    [38, 38, 54],
  ],
  // neutral grey
  [
    [214, 214, 212],
    [190, 190, 188],
    [160, 160, 158],
    [126, 126, 124],
    [92, 92, 90],
    [60, 60, 58],
    [34, 34, 34],
  ],
  // blue slate
  [
    [206, 214, 222],
    [180, 190, 200],
    [148, 160, 174],
    [114, 126, 142],
    [82, 94, 110],
    [54, 64, 78],
    [32, 40, 50],
  ],
];

const SHARK_BASE: Omit<Look, 'ramps'> = {
  ink: { dark: [44, 40, 34], light: [250, 249, 246] },
  edge: [60, 58, 54],
  dither: 0.5,
  accents: [
    [
      [214, 176, 170],
      [184, 96, 84],
      [140, 70, 62],
    ],
    [
      [206, 196, 226],
      [150, 120, 196],
      [104, 80, 150],
    ],
  ],
  accentRate: 0.025,
  inkAccents: [
    [150, 104, 226], // purple
    [214, 84, 60], // red
    [70, 150, 84], // green
    [150, 140, 60], // olive
  ],
  inkAccentRate: 0.08,
};

const SHARK_SHAPE: Record<SharkKind, { width: number; reach: number; speed: [number, number]; size: number }> = {
  reef: { width: 0.12, reach: 1.13, speed: [64, 84], size: 1 },
  hammerhead: { width: 0.11, reach: 1.13, speed: [58, 76], size: 1.05 },
  tiger: { width: 0.135, reach: 1.13, speed: [52, 68], size: 1.1 },
  thresher: { width: 0.105, reach: 1.55, speed: [70, 92], size: 0.85 }, // the long whip of a tail
};

function sharkSamples(L: number, kind: SharkKind, seed: number): Sample[] {
  const { width, reach } = SHARK_SHAPE[kind];
  const W = L * width;
  const hammer = kind === 'hammerhead';
  const hw = (u: number) => {
    if (hammer && u >= 0.012 && u < 0.07) return W * 1.7; // the hammer
    if (hammer && u >= 0.07 && u < 0.13) return W * 0.5; // the neck behind it
    if (u < 0.09) return W * 0.62 * Math.sqrt(Math.max(0, u) / 0.09); // rounded snout
    if (u < 0.3) return W * (0.62 + 0.38 * ((u - 0.09) / 0.21));
    if (u < 0.88) return W * (1 - 0.86 * Math.pow((u - 0.3) / 0.58, 1.15));
    return W * 0.14 * Math.max(0.3, 1 - (u - 0.88) / (reach - 0.88)); // the tail, seen from above: a thin blade
  };
  // fins on both sides: [root front u, root back u, tip u, tip reach beyond the body (× W)]
  const fins: [number, number, number, number][] = [
    [0.2, 0.42, 0.5, 1.7], // pectoral: a broad base, swept back
    [0.6, 0.7, 0.76, 0.5], // pelvic
  ];
  return lattice(seed, 0, L * reach, -W * 2.7, W * 2.7, (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    const half = hw(u);
    const fade = u > 0.75 ? 1 - 0.35 * Math.min(1, (u - 0.75) / 0.4) : 1; // pales toward the tail
    if (u <= reach && ay <= half) {
      const rim = hammer && u < 0.07 && ay > W * 1.45; // eyes at the ends of the hammer
      const eye = !hammer && Math.abs(u - 0.1) < 0.018 && Math.abs(ay - half * 0.72) < W * 0.12;
      if (rim || eye) return [1, 0];
      let shade = 0.84 - 0.5 * (ay / (half + 1e-6)); // a dark back along the spine, lighter flanks
      if (u > 0.34 && u < 0.48 && ay < W * 0.18) shade = 1; // the dorsal fin, seen from above
      if (u < 0.05 && !hammer) shade -= 0.15; // the snout catches the light
      if (kind === 'tiger' && u > 0.2 && u < 0.85 && Math.sin((u * L) / 7) > 0.55 && ay < half * 0.8) shade += 0.3; // stripes
      return [shade * fade, 0];
    }
    for (const [f0, f1, ft, out] of fins) {
      if (u < f0 - 0.01 || u > ft + 0.01) continue;
      const a = [L * f0, hw(f0) * 0.6];
      const b = [L * f1, hw(f1) * 0.6];
      const c = [L * ft, hw(f1) + W * out]; // the tip trails behind the base
      if (inTriangle(x, ay, a, b, c)) return [0.62 * fade, 0];
    }
    return null;
  });
}

let seedCounter = 1;

export const shark = (
  w: World,
  scale: number,
  pose?: { x: number; y: number; angle: number },
  kind: SharkKind = 'reef',
  palette = 0,
) => {
  const shape = SHARK_SHAPE[kind];
  const L = Math.min(w.w * 0.9, 380) * scale * shape.size;
  return new Swimmer(
    w,
    {
      length: L,
      samples: sharkSamples(L, kind, seedCounter++),
      speed: shape.speed,
      turnRadius: L * 0.8, // cruising arcs; it turns tighter (down to STEER.tightest) only to get out of the way
      wave: { amp: L * (kind === 'thresher' ? 0.1 : 0.07), freq: 4.2 },
      sideView: false,
      look: { ...SHARK_BASE, ramps: [SHARK_PALETTES[palette % SHARK_PALETTES.length]!] },
      bubbles: [60, 58, 54],
      wake: {
        colors: [
          [86, 164, 152],
          [110, 178, 168],
          [70, 140, 150],
        ],
        width: L * 0.08,
      },
      halfWidth: L * shape.width,
      reach: shape.reach,
    },
    pose,
  );
};

// ---------------------------------------------------------------- koi (top view)
const KOI_LOOK: Look = {
  ramps: [
    [
      [244, 240, 232],
      [222, 214, 200],
      [196, 186, 170],
      [160, 150, 136],
      [124, 116, 104],
    ], // white (warm greys, so the body holds its shape on the pale pond)
    [
      [252, 178, 128],
      [242, 128, 64],
      [222, 94, 36],
      [176, 66, 24],
    ], // orange
    [
      [96, 96, 100],
      [56, 56, 60],
      [28, 28, 32],
    ], // black
    [
      [252, 222, 196],
      [244, 186, 148],
      [228, 150, 110],
    ], // fins
  ],
  ink: { dark: [60, 46, 36], light: [252, 246, 238] },
  edge: [96, 120, 104],
  edgeGlyphs: ['.', ':', '-', "'"],
  dither: 0.38,
};

function koiSamples(L: number, rand: () => number, seed: number): Sample[] {
  const W = L * 0.15;
  const half = (u: number) =>
    u < 0.12 ? W * 0.75 * Math.sqrt(u / 0.12) : u < 0.4 ? W * (0.75 + 0.25 * ((u - 0.12) / 0.28)) : u < 0.82 ? W * (1 - 0.78 * ((u - 0.4) / 0.42)) : W * 0.22;
  // each koi gets its own orange patches and black spots (in body coordinates)
  const patches = Array.from({ length: 3 + Math.floor(rand() * 3) }, () => ({
    x: between(rand, 0.05, 0.75) * L,
    y: between(rand, -0.8, 0.8) * W,
    r: between(rand, 0.35, 0.7) * W,
  }));
  const spots = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({
    x: between(rand, 0.25, 0.8) * L,
    y: between(rand, -0.6, 0.6) * W,
    r: between(rand, 0.15, 0.3) * W,
  }));
  return lattice(seed, 0, L * 1.3, -W * 2.2, W * 2.2, (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    if (u <= 0.86 && ay <= half(u)) {
      const edge = ay / half(u);
      if (spots.some((s) => Math.hypot(x - s.x, y - s.y) < s.r)) return [0.5, 2];
      if (patches.some((p) => Math.hypot(x - p.x, y - p.y) < p.r)) return [0.4 + 0.35 * edge, 1];
      return [0.42 + 0.45 * edge, 0];
    }
    // pectoral fins: rounded, swept back
    const fx = (x - L * 0.3) / (W * 0.7);
    const fy = (ay - (half(0.3) + W * 0.45)) / (W * 0.55);
    if (fx * fx + fy * fy < 1) return [0.4, 3];
    // tail: a wide flowing fan with a notch in the middle
    if (u > 0.82 && u < 1.28) {
      const t = (u - 0.82) / 0.46;
      const spread = W * (0.22 + 1.15 * t);
      const notch = W * Math.max(0, (t - 0.55) * 1.3);
      if (ay <= spread && ay >= notch) return [0.3 + 0.4 * (1 - t), 3];
    }
    return null;
  });
}

const koi = (w: World, scale: number) => {
  const L = Math.min(w.w * 0.58, 240) * scale;
  return new Swimmer(w, {
    length: L,
    samples: koiSamples(L, w.rand, seedCounter++),
    speed: [80, 110],
    turnRadius: L * 0.75,
    wave: { amp: L * 0.11, freq: 5.5 },
    sideView: false,
    look: KOI_LOOK,
    halfWidth: L * 0.15,
    reach: 1.3,
    bubbles: [110, 140, 124],
  });
};

/** Static lily pads (mosaic circles with a notch) at the edges of the pond. */
class LilyPads implements Actor {
  private pads: { x: number; y: number; r: number; a: number }[];
  private look: Look = {
    ramps: [
      [
        [176, 214, 170],
        [128, 180, 124],
        [92, 150, 96],
        [62, 118, 72],
        [40, 86, 50],
      ],
    ],
    ink: { dark: [24, 52, 30], light: [228, 244, 226] },
    edge: [70, 120, 80],
    dither: 0.5,
    fill: 4.8, // sampled at CELL / 2.2
  };
  constructor(w: World) {
    this.pads = [
      { x: w.w * 0.04, y: w.h * 0.12, r: 34, a: 0.6 },
      { x: w.w * 0.96, y: w.h * 0.55, r: 28, a: 3.6 },
      { x: w.w * 0.12, y: w.h * 0.93, r: 40, a: 5.2 },
    ];
  }
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const grid = new CellGrid(w, 1);
    for (const p of this.pads) {
      for (let x = -p.r; x <= p.r; x += CELL / 2.2) {
        for (let y = -p.r; y <= p.r; y += CELL / 2.2) {
          const d = Math.hypot(x, y);
          if (d > p.r) continue;
          let ang = Math.atan2(y, x) - p.a;
          ang = Math.atan2(Math.sin(ang), Math.cos(ang));
          if (Math.abs(ang) < 0.28 && d > p.r * 0.1) continue; // the notch
          grid.add(p.x + x, p.y + y, 0.3 + 0.5 * (d / p.r), 0, hash2(Math.floor((p.x + x) / CELL), Math.floor((p.y + y) / CELL)));
        }
      }
    }
    drawCells(ctx, w, grid, this.look);
  }
}

// ---------------------------------------------------------------- whale (humpback, side view)
const WHALE_LOOK: Look = {
  ramps: [
    [
      [132, 158, 188],
      [100, 126, 158],
      [74, 100, 132],
      [52, 76, 106],
      [36, 56, 82],
    ], // back
    [
      [232, 238, 244],
      [204, 216, 228],
      [170, 186, 204],
    ], // belly grooves
    [
      [236, 242, 248],
      [214, 226, 236],
      [186, 202, 218],
    ], // white pectoral fins
  ],
  ink: { dark: [20, 32, 50], light: [226, 236, 246] },
  edge: [150, 178, 208],
  dither: 0.5,
  dark: true,
};

function whaleSamples(L: number, seed: number): Sample[] {
  const W = L * 0.13;
  const up = (u: number) =>
    -(u < 0.2
      ? W * 0.62 * Math.pow(u / 0.2, 0.55)
      : u < 0.4
        ? W * (0.62 + 0.2 * ((u - 0.2) / 0.2))
        : u < 0.88
          ? W * (0.82 - 0.72 * Math.pow((u - 0.4) / 0.48, 1.1))
          : W * 0.1);
  const down = (u: number) =>
    u < 0.15
      ? W * 0.5 * Math.pow(u / 0.15, 0.6)
      : u < 0.32
        ? W * (0.5 + 0.5 * ((u - 0.15) / 0.17))
        : u < 0.88
          ? W * (1 - 0.88 * Math.pow((u - 0.32) / 0.56, 1.05))
          : W * 0.12;
  const fins = [
    [[L * 0.24, down(0.24)], [L * 0.31, down(0.31)], [L * 0.58, down(0.4) + W * 1.7]], // long white pectoral
    [[L * 0.62, up(0.62)], [L * 0.7, up(0.7)], [L * 0.68, up(0.68) - W * 0.35]], // small dorsal hump
    [[L * 0.88, 0], [L * 0.95, 0], [L * 1.08, -W * 1.2]], // flukes
    [[L * 0.88, 0], [L * 0.95, 0], [L * 1.08, W * 1.2]],
  ];
  return lattice(seed, 0, L * 1.1, -W * 1.6, W * 3.0, (x, y) => {
    const u = x / L;
    const body = u <= 0.95 && y >= up(u) && y <= down(u);
    const finIndex = body ? -1 : fins.findIndex(([a, b, c]) => inTriangle(x, y, a!, b!, c!));
    if (!body && finIndex < 0) return null;
    if (finIndex === 0) return [0.35, 2];
    if (finIndex > 0) return [0.7, 0];
    if (Math.hypot(x - L * 0.17, y - W * 0.12) < W * 0.1) return [1, 0]; // eye
    if (u < 0.2 && y < up(u) * 0.55 && hash2(Math.floor(x / 6), Math.floor(y / 6)) < 0.28) return [0.1, 1]; // tubercles
    if (y > 0 && u < 0.5 && Math.floor(y / 4.5) % 2 === 0) return [0.3, 1]; // ventral grooves
    return [y < 0 ? 0.55 + 0.3 * (-y / -up(u)) : 0.4, 0];
  });
}

const whale = (w: World, scale: number, ghost?: number) => {
  const L = Math.min(w.w * 0.9, 400) * scale;
  const samples = whaleSamples(L, seedCounter++);
  return new Swimmer(w, {
    length: L,
    samples: ghost ? samples.filter((_, i) => i % 2 === 0) : samples,
    speed: ghost ? [18, 24] : [38, 50],
    turnRadius: L * (ghost ? 0.6 : 0.55),
    wave: { amp: L * 0.05, freq: 1.8 },
    sideView: true,
    look: ghost ? { ...WHALE_LOOK, ghost } : WHALE_LOOK,
    halfWidth: L * 0.13,
    reach: 1.1,
    bubbles: ghost ? undefined : [170, 196, 222],
  });
};

// ================================================================ schools of tiny fish
interface BoidsOptions {
  count: number;
  glyphs: string[]; // each fish is one character, snapped to the grid like everything else
  colors: string[];
  speed: number; // px/s
  predators?: () => { x: number; y: number }[]; // points to flee from (the big animals' bodies)
}

/** A school (boids): each fish holds toward the group, matches its neighbours' heading and keeps a little
 *  space; the school wanders between goals and scatters from predators, then regroups. */
class Boids implements Actor {
  private fish: { x: number; y: number; vx: number; vy: number; ch: string; c: string }[] = [];
  private goal = { x: 0, y: 0 };
  private regoal = 0;

  constructor(
    w: World,
    private o: BoidsOptions,
  ) {
    const cx = between(w.rand, w.w * 0.2, w.w * 0.8);
    const cy = between(w.rand, w.h * 0.15, w.h * 0.85);
    const a = w.rand() * 6.28;
    for (let i = 0; i < o.count; i++) {
      this.fish.push({
        x: cx + between(w.rand, -40, 40),
        y: cy + between(w.rand, -30, 30),
        vx: Math.cos(a) * o.speed,
        vy: Math.sin(a) * o.speed,
        ch: pick(w.rand, o.glyphs),
        c: pick(w.rand, o.colors),
      });
    }
    this.pickGoal(w);
  }

  private pickGoal(w: World) {
    this.goal = { x: between(w.rand, w.w * 0.08, w.w * 0.92), y: between(w.rand, w.h * 0.08, w.h * 0.92) };
    this.regoal = between(w.rand, 4, 8);
  }

  update(dt: number, w: World) {
    const s = this.o.speed * (1 - 0.65 * w.calm);
    let cx = 0;
    let cy = 0;
    let ax = 0;
    let ay = 0;
    for (const f of this.fish) {
      cx += f.x;
      cy += f.y;
      ax += f.vx;
      ay += f.vy;
    }
    const n = this.fish.length;
    cx /= n;
    cy /= n;
    const al = Math.hypot(ax, ay) || 1;
    this.regoal -= dt;
    if (this.regoal <= 0 || Math.hypot(this.goal.x - cx, this.goal.y - cy) < 40) this.pickGoal(w);
    const predators = this.o.predators?.() ?? [];
    for (const f of this.fish) {
      // toward the goal, along with the school, toward its middle
      const gl = Math.hypot(this.goal.x - f.x, this.goal.y - f.y) || 1;
      let dx = ((this.goal.x - f.x) / gl) * s * 0.55 + (ax / al) * s * 0.45 + (cx - f.x) * 0.3;
      let dy = ((this.goal.y - f.y) / gl) * s * 0.55 + (ay / al) * s * 0.45 + (cy - f.y) * 0.3;
      // a little space between neighbours
      for (const g of this.fish) {
        if (g === f) continue;
        const ex = f.x - g.x;
        const ey = f.y - g.y;
        const d2 = ex * ex + ey * ey;
        if (d2 > 0 && d2 < 22 * 22) {
          // loose spacing (1–2 tiles), so the school reads as an airy pattern rather than a block
          const d = Math.sqrt(d2);
          dx += (ex / d) * (22 - d) * 5;
          dy += (ey / d) * (22 - d) * 5;
        }
      }
      // scatter from the big animals
      for (const p of predators) {
        const ex = f.x - p.x;
        const ey = f.y - p.y;
        const d = Math.hypot(ex, ey);
        if (d > 0 && d < 85) {
          dx += (ex / d) * s * 3 * (1 - d / 85);
          dy += (ey / d) * s * 3 * (1 - d / 85);
        }
      }
      // the edges: a fish may cross a little, then heads back in
      const m = 6;
      if (f.x < m) dx += (m - f.x) * 6;
      if (f.x > w.w - m) dx -= (f.x - (w.w - m)) * 6;
      if (f.y < m) dy += (m - f.y) * 6;
      if (f.y > w.h - m) dy -= (f.y - (w.h - m)) * 6;
      const k = Math.min(1, dt * 2.5);
      f.vx += (dx - f.vx) * k;
      f.vy += (dy - f.vy) * k;
      const v = Math.hypot(f.vx, f.vy) || 1;
      const clamp = Math.max(s * 0.5, Math.min(s * 1.8, v)) / v;
      f.vx *= clamp;
      f.vy *= clamp;
      f.x += f.vx * dt;
      f.y += f.vy * dt;
    }
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    const dc = devCell(w);
    const taken = new Set<number>();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = `500 ${Math.round(dc * 0.74)}px ${MONO}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const f of this.fish) {
      const gx = Math.floor((f.x * w.dpr) / dc);
      const gy = Math.floor((f.y * w.dpr) / dc);
      const key = (gy + 64) * 4096 + (gx + 64);
      if (taken.has(key)) continue; // one fish per cell: the school reads as a clean pattern
      taken.add(key);
      ctx.fillStyle = f.c;
      ctx.fillText(f.ch, gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
    }
    ctx.restore();
  }
}

// ================================================================ jellyfish
const JELLY_LOOK: Look = {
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
    ], // rim
    [
      [255, 190, 120],
      [236, 140, 76],
    ], // tentacles
  ],
  ink: { dark: [60, 30, 14], light: [255, 240, 220] },
  edge: [255, 168, 108],
  edgeGlyphs: ['|', ':', '¦', '|', '.'],
  dither: 0.4,
  dark: true,
  softEdge: 0.6, // thin tentacles stay as line characters
  fill: 4.2,
};

class Jellyfish implements Actor {
  private x: number;
  private y: number;
  private vx = 0;
  private vy = 0;
  private heading: number; // the way the bell points, and swims
  private target = { x: 0, y: 0 };
  private retarget = 0;
  private phase: number;
  private readonly size: number;
  private seed = seedCounter++;
  /** The other jellies, to keep a little apart (set by the scene). */
  others: Jellyfish[] = [];

  get head() {
    return { x: this.x, y: this.y };
  }
  get halfWidth() {
    return this.size;
  }

  /** pose: a still jelly at a fixed place and heading, between pulses (the preview tool judges the shape with it). */
  constructor(w: World, pose?: { x: number; y: number; heading: number; size?: number }) {
    this.size = pose?.size ?? between(w.rand, 42, 54); // big enough that the dome reads as a dome at any angle
    this.x = pose?.x ?? between(w.rand, w.w * 0.2, w.w * 0.8);
    this.y = pose?.y ?? between(w.rand, w.h * 0.15, w.h * 0.85);
    this.heading = pose?.heading ?? w.rand() * Math.PI * 2;
    this.phase = pose ? -Math.PI / 2 : w.rand() * 6.28;
    this.pickTarget(w);
  }

  private pickTarget(w: World) {
    this.target = { x: between(w.rand, w.w * 0.15, w.w * 0.85), y: between(w.rand, w.h * 0.12, w.h * 0.88) };
    this.retarget = between(w.rand, 5, 10);
  }

  update(dt: number, w: World) {
    const slow = 1 - 0.65 * w.calm;
    this.phase += dt * 3 * slow;
    this.retarget -= dt;
    if (this.retarget <= 0 || Math.hypot(this.target.x - this.x, this.target.y - this.y) < 50) this.pickTarget(w);
    let desired = Math.atan2(this.target.y - this.y, this.target.x - this.x);
    // keep a little apart from the other jellies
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
    // the bell contracts → a push along the way it points; water drag slows it between pulses
    const thrust = (18 + 130 * Math.max(0, Math.sin(this.phase))) * slow;
    this.vx += Math.cos(this.heading) * thrust * dt;
    this.vy += Math.sin(this.heading) * thrust * dt;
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
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    const grid = new CellGrid(w, 3);
    const pulse = Math.sin(this.phase);
    const R = this.size * (1 - 0.07 * Math.max(0, pulse)); // contracts a little: a breath, not a change of shape
    const H = this.size * 1.05 * (1 + 0.06 * Math.max(0, pulse)); // a tall dome
    // local frame: x across the bell, y backwards (negative = the dome, pointing the way it swims)
    const hx = Math.cos(this.heading);
    const hy = Math.sin(this.heading);
    const noiseAt = (lx: number, ly: number) => hash2(Math.floor(lx / CELL) + this.seed * 131, Math.floor(ly / CELL));
    // tentacles and arms: light samples, so even where several cross in one tile it stays a line character
    const add = (lx: number, ly: number, shade: number, tone: number) =>
      grid.add(this.x - hy * lx - hx * ly, this.y + hx * lx - hy * ly, shade, tone, noiseAt(lx, ly), 0.4);
    // bell: a dome with a frilled rim. Rasterised from the screen side: each tile near the bell is sampled at 3×3
    // points, each turned into the bell's own frame and tested against the dome, so a tile's coverage is exact at
    // any angle and the dome keeps its shape as it turns (splatting a turned lattice instead fills tiles unevenly).
    const dc = devCell(w);
    const reach = Math.hypot(R, H) + CELL;
    const g0x = Math.floor(((this.x - reach) * w.dpr) / dc);
    const g1x = Math.floor(((this.x + reach) * w.dpr) / dc);
    const g0y = Math.floor(((this.y - reach) * w.dpr) / dc);
    const g1y = Math.floor(((this.y + reach) * w.dpr) / dc);
    const weight = (JELLY_LOOK.fill ?? FULL) / FULL; // nine samples per tile; a fully covered tile counts as full
    for (let gx = g0x; gx <= g1x; gx++) {
      for (let gy = g0y; gy <= g1y; gy++) {
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) {
            const wx = ((gx + (i + 0.5) / 3) * dc) / w.dpr;
            const wy = ((gy + (j + 0.5) / 3) * dc) / w.dpr;
            const dx = wx - this.x;
            const dy = wy - this.y;
            const lx = -hy * dx + hx * dy; // the inverse of add()'s turn
            const ly = -hx * dx - hy * dy;
            if (ly < -H || ly > 0) continue;
            const half = R * Math.sqrt(Math.max(0, 1 - (ly / H) ** 2));
            if (Math.abs(lx) > half) continue;
            const rim = ly > -Math.max(H * 0.2, CELL); // at least a tile deep, so it doesn't flicker in and out
            grid.add(wx, wy, rim ? 0.6 : 0.15 + 0.5 * (Math.abs(lx) / (half + 1e-6)), rim ? 1 : 0, noiseAt(lx, ly), weight);
          }
        }
      }
    }
    // tentacles: long, thin and sparse; they trail behind, lag the bell's pulse and sway
    const n = 4;
    for (let k = 0; k < n; k++) {
      const x0 = -R * 0.95 + (1.9 * R * k) / (n - 1);
      const len = this.size * (2.6 + (1.2 * ((k * 37) % 5)) / 5);
      for (let s = CELL; s <= len; s += CELL * 1.1) {
        const lag = Math.sin(this.phase - s / 16 + k * 1.7) * (2 + s * 0.12);
        add(x0 * (1 + s / (len * 6)) + lag, s, 0.3, 2);
      }
    }
    // oral arms: two wavy ribbons in the middle, shorter than the tentacles; thin (line characters, not tiles), so
    // their sway doesn't change the bell's outline
    for (const side of [-1, 1]) {
      for (let s = CELL * 0.8; s <= this.size * 1.6; s += CELL * 0.9) {
        add(side * R * 0.22 + Math.sin(this.phase * 0.8 - s / 12 + side) * 5, s, 0.5, 1);
      }
    }
    drawCells(ctx, w, grid, JELLY_LOOK);
  }
}

// ================================================================ particles (plankton, marine snow)
class Drift implements Actor {
  private x = 0;
  private y = 0;
  private vx = 0;
  private vy = 0;
  private ch = '-';
  constructor(
    w: World,
    private color: string,
    private down: boolean,
  ) {
    this.reset(w, true);
  }
  private reset(w: World, anywhere: boolean) {
    const edge = w.rand() < 0.7;
    this.x = edge ? (w.rand() < 0.5 ? between(w.rand, 0, w.w * 0.2) : between(w.rand, w.w * 0.8, w.w)) : between(w.rand, 0, w.w);
    this.y = anywhere ? between(w.rand, 0, w.h) : this.down ? -6 : w.h + 6;
    this.vx = between(w.rand, -3, 3);
    this.vy = (this.down ? 1 : -1) * between(w.rand, 6, 16);
    this.ch = pick(w.rand, ['-', '-', '-', '.', '_']);
  }
  update(dt: number, w: World) {
    const slow = 1 - 0.6 * w.calm;
    this.x += this.vx * dt * slow;
    this.y += this.vy * dt * slow;
    if (this.y < -8 || this.y > w.h + 8) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const dc = devCell(w);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.font = `500 ${Math.round(dc * 0.74)}px ${MONO}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = this.color;
    const gx = Math.floor((this.x * w.dpr) / dc); // snapped to the grid, like everything else
    const gy = Math.floor((this.y * w.dpr) / dc);
    ctx.fillText(this.ch, gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
    ctx.restore();
  }
}

// ================================================================ scenes
// Draw order = depth: drifting specks, schools of tiny fish, then the big animals (who keep clear of each other).

/** A pod: animals that steer around each other; also what the small fish flee from. */
function pod(members: Swimmer[]) {
  for (const m of members) m.pod = members;
  return { members, bodies: () => members.flatMap((m) => m.spine) };
}

/** n different items from xs (a shuffled prefix). */
function distinct<T>(rand: () => number, xs: readonly T[], n: number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a.slice(0, n);
}

export function sharks(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#fefefe', [0, 0, 0]),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 16000); i++) actors.push(new Drift(w, 'rgba(30,30,30,0.5)', false));
      // three different sharks: different kinds, colourings and sizes
      const kinds = distinct(w.rand, SHARK_KINDS, SHARK_SIZES.length);
      const palettes = distinct(w.rand, [0, 1, 2, 3], SHARK_SIZES.length);
      const p = pod(kinds.map((k, i) => shark(w, SHARK_SIZES[i]!, undefined, k, palettes[i]!)));
      const school = (count: number) =>
        new Boids(w, {
          count,
          glyphs: ['-', '-', '-', '-', '.', '_'],
          colors: ['rgba(28,28,28,0.72)', 'rgba(28,28,28,0.55)', 'rgba(110,110,106,0.6)'],
          speed: 70,
          predators: p.bodies,
        });
      actors.push(school(34), school(26), ...p.members);
      return actors;
    },
  };
}

export function koiPond(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#e8f1ec', [30, 70, 50], 0.05),
    populate(w) {
      const actors: Actor[] = [new LilyPads(w)];
      for (let i = 0; i < Math.round((w.w * w.h) / 14000); i++) actors.push(new Drift(w, 'rgba(40,80,60,0.45)', false));
      const p = pod([1, 0.85, 0.72].map((s) => koi(w, s)));
      actors.push(
        new Boids(w, {
          count: 22,
          glyphs: ['·', '-', '.'],
          colors: ['rgba(120,120,110,0.7)', 'rgba(214,120,70,0.75)', 'rgba(90,110,100,0.6)'],
          speed: 60,
          predators: p.bodies,
        }),
        ...p.members,
      );
      return actors;
    },
  };
}

/** A still jelly (preview tool). */
export const jelly = (w: World, pose: { x: number; y: number; heading: number; size?: number }) => new Jellyfish(w, pose);

export function jellyfish(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#0d0c10', [255, 255, 255], 0.035),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 10000); i++) actors.push(new Drift(w, 'rgba(255,190,140,0.35)', true));
      const jellies = [0, 1, 2].map(() => new Jellyfish(w));
      for (const j of jellies) j.others = jellies;
      actors.push(...jellies);
      return actors;
    },
  };
}

export function whales(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#0b1a2e', [255, 255, 255], 0.035),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 7000); i++) actors.push(new Drift(w, 'rgba(210,228,245,0.45)', true));
      actors.push(whale(w, 0.85, 0.3)); // far away, in dashes (not part of the pod: it's at another depth)
      const p = pod([whale(w, 0.78), whale(w, 0.5)]);
      actors.push(
        new Boids(w, {
          count: 30,
          glyphs: ['-', '·', '-', '.'],
          colors: ['rgba(170,205,235,0.75)', 'rgba(200,225,245,0.6)', 'rgba(130,175,215,0.7)'],
          speed: 64,
          predators: p.bodies,
        }),
        ...p.members,
      );
      return actors;
    },
  };
}
