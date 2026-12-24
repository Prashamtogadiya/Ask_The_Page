// ASCII-mosaic creatures: silhouettes rasterised every frame onto a grid of tiles, each with a character,
// drawn on whole device pixels so they stay crisp at any display scale. Original shapes, in code.
//
// The look: each tile is quantised to a few steps of a colour ramp (white → grey → near-black for sharks),
// with strong tile-to-tile dither, a character that contrasts with its tile, rare muted accent tiles, and bare
// characters along the edges. Depth: a far "ghost" animal drawn only with dashes, a fast school of tiny fish,
// bubbles, drifting dashes.
//
// Steady as they move: bodies are rasterised from the screen side (each tile's coverage measured exactly, at any
// angle and on any curve), the dither and characters belong to the tiles (only the outline, shading and markings
// move with the animal), and an edge tile changes once as an edge passes rather than flickering on the line
// (see drawCells). So a moving animal keeps its shape, and characters don't blink in and out.
//
// Swimmers (sharks, koi, whales) are a spine that follows its own trail: the head steers toward wandering
// targets, body points sit at fixed distances back along the trail, so the body bends through each curve; a
// travelling wave adds the tail sweep. The head's path never curves tighter than the body allows (see STEER),
// so a turning body never folds onto itself. Side-view animals roll instead of turning belly-up.
// Jellyfish swim bell first in any direction: each pulse pushes them on, drag slows them between pulses, and
// the tentacles trail behind with a lag.
import { type Actor, between, MONO, pick, type Scene, type World } from './engine';
import { Jelly, type JellyKind, type JellyPalette } from './jellies';
import { bladeGlyph, Caustics, glyphMode, LightRays, rippleAt, Ripples, Seabed, snowfall, vignette } from './sea';
import {
  type Cell,
  CELL,
  CellGrid,
  devCell,
  tileKey,
  freeGoal,
  drawCells,
  FULL,
  gridBackdrop,
  hash2,
  inTriangle,
  type Look,
  pickFrom,
  type Ramp,
  stillBackdrop,
  type RGB,
  rgba,
  type Shape,
  wallPull,
} from './tiles';


// ================================================================ swimmers (shark, koi, whale)
interface SwimmerSpec {
  length: number; // body length L (CSS px)
  shape: Shape; // in the body frame: x 0..reach × L from the head, y across
  extent: number; // how far the shape reaches to either side of the spine (px), fins included
  seed: number; // its own dither pattern
  coverage?: number; // how much a covered sample counts (a far "ghost" animal counts half)
  speed: [number, number];
  turnRadius: number; // px: long, graceful arcs
  wave: { amp: number; freq: number }; // tail sweep (amp in px at the tail)
  sideView: boolean; // roll rather than turn belly-up
  look: Look;
  bubbles?: RGB; // now and then a few bubbles appear ahead of the head
  wake?: { colors: RGB[]; width: number }; // grid dots left in the cells the tail just crossed, fading out
  halfWidth: number; // body half-width (px): how much room it needs when passing others
  reach?: number; // how far the shape extends behind the head, in body lengths (default 1.15)
  bodyRadius?: number; // a stiff body: the tightest curve it's drawn in, × its whole length (default: along the path)
  shadow?: { dx: number; dy: number; alpha: number }; // its shadow on the seabed (CSS px offset: how high above it)
  transit?: boolean; // a visitor: swims once across the panel, beneath the others, and leaves
  flap?: { amp: number; freq: number }; // beating wings: the breadth swings by up to amp (0..1), freq beats/s
  poses?: Shape[]; // more shapes, cycled through once per beat (paddling flippers)
  alpha?: number; // drawn fainter (deeper down)
  kelvin?: RGB; // a V-shaped wake when it swims fast (the Kelvin angle: arms 19.5° either side of its path)
}

const STEER_EVERY = 0.05; // seconds between heading choices

/** Whether the animal's own tiles cover a point (CSS px): its grid may be offset from the screen's. */
function under(grid: CellGrid, x: number, y: number): boolean {
  const { gx, gy } = grid.at(x, y);
  return grid.cells.has(tileKey(gx, gy));
}
const RIGID_HEAD = 0.16; // the front of a body that doesn't bend (× its length): the snout, a hammerhead's hammer
const KELVIN = Math.tan((19.47 * Math.PI) / 180); // how fast a wake's arm spreads sideways, × the swimming speed
const KELVIN_LIFE = 1.8; // seconds a wake mark lasts

const WAKE_LIFE = 1.2; // seconds a wake dot stays

/** A place along the path the body follows: position and the normal (to the left of the way it swims). */
type Frame = { px: number; py: number; nx: number; ny: number };

/** Where a tile is sampled, in tiles: 3×3 points, the middle one first (it gives the tile its texture). */
const SUB_X = [0.5, 1 / 6, 0.5, 5 / 6, 1 / 6, 5 / 6, 1 / 6, 0.5, 5 / 6];
const SUB_Y = [0.5, 1 / 6, 1 / 6, 1 / 6, 0.5, 0.5, 5 / 6, 5 / 6, 5 / 6];

/** A shape baked once into a table over its own frame (a cell every BAKE px), so drawing looks it up instead of
 *  working the outline out again for every sample of every frame. Also how far it reaches to either side, per spine
 *  point (3 px apart), as the most within ±12 px along: tiles beyond that are skipped without testing. */
const BAKE = 1.5;
class Baked {
  readonly shade: Float32Array; // NaN: outside the shape
  readonly tone: Uint8Array;
  readonly cols: number;
  readonly rows: number;
  readonly width: Float64Array;
  constructor(
    shape: Shape,
    length: number,
    private extent: number,
  ) {
    this.cols = Math.ceil(length / BAKE) + 1;
    this.rows = Math.ceil((2 * extent) / BAKE) + 1;
    this.shade = new Float32Array(this.cols * this.rows).fill(NaN);
    this.tone = new Uint8Array(this.cols * this.rows);
    const n = Math.ceil(length / 3) + 2;
    const raw = new Float64Array(n);
    for (let i = 0; i < this.cols; i++) {
      for (let j = 0; j < this.rows; j++) {
        const y = j * BAKE - extent;
        const v = shape(i * BAKE, y);
        if (!v) continue;
        this.shade[i * this.rows + j] = Math.max(0, Math.min(1, v[0]));
        this.tone[i * this.rows + j] = v[1];
        const k = Math.min(n - 1, Math.round((i * BAKE) / 3));
        raw[k] = Math.max(raw[k]!, Math.abs(y) + BAKE);
      }
    }
    this.width = new Float64Array(n);
    for (let k = 0; k < n; k++) for (let j = Math.max(0, k - 4); j <= Math.min(n - 1, k + 4); j++) this.width[k] = Math.max(this.width[k]!, raw[j]!);
  }
  /** The table cell at (x along, y across), or -1 outside the shape. */
  at(x: number, y: number): number {
    const i = Math.round(x / BAKE);
    const j = Math.round((y + this.extent) / BAKE);
    if (i < 0 || j < 0 || i >= this.cols || j >= this.rows) return -1;
    const c = i * this.rows + j;
    return Number.isNaN(this.shade[c]!) ? -1 : c;
  }
}

/** Steering: each step a swimmer tries headings within ±120° of its own, each at three paces (slower, the same,
 *  faster). It follows each along the path it can really swim (turning as tightly as it may, then straight) and
 *  scores it: clear of the others a few seconds ahead (its head into their bodies, and their heads into its body;
 *  each body where it will be then, following its own path), inside the panel (a head may poke out by `margin`),
 *  close to its goal, a gentle turn, an even pace. It takes the best. Tuned by simulation (see tests/themes.test.ts). */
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
  outside: 0.3, // the edge cost for being out at all (within the poke-out), per body length out
  wBody: 0.6, // weight of another's head reaching our body (vs. ours reaching theirs)
  clearance: 2.0, // × the two half-widths, + one tile
  margin: 0.22, // how far a head may poke past an edge, × body length
  wPath: 60, // weight: too close to another
  wWall: 6, // weight: beyond the edge (+ margin)
  wGoal: 12, // weight: per radian away from the goal
  wTurn: 3, // weight: per radian of turn
  gain: 4.5, // how much tighter it turns when the way straight ahead is blocked (down to the tightest turn)
  tightest: 0.38, // the tightest turn radius, × the body's full length: a body never folds onto itself
  // with the head already off the page it may turn tighter, × body length: a U-turn's arc is then shorter than the
  // body, so part of it always stays on the page; the tighter bend is where the head is, off the page, unseen
  atEdge: 0.3,
};
// Simulated, four sharks (400×760 panel, 8 seeds × 4 min): bodies touching on screen 0.8% of the time (1.4% as drawn,
// see bodyRadius; 1.4% in a 360×700 panel, none at 1266×860); in view 99%; partly past an edge 5% of the time; never
// wholly off the page; on the page no body comes within 2.9 half-widths of itself. Koi 0.05%, whales 0.5% (4 seeds).
// Before the others' bodies were predicted along their paths, four sharks touched 6% of the time.

/** The four sharks' sizes (× the panel-based length): a bigger one, two middling, a small one. */
export const SHARK_SIZES = [0.64, 0.51, 0.49, 0.42];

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
  private beat: number; // the tail's wave (radians): it beats faster the faster the animal swims
  private readonly still: boolean;
  private bubbles: Bubble[] = [];
  private nextBubble: number;
  private wake = new Map<number, { gx: number; gy: number; t: number; c: RGB }>();
  private readonly baked: Baked[]; // the shape (and its other poses), as tables
  private shown = new Map<number, number>(); // last frame's tile states (hysteresis, see drawCells)
  private cache: { t: number; dpr: number; grid: CellGrid; frames: Frame[] } | null = null; // this frame's tiles
  private body: Frame[] | null = null; // the body as drawn, since the last step (riders, the wake and drawing share it)
  private beatPhase = 0; // wings and flippers (radians)
  private entered = false; // a visitor has come into view (it leaves once it's out again)
  private age = 0;
  private steered: { angle: number; pace: number; danger: number } | null = null; // the last heading chosen
  private steerIn = 0; // seconds until the next choice
  private under = 0; // 0..1, eased: beneath a bigger animal of its pod right now (drawn deeper, dimmer)
  private kelvinMarks: { x: number; y: number; vx: number; vy: number; born: number; glyph: string }[] = [];
  /** Drawn by a ShadowLayer under all the animals (so no shadow falls across another animal). */
  shadowLayered = false;
  /** While the assistant thinks, circle this point (the bait ball). */
  focus: (() => { x: number; y: number } | null) | null = null;
  /** The animals this one keeps clear of (set by the scene; they share one array). */
  pod: Swimmer[] | null = null;
  dead = false;
  vx = 0;
  vy = 0;
  /** Points along the body, head to tail (updated every step): what others steer around. */
  spine: { x: number; y: number }[] = [];
  get halfWidth() {
    return this.spec.halfWidth;
  }

  /** A visitor passing through (manta, turtle). */
  get visitor() {
    return !!this.spec.transit;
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
    this.beat = w.rand() * 6.28;
    this.nextBubble = between(w.rand, 1, 5);
    this.x = 0;
    this.y = 0;
    this.angle = 0;
    this.place(w, pose);
    this.pickTarget(w);
    this.baked = [spec.shape, ...(spec.poses ?? [])].map((sh) => new Baked(sh, spec.length * (spec.reach ?? 1.15), spec.extent));
  }

  /** Put it somewhere (at random, or at pose), swimming straight. */
  place(w: World, pose?: { x: number; y: number; angle: number }) {
    this.cache = null;
    this.body = null;
    this.x = pose?.x ?? between(w.rand, w.w * 0.1, w.w * 0.9);
    this.y = pose?.y ?? between(w.rand, w.h * 0.1, w.h * 0.9);
    this.angle = pose?.angle ?? w.rand() * Math.PI * 2;
    if (this.spec.transit && !pose) {
      // a visitor comes in from beyond one edge and heads for beyond the opposite one
      const L = this.spec.length;
      const fromLeft = w.rand() < 0.5;
      const vertical = w.h > w.w * 1.4 && w.rand() < 0.5; // a tall panel: across it top to bottom, or side to side
      const t = between(w.rand, 0.2, 0.8);
      const s2 = between(w.rand, 0.2, 0.8);
      const out = L * 0.9;
      const [sx, sy, ex, ey] = vertical
        ? [w.w * t, fromLeft ? -out : w.h + out, w.w * s2, fromLeft ? w.h + out * 2 : -out * 2]
        : [fromLeft ? -out : w.w + out, w.h * t, fromLeft ? w.w + out * 2 : -out * 2, w.h * s2];
      this.x = sx;
      this.y = sy;
      this.angle = Math.atan2(ey - sy, ex - sx);
      this.target = { x: ex, y: ey };
    }
    this.side = !this.spec.sideView || Math.cos(this.angle) >= 0 ? 1 : -1; // start upright (no roll at the start)
    this.facing = this.side;
    this.trail = [];
    for (let d = this.spec.length * ((this.spec.reach ?? 1.15) + 0.1); d >= 0; d -= 2) {
      this.trail.push({ x: this.x - Math.cos(this.angle) * d, y: this.y - Math.sin(this.angle) * d });
    }
    this.updateSpine();
  }

  private pickTarget(w: World) {
    if (this.spec.transit) return; // a visitor keeps to its way across
    const f = (w.mood ?? 0) > 0.5 ? this.focus?.() : null;
    if (f) {
      // the assistant is thinking: circle the bait ball, a little ahead around it each time (counter-clockwise)
      const r = Math.max(90, Math.min(220, Math.min(w.w, w.h) * 0.32));
      const a = Math.atan2(this.y - f.y, this.x - f.x) + 0.9;
      this.target = {
        x: Math.max(w.w * 0.1, Math.min(w.w * 0.9, f.x + Math.cos(a) * r)),
        y: Math.max(w.h * 0.08, Math.min(w.h * 0.92, f.y + Math.sin(a) * r)),
      };
      this.retarget = 1.6;
      return;
    }
    // targets stay inside the panel (and, while you read, away from the text); the body's length and the turn's arc
    // still carry it past the edges now and then
    this.target = freeGoal(w, { x0: 0.15, x1: 0.85, y0: 0.1, y1: 0.9 });
    this.retarget = between(w.rand, 5, 10);
  }

  update(dt: number, w: World) {
    if (this.still) return;
    this.cache = null;
    this.age += dt;
    const mood = this.spec.transit ? 0 : (w.mood ?? 0);
    // calm: slower while you read; the assistant thinking: a little quicker (hunting)
    const slow = (1 - 0.65 * w.calm) * (1 + 0.25 * mood);
    if (mood > 0.5 && this.focus && this.retarget > 1.6) this.retarget = 0; // start circling now
    this.retarget -= dt;
    const dx = this.target.x - this.x;
    const dy = this.target.y - this.y;
    if (this.retarget <= 0 || (!this.spec.transit && dx * dx + dy * dy < 70 * 70)) this.pickTarget(w);
    if (this.spec.flap) this.beatPhase += dt * this.spec.flap.freq * Math.PI * 2 * (1 - 0.5 * w.calm);
    if (this.spec.transit) {
      // a visitor: straight for the far side, a gentle sway; gone once it has crossed and is out of sight
      const inView = this.spine.some((p) => p.x > 0 && p.x < w.w && p.y > 0 && p.y < w.h);
      if (inView) this.entered = true;
      else if (this.entered || this.age > 90) this.dead = true;
    }
    // pick the best heading: clear of the others and the edges, near the goal (see STEER); a visitor ignores both
    // the heading is chosen 20 times a second (every other frame at 30 fps): the turn itself is rate-limited every
    // frame, so the motion is the same, at half the cost of the steering (the most expensive part of a frame)
    this.steerIn -= dt;
    if (!this.steered || this.steerIn <= 0) {
      this.steered = this.spec.transit
        ? { angle: Math.atan2(dy, dx) + Math.sin(this.age * 0.4) * 0.15, pace: 1, danger: 0 }
        : this.steer(w, Math.atan2(dy, dx), slow);
      this.steerIn = STEER_EVERY;
    }
    const steer = this.steered;
    this.pace += (steer.pace - this.pace) * Math.min(1, dt * 2.5); // eased: no sudden stops
    const speed = this.speed * slow * this.pace;
    this.beat += dt * this.spec.wave.freq * slow * this.pace;
    let diff = steer.angle - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    // the radius is in space, not time, so it's the same at any speed; never tighter than the body allows (the body
    // follows the head's path, so a tighter curve would fold it onto itself)
    const radius = this.outside(w) && !this.spec.transit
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
    this.body = null;
    this.under += ((this.beneath() ? 1 : 0) - this.under) * Math.min(1, dt * 4);
    if (this.spec.kelvin) this.depositWake(w, speed);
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

  /** Eight points along the body as drawn, a seventh of its length apart. */
  private updateSpine() {
    const body = this.frames();
    const gap = this.spec.length / 7;
    const out: { x: number; y: number }[] = [];
    for (let j = 0; j < 8; j++) {
      const f = body[Math.round((j * gap) / 3)];
      if (f) out.push({ x: f.px, y: f.py });
    }
    this.spine = out.length ? out : [{ x: this.x, y: this.y }];
  }

  /** Whether a bigger animal of its pod is over it now (their bodies within reach of each other). Rare, thanks to
   *  the steering; when it happens the smaller one reads as passing beneath, not as tiles clashing. */
  private beneath(): boolean {
    for (const o of this.pod ?? []) {
      if (o === this || o.length <= this.length) continue;
      const reach = (this.halfWidth + o.halfWidth) * 1.1;
      for (const p of this.spine) for (const q of o.spine) if (Math.abs(p.x - q.x) < reach && Math.hypot(p.x - q.x, p.y - q.y) < reach) return true;
    }
    return false;
  }

  /** Where this frame's tiles start (device px): they travel with the head. For tests. */
  get tileOrigin(): { x: number; y: number } | null {
    return this.cache ? { x: this.cache.grid.ox, y: this.cache.grid.oy } : null;
  }

  /** How far beneath another it is (0..1, eased), for tests. */
  get depth() {
    return this.under;
  }

  private outside(w: World) {
    return this.x < 0 || this.x > w.w || this.y < 0 || this.y > w.h;
  }

  /** Where its body will be in T seconds if it swims straight on: the head along its heading, each body point along
   *  the path the body follows (the spine's points are a fixed distance apart along that path). */
  private ahead(T: number): [number, number][] {
    const D = Math.hypot(this.vx, this.vy) * T;
    const gap = this.spec.length / 7;
    const c = Math.cos(this.angle);
    const s = Math.sin(this.angle);
    const n = this.spine.length;
    return this.spine.map((_, j) => {
      const back = j * gap - D;
      if (back <= 0) return [this.x - c * back, this.y - s * back];
      const f = Math.min(n - 1, back / gap);
      const i0 = Math.floor(f);
      const i1 = Math.min(n - 1, i0 + 1);
      const k = f - i0;
      return [this.spine[i0]!.x + (this.spine[i1]!.x - this.spine[i0]!.x) * k, this.spine[i0]!.y + (this.spine[i1]!.y - this.spine[i0]!.y) * k];
    });
  }

  /** The best heading and pace now, and how blocked the way straight ahead is (0..1). */
  private steer(w: World, goal: number, slow = 1): { angle: number; pace: number; danger: number } {
    const L = this.spec.length;
    const margin = L * STEER.margin;
    const others = this.pod?.filter((o) => o !== this) ?? [];
    const R = this.outside(w) ? L * STEER.atEdge : this.minRadius;
    const a0 = this.angle;
    const v = this.speed * slow; // as fast as it swims now (slower while you read, quicker while the assistant thinks)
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
    // past the allowed poke-out: the cost grows with the square, so swinging far out costs far more than a near miss;
    // and a little for any way out at all, so it doesn't cruise along just outside an edge, out of sight
    const beyondEdge = (p: readonly [number, number]) => {
      const e = Math.max(-margin - p[0], p[0] - w.w - margin, -margin - p[1], p[1] - w.h - margin, 0) / L;
      const out = Math.max(-p[0], p[0] - w.w, -p[1], p[1] - w.h, 0) / L;
      return e + STEER.farOut * e * e + STEER.outside * out;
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
    // a slow, long animal looks further ahead in time (the horizon covers about a body length or more). Judged at
    // the speed it swims now: slowed down while you read, a horizon in seconds would cover a third of the distance,
    // while its turns (in space) still need the full room, and the sharks met before they saw each other (touching
    // 21% of the time while reading, 1.3% otherwise)
    const horizon = Math.max(1, Math.min(2.5 / Math.max(0.3, slow), L / ((v || 1) * 2.7)));
    const body: [number, number][] = []; // our body at time T (reused)
    // the others' bodies at each time ahead: their heads carry straight on, and each body follows its own path (so a
    // turning animal's tail sweeps through where it has been, not where its head points)
    const theirs = others.map((o) => STEER.times.map(([t]) => o.ahead(t * horizon)));
    const crowd = (a: number, pace: number) => {
      if (!others.length) return 0;
      let blocked = 0;
      for (let ti = 0; ti < STEER.times.length; ti++) {
        const [t, weight] = STEER.times[ti]!;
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
        for (let oi = 0; oi < others.length; oi++) {
          const o = others[oi]!;
          const clear = (this.spec.halfWidth + o.halfWidth) * STEER.clearance + CELL;
          const them = theirs[oi]![ti]!;
          // our head into their body
          for (const [qx, qy] of them) {
            const gap = Math.hypot(px - qx, py - qy);
            if (gap < clear) blocked += ((clear - gap) / clear) * weight;
          }
          // their head into our body
          const [hx, hy] = them[0]!;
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

  /** The line the body lies along, head to tail, a point every 3 px: back along the path the head has swum, from
   *  the head itself (so the body glides with the head rather than stepping each time the trail grows). */
  private frames(): Frame[] {
    const want = Math.ceil((this.spec.length * (this.spec.reach ?? 1.15)) / 3) + 1;
    const out: Frame[] = [];
    let ax = this.x;
    let ay = this.y;
    let acc = 0;
    let target = 0;
    for (let i = this.trail.length - 1; i >= 0 && out.length < want; i--) {
      const b = this.trail[i]!;
      const seg = Math.hypot(ax - b.x, ay - b.y);
      if (seg < 1e-6) continue;
      const tx = (ax - b.x) / seg; // forward
      const ty = (ay - b.y) / seg;
      while (target <= acc + seg && out.length < want) {
        const t = (target - acc) / seg;
        out.push({ px: ax + (b.x - ax) * t, py: ay + (b.y - ay) * t, nx: -ty, ny: tx });
        target += 3;
      }
      acc += seg;
      ax = b.x;
      ay = b.y;
    }
    return out;
  }

  /** The body as drawn: along the path, but a stiff body (spec.bodyRadius) is never drawn curving tighter than that.
   *  Its heading follows the path's at a limited rate, head to tail, so on a tight turn the rear swings a little wide
   *  of the path and the body stays a gentle arc rather than curling into a U. (Only the drawing: steering, the
   *  edges and the others still go by the path, so a tight turn back at an edge still keeps the body on the page.) */
  private drawn(): Frame[] {
    const path = this.frames();
    if (!this.spec.bodyRadius || path.length < 2) return path;
    const most = 3 / (this.spec.bodyRadius * this.spec.length * (this.spec.reach ?? 1.15)); // radians per 3 px
    // the way each 3 px step of the path points (from one body point to the one before it): it changes smoothly as
    // the body glides along the path (a trail segment's own direction would jump from one segment to the next)
    const step = (k: number) => Math.atan2(path[k - 1]!.py - path[k]!.py, path[k - 1]!.px - path[k]!.px);
    let heading = step(1);
    const out: Frame[] = [];
    let px = path[0]!.px;
    let py = path[0]!.py;
    for (let k = 0; k < path.length; k++) {
      if (k > 0) {
        let d = step(k) - heading;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        heading += Math.max(-most, Math.min(most, d));
        px -= Math.cos(heading) * 3;
        py -= Math.sin(heading) * 3;
      }
      out.push({ px, py, nx: -Math.sin(heading), ny: Math.cos(heading) });
    }
    return out;
  }

  /** Rasterise the body from the screen side: every tile near the body is sampled at 3×3 points; each point is
   *  taken back into the body's own frame (its nearest place on the bent spine: how far along, how far across) and
   *  tested against the shape. So a tile's coverage is exact at any angle and on any curve, and the outline stays the
   *  same from frame to frame. (Pushing a body-frame lattice of samples onto the screen instead spreads them apart on
   *  the outside of a curve and bunches them on the inside, and turned lattices beat against the tile grid: tiles
   *  near the coverage thresholds then pop in and out every frame.) */
  private fillGrid(grid: CellGrid, frames: Frame[], w: World) {
    const { length: L, seed, wave } = this.spec;
    const n0 = this.baked.length;
    const baked = this.baked[n0 > 1 ? Math.floor(((((this.beatPhase / (Math.PI * 2)) % 1) + 1) % 1) * n0) % n0 : 0]!;
    const { width, shade, tone } = baked;
    const nTones = this.spec.look.ramps.length;
    const n = frames.length;
    // the spine as drawn: the path, bent sideways by the tail's travelling wave; a point every 3 px from the head
    const sx = new Float64Array(n);
    const sy = new Float64Array(n);
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (let k = 0; k < n; k++) {
      const f = frames[k]!;
      const u = (k * 3) / L;
      const off = this.still ? 0 : Math.sin(this.beat - u * 5) * wave.amp * u * u;
      sx[k] = f.px + f.nx * off;
      sy[k] = f.py + f.ny * off;
      x0 = Math.min(x0, sx[k]!);
      x1 = Math.max(x1, sx[k]!);
      y0 = Math.min(y0, sy[k]!);
      y1 = Math.max(y1, sy[k]!);
    }
    // seen from the side mid-roll the body is edge-on: keep it a sliver, never nothing
    const flap = this.spec.flap ? 1 - this.spec.flap.amp * (0.5 + 0.5 * Math.sin(this.beatPhase)) : 1; // wings beating
    const side = Math.sign(this.side || 1) * Math.max(0.2, Math.abs(this.side)) * flap;
    const dc = devCell(w);
    const tile = dc / w.dpr; // CSS px
    const weight = ((this.spec.look.fill ?? FULL) / 9) * (this.spec.coverage ?? 1); // nine samples: a full tile
    // which tiles can be touched at all: those near a spine point (every 4th), within the shape's reach there
    const COARSE = 4;
    const slack = tile * 0.75 + COARSE * 1.5 + 1;
    const pad = this.spec.extent + slack;
    // tiles are counted from the grid's origin (the head, when the grid moves with the animal)
    const X0 = grid.ox / w.dpr;
    const Y0 = grid.oy / w.dpr;
    const g0x = Math.floor((x0 - pad - X0) / tile);
    const g0y = Math.floor((y0 - pad - Y0) / tile);
    const cols = Math.floor((x1 + pad - X0) / tile) - g0x + 1;
    const rows = Math.floor((y1 + pad - Y0) / tile) - g0y + 1;
    const near = new Float64Array(cols * rows).fill(Infinity); // squared distance to the nearest spine point that reaches it
    const nearK = new Int32Array(cols * rows);
    for (let k = 0; k < n; k += COARSE) {
      const r = width[Math.min(width.length - 1, k)]! * Math.abs(side) + slack;
      const ax = Math.max(0, Math.floor((sx[k]! - r - X0) / tile) - g0x);
      const bx = Math.min(cols - 1, Math.floor((sx[k]! + r - X0) / tile) - g0x);
      const ay = Math.max(0, Math.floor((sy[k]! - r - Y0) / tile) - g0y);
      const by = Math.min(rows - 1, Math.floor((sy[k]! + r - Y0) / tile) - g0y);
      for (let cx = ax; cx <= bx; cx++) {
        for (let cy = ay; cy <= by; cy++) {
          const d2 = (X0 + (g0x + cx + 0.5) * tile - sx[k]!) ** 2 + (Y0 + (g0y + cy + 0.5) * tile - sy[k]!) ** 2;
          const i = cy * cols + cx;
          if (d2 < r * r && d2 < near[i]!) {
            near[i] = d2;
            nearK[i] = k;
          }
        }
      }
    }
    // the spine's segments: direction and 1 / length²
    const ex = new Float64Array(n);
    const ey = new Float64Array(n);
    const il2 = new Float64Array(n);
    const il = new Float64Array(n);
    for (let k = 0; k < n - 1; k++) {
      ex[k] = sx[k + 1]! - sx[k]!;
      ey[k] = sy[k + 1]! - sy[k]!;
      const len2 = ex[k]! * ex[k]! + ey[k]! * ey[k]! || 1e-9;
      il2[k] = 1 / len2;
      il[k] = Math.sqrt(il2[k]!);
    }
    // the nearest place on the spine to (qx, qy), searched among segments lo..hi (past the head and the tail end,
    // the spine carries straight on): how far along (px), how far across (+ = to the left of the way it swims)
    const res = new Float64Array(3); // along, across, segment
    // the nearest place on the spine to (qx, qy), walking along it from segment k: on to the next segment while the
    // point lies beyond this one's end, never turning back (a point just outside a bend lies beyond both segments
    // there: it belongs to the joint). Past the head and the tail end, the spine carries straight on.
    const nearest = (qx: number, qy: number, k: number) => {
      let way = 0;
      let t = 0;
      for (let guard = 0; guard < 32; guard++) {
        t = ((qx - sx[k]!) * ex[k]! + (qy - sy[k]!) * ey[k]!) * il2[k]!;
        if (t < 0 && k > 0 && way <= 0) {
          k--;
          way = -1;
        } else if (t > 1 && k < n - 2 && way >= 0) {
          k++;
          way = 1;
        } else break;
      }
      if (t < 0 && k > 0) t = 0;
      else if (t > 1 && k < n - 2) t = 1;
      const px = qx - sx[k]! - ex[k]! * t;
      const py = qy - sy[k]! - ey[k]! * t;
      res[0] = (k + t) * 3;
      res[1] = (ey[k]! * px - ex[k]! * py) * il[k]!; // + to the left of the way it swims (the spine runs head → tail)
      res[2] = k;
    };
    // The head is rigid: the front of the body (snout, a hammerhead's hammer) is placed in straight coordinates from
    // the head, along the way it points; only the body behind it bends. (Placed by the nearest point of the bent
    // spine instead, a hammer's tip on the inside of a turn finds a point further back on the body and slides back
    // along the bend: the hammer turned into a stick.) The front is short, so where the two meet the curve is slight.
    const rigid = L * RIGID_HEAD;
    const back = Math.min(n - 1, 3); // the head's way: from a few px back along the spine to the head
    const hlen = Math.hypot(sx[0]! - sx[back]!, sy[0]! - sy[back]!) || 1;
    const fx = (sx[0]! - sx[back]!) / hlen; // forward
    const fy = (sy[0]! - sy[back]!) / hlen;
    const place = (qx: number, qy: number, k: number) => {
      const px = qx - sx[0]!;
      const py = qy - sy[0]!;
      const along = -(px * fx + py * fy); // px behind the head
      if (along <= rigid && n > 1) {
        res[0] = along;
        res[1] = fx * py - fy * px; // + to the left of the way it swims, as nearest() measures it
        res[2] = 0;
        return;
      }
      nearest(qx, qy, k);
    };
    for (let i = 0; i < near.length; i++) {
      if (near[i] === Infinity) continue;
      const gx = g0x + (i % cols);
      const gy = g0y + Math.floor(i / cols);
      // the tile's middle first, from the spine point that reached it; then its samples, from there
      place(X0 + (gx + 0.5) * tile, Y0 + (gy + 0.5) * tile, Math.min(n - 2, nearK[i]!));
      // a tile wholly to the side of the shape there: nothing to test (the reach is the most within ±12 px along)
      if (Math.abs(res[1]!) - tile * 0.75 > width[Math.max(0, Math.min(width.length - 1, Math.round(res[0]! / 3)))]! * Math.abs(side)) continue;
      // the dither belongs to the tile, not the body: a tile's look then changes only when the shading or outline
      // under it does. (A body-attached texture, resampled onto the tiles as the body slides, changes about a
      // third of the tiles every frame: characters seem to vanish and reappear all over a swimming animal.)
      const noise = hash2(gx * 3 + seed * 131, gy * 5 + seed * 71);
      const k0 = res[2]!;
      let count = 0;
      let sum = 0;
      const tones = new Array<number>(nTones).fill(0);
      for (let s = 0; s < 9; s++) {
        if (s > 0) place(X0 + (gx + SUB_X[s]!) * tile, Y0 + (gy + SUB_Y[s]!) * tile, Math.max(k0, 0));
        const c = baked.at(res[0]!, res[1]! / side);
        if (c < 0) continue;
        count++;
        sum += shade[c]!;
        tones[tone[c]!]! += weight;
      }
      if (count) grid.tile(gx, gy, count * weight, sum * weight, tones, noise);
    }
  }

  /** Dots in the cells the tail just swept through (under the body itself nothing is drawn). */
  private drawWake(ctx: CanvasRenderingContext2D, w: World, frames: Frame[], grid: CellGrid) {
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
      if (age < 0.15 || under(grid, ((d.gx + 0.5) * dc) / w.dpr, ((d.gy + 0.5) * dc) / w.dpr)) continue; // still under the body
      ctx.fillStyle = rgba(d.c, 0.9 * (1 - age / WAKE_LIFE));
      ctx.fillRect(d.gx * dc + Math.floor((dc - size) / 2), d.gy * dc + Math.floor((dc - size) / 2), size, size);
    }
    ctx.restore();
  }

  /** The body as drawn now (worked out once per step). */
  private bodyNow(): Frame[] {
    return (this.body ??= this.drawn());
  }

  /** This frame's tiles (worked out once per frame: the shadow and the body share them). */
  private tiles(w: World): { grid: CellGrid; frames: Frame[] } | null {
    if (this.cache && this.cache.t === w.t && this.cache.dpr === w.dpr) return this.cache;
    const frames = this.bodyNow();
    if (frames.length < 2) return null;
    const grid = new CellGrid(w, this.spec.look.ramps.length, { x: this.x, y: this.y });
    this.fillGrid(grid, frames, w);
    this.cache = { t: w.t, dpr: w.dpr, grid, frames };
    return this.cache;
  }

  /** Its shadow on the seabed: the same tiles, offset by its height (whole tiles, so the shadow stays crisp), dark
   *  and see-through, with no characters. Deeper or smaller animals sit lower: a smaller offset. */
  drawShadow(ctx: CanvasRenderingContext2D, w: World) {
    const sh = this.spec.shadow;
    const t = sh && this.tiles(w);
    if (!sh || !t) return;
    const dc = devCell(w);
    const ox = Math.round((sh.dx * w.dpr) / dc) * dc;
    const oy = Math.round((sh.dy * w.dpr) / dc) * dc;
    const full = this.spec.look.fill ?? FULL;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.spec.alpha) ctx.globalAlpha *= this.spec.alpha;
    for (const c of t.grid.cells.values()) {
      const density = Math.min(1, c.n / full);
      if (density < 0.3) continue;
      ctx.fillStyle = `rgba(70,62,48,${(sh.alpha * density).toFixed(3)})`;
      ctx.fillRect(t.grid.ox + c.gx * dc + ox, t.grid.oy + c.gy * dc + oy, dc, dc);
    }
    ctx.restore();
  }

  /** A point on or beside the body as drawn: u along it (0 head .. 1 tail; below 0 ahead of the snout), v across it
   *  (px, + to its left). Riders (remoras, pilot fish) keep to such a point. */
  bodyAt(u: number, v: number): { x: number; y: number; angle: number } {
    const frames = this.bodyNow();
    const f0 = frames[0];
    if (!f0) return { x: this.x, y: this.y, angle: this.angle };
    if (u <= 0) {
      const d = -u * this.spec.length;
      return { x: f0.px + Math.cos(this.angle) * d + f0.nx * v, y: f0.py + Math.sin(this.angle) * d + f0.ny * v, angle: this.angle };
    }
    const f = frames[Math.min(frames.length - 1, Math.round((u * this.spec.length) / 3))]!;
    return { x: f.px + f.nx * v, y: f.py + f.ny * v, angle: Math.atan2(-f.nx, f.ny) };
  }

  /** Leave two marks where the arms of its V-wake start (beside the body, behind the pectoral fins), each spreading
   *  outward at the Kelvin rate as it swims on: together they draw the V behind it. Only at speed. */
  private depositWake(w: World, speed: number) {
    const frames = this.bodyNow();
    const f = frames[Math.min(frames.length - 1, Math.round((this.spec.length * 0.32) / 3))];
    this.kelvinMarks = this.kelvinMarks.filter((m) => w.t - m.born < KELVIN_LIFE);
    if (!f || speed < 30 || this.kelvinMarks.length > 160) return;
    const spread = speed * KELVIN;
    const back = this.angle + Math.PI;
    for (const side of [1, -1]) {
      const off = this.spec.halfWidth * 1.15;
      this.kelvinMarks.push({
        x: f.px + f.nx * off * side,
        y: f.py + f.ny * off * side,
        vx: f.nx * spread * side,
        vy: f.ny * spread * side,
        born: w.t,
        glyph: bladeGlyph(back + side * 0.34),
      });
    }
  }

  private drawKelvin(ctx: CanvasRenderingContext2D, w: World, grid: CellGrid) {
    const c = this.spec.kelvin;
    if (!c || !this.kelvinMarks.length || w.still) return;
    ctx.save();
    const dc = glyphMode(ctx, w, 500);
    const seen = new Set<number>();
    const fast = Math.max(0.25, Math.min(1, (Math.hypot(this.vx, this.vy) - 30) / 45));
    for (let i = this.kelvinMarks.length - 1; i >= 0; i--) {
      const m = this.kelvinMarks[i]!;
      const age = w.t - m.born;
      if (age < 0.2) continue; // still beside the body
      const x = m.x + m.vx * age;
      const y = m.y + m.vy * age;
      const gx = Math.floor((x * w.dpr) / dc);
      const gy = Math.floor((y * w.dpr) / dc);
      const key = (gy + 64) * 4096 + (gx + 64);
      if (seen.has(key) || under(grid, x, y)) continue;
      seen.add(key);
      if (hash2(gx * 7, gy * 3) > 0.6) continue; // a broken line, like wavelets
      ctx.fillStyle = rgba(c, 0.55 * fast * (1 - age / KELVIN_LIFE));
      ctx.fillText(m.glyph, gx * dc + Math.floor(dc / 2), gy * dc + Math.floor(dc / 2) + 1);
    }
    ctx.restore();
  }

  draw(ctx: CanvasRenderingContext2D, w: World) {
    const t = this.tiles(w);
    if (!t) return;
    const { frames, grid } = t;
    ctx.save();
    if (this.spec.alpha) ctx.globalAlpha *= this.spec.alpha;
    if (this.under > 0.01) ctx.globalAlpha *= 1 - 0.55 * this.under; // beneath a bigger one: deeper, dimmer
    if (this.spec.shadow && !this.shadowLayered) this.drawShadow(ctx, w);
    if (this.spec.kelvin) this.drawKelvin(ctx, w, grid);
    if (this.spec.wake) this.drawWake(ctx, w, frames, grid);
    drawCells(ctx, w, grid, this.spec.look, this.still ? undefined : this.shown);
    ctx.restore();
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
        ctx.fillStyle = rgba(this.spec.bubbles, 0.85 * fade);
        ctx.fillText(b.ch, Math.round(b.x * w.dpr), Math.round(b.y * w.dpr)); // gliding, a device pixel at a time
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
  // the same size, so whichever kind each one is, the big one looks big and the small one small (the tiger is
  // broader; the thresher's body a little shorter, for the long whip of a tail behind it)
  reef: { width: 0.12, reach: 1.13, speed: [64, 84], size: 1 },
  hammerhead: { width: 0.11, reach: 1.13, speed: [58, 76], size: 1 },
  tiger: { width: 0.135, reach: 1.13, speed: [52, 68], size: 1 },
  thresher: { width: 0.105, reach: 1.36, speed: [70, 92], size: 0.96 },
};

/** A shark seen from above, in its own frame (see Shape), and how far it reaches to either side. */
function sharkShape(L: number, kind: SharkKind): { shape: Shape; extent: number } {
  const { width, reach } = SHARK_SHAPE[kind];
  const W = L * width;
  const hammer = kind === 'hammerhead';
  const outline = (u: number) => {
    // the hammer: deep enough (≈ a tenth of the body) to stay a solid bar of tiles at the sizes it's drawn
    if (hammer && u >= 0.005 && u < 0.105) return W * 1.7;
    if (hammer && u >= 0.105 && u < 0.16) return W * 0.55; // the neck behind it
    if (u < 0.09) return W * 0.62 * Math.sqrt(Math.max(0, u) / 0.09); // rounded snout
    if (u < 0.3) return W * (0.62 + 0.38 * ((u - 0.09) / 0.21));
    if (u < 0.88) return W * (1 - 0.86 * Math.pow((u - 0.3) / 0.58, 1.15));
    return W * 0.14 * Math.max(0.3, 1 - (u - 0.88) / (reach - 0.88)); // the tail, seen from above: a thin blade
  };
  // never thinner than a tile: a blade narrower than that only half-covers the tiles it crosses, and they'd come
  // and go as it moves; a tile wide, it reads as a steady line of tiles
  const hw = (u: number) => (u > 0.05 ? Math.max(CELL * 0.5, outline(u)) : outline(u));
  // fins on both sides: [root front u, root back u, tip u, tip reach beyond the body (× W)]
  const fins: [number, number, number, number][] = [
    [0.2, 0.42, 0.5, 1.7], // pectoral: a broad base, swept back
    [0.6, 0.7, 0.76, 0.5], // pelvic
  ];
  // root front, root back, tip (which trails behind the base)
  const finTriangles = fins.map(([f0, f1, ft, out]): [number[], number[], number[]] => [
    [L * f0, hw(f0) * 0.6],
    [L * f1, hw(f1) * 0.6],
    [L * ft, hw(f1) + W * out],
  ]);
  const extent = Math.max(W * 1.7, ...finTriangles.map(([, , c]) => c[1]!));
  // the thresher's long upper tail lobe curves like a scythe (to its left), rather than running straight on
  const sweep = (u: number) => (kind === 'thresher' && u > 0.88 ? W * 1.9 * ((u - 0.88) / (reach - 0.88)) ** 2 : 0);
  const shape: Shape = (x, y0) => {
    const u = x / L;
    if (u < 0 || u > reach) return null;
    const y = y0 - sweep(u);
    const ay = Math.abs(y);
    const half = hw(u);
    // pales toward the tail, and the tail itself is pale: a fin seen edge-on, not a dark stick of tiles
    const fade = u > 0.88 ? 0.42 : u > 0.75 ? 1 - 0.35 * Math.min(1, (u - 0.75) / 0.4) : 1;
    if (u <= reach && ay <= half) {
      const rim = hammer && u < 0.105 && ay > W * 1.45; // eyes at the ends of the hammer
      const eye = !hammer && Math.abs(u - 0.1) < 0.018 && Math.abs(ay - half * 0.72) < W * 0.12;
      if (rim || eye) return [1, 0];
      let shade = 0.84 - 0.5 * (ay / (half + 1e-6)); // a dark back along the spine, lighter flanks
      if (u > 0.34 && u < 0.48 && ay < W * 0.18) shade = 1; // the dorsal fin, seen from above
      if (u < 0.05 && !hammer) shade -= 0.15; // the snout catches the light
      if (kind === 'tiger' && u > 0.2 && u < 0.85 && Math.sin((u * L) / 7) > 0.55 && ay < half * 0.8) shade += 0.3; // stripes
      return [shade * fade, 0];
    }
    for (const [a, b, c] of finTriangles) if (x >= a[0]! - 2 && x <= c[0]! + 2 && inTriangle(x, ay, a, b, c)) return [0.62 * fade, 0];
    return null;
  };
  return { shape, extent };
}

let seedCounter = 1;

export const shark = (
  w: World,
  scale: number,
  pose?: { x: number; y: number; angle: number },
  kind: SharkKind = 'reef',
  palette = 0,
  opts: { ghost?: number; world?: boolean } = {},
) => {
  const shape = SHARK_SHAPE[kind];
  const L = Math.min(w.w * 0.9, 380) * scale * shape.size;
  const look = { ...SHARK_BASE, ramps: [SHARK_PALETTES[palette % SHARK_PALETTES.length]!] };
  if (opts.ghost) {
    // far below: only its fully covered tiles show, as sparse dashes; slow; no wake or bubbles
    return new Swimmer(w, {
      length: L,
      ...sharkShape(L, kind),
      seed: seedCounter++,
      coverage: 0.5,
      speed: [shape.speed[0] * 0.5, shape.speed[1] * 0.5],
      turnRadius: L * 0.8,
      wave: { amp: L * 0.06, freq: 3 },
      sideView: false,
      look: { ...look, ghost: opts.ghost },
      halfWidth: L * shape.width,
      reach: shape.reach,
      bodyRadius: 0.55,
    });
  }
  // the sunlit-shallows scene: a shadow on the sand (bigger sharks swim higher: a longer one), and a V-wake
  const world = opts.world ? { shadow: { dx: 10 + 22 * scale, dy: 14 + 26 * scale, alpha: 0.085 }, kelvin: [70, 150, 150] as RGB } : {};
  return new Swimmer(
    w,
    {
      length: L,
      ...sharkShape(L, kind),
      seed: seedCounter++,
      speed: shape.speed,
      turnRadius: L * 0.8, // cruising arcs; it turns tighter (down to STEER.tightest) only to get out of the way
      wave: { amp: L * (kind === 'thresher' ? 0.1 : 0.07), freq: 4.2 },
      sideView: false,
      look,
      ...world,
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
      // seen from above a shark is stiff: curled tighter than this (head to tail end it bends at most about 100°) it
      // stops reading as a shark
      bodyRadius: 0.55,
    },
    pose,
  );
};

// ---------------------------------------------------------------- visitors: a manta ray, a sea turtle (from above)
const MANTA_LOOK: Look = {
  ramps: [
    [
      [118, 126, 138],
      [92, 100, 114],
      [68, 76, 90],
      [46, 52, 66],
      [28, 32, 44],
    ], // the dark back
    [
      [246, 246, 242],
      [222, 224, 220],
      [196, 200, 198],
    ], // the white shoulder patches
  ],
  ink: { dark: [30, 34, 44], light: [240, 242, 246] },
  edge: [80, 88, 100],
  dither: 0.4,
};

/** A manta from above: a broad diamond of a disc with swept, pointed wings, two horn-like cephalic fins at the
 *  front, white chevrons on the shoulders (as on a real oceanic manta's back), a thin tail. */
function mantaShape(L: number): { shape: Shape; extent: number } {
  const S = L * 0.92; // half the wingspan
  const half = (u: number) => {
    if (u < 0.06 || u > 0.64) return 0;
    if (u < 0.36) return S * (0.18 + 0.82 * Math.sin(((u - 0.06) / 0.3) * (Math.PI / 2)) ** 0.8); // the leading edge
    return S * (1 - (u - 0.36) / 0.28) ** 1.4; // the swept-back trailing edge
  };
  const shape: Shape = (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    // cephalic fins: two lobes ahead of the mouth
    if (u >= 0 && u < 0.13 && ay > S * 0.08 && ay < S * 0.2) return [0.8, 0];
    if (u > 0.6 && u < 1.15 && ay < Math.max(CELL * 0.5, L * 0.012)) return [0.7, 0]; // the tail
    const h = half(u);
    if (ay > h || h === 0) return null;
    // the white chevrons: a band across each shoulder, slanting back
    const chevron = u > 0.13 && u < 0.38 && ay > S * 0.14 && ay < S * 0.55 && Math.abs(u - 0.12 - (ay / S) * 0.3) < 0.075;
    if (chevron) return [0.25, 1];
    return [0.55 + 0.35 * (ay / (h + 1e-6)), 0]; // darker toward the wingtips
  };
  return { shape, extent: S + CELL };
}

export const manta = (w: World, pose?: { x: number; y: number; angle: number }) => {
  const L = Math.min(w.w * 0.9, 380) * 0.44;
  return new Swimmer(w, {
    length: L,
    ...mantaShape(L),
    seed: seedCounter++,
    speed: [32, 40],
    turnRadius: L * 3,
    wave: { amp: L * 0.015, freq: 1 },
    sideView: false,
    look: MANTA_LOOK,
    halfWidth: L * 0.9,
    reach: 1.15,
    transit: true,
    flap: { amp: 0.28, freq: 0.55 }, // slow, deep wingbeats
    alpha: 0.82, // deeper than the sharks
    shadow: { dx: 6, dy: 8, alpha: 0.12 },
  }, pose);
};

const TURTLE_LOOK: Look = {
  ramps: [
    [
      [196, 176, 120],
      [164, 142, 88],
      [134, 112, 66],
      [104, 86, 50],
      [72, 58, 36],
    ], // the shell
    [
      [150, 140, 116],
      [120, 110, 88],
      [92, 84, 66],
    ], // head and flippers: grey-brown skin, darker than the shell's pale rim
  ],
  ink: { dark: [52, 40, 22], light: [246, 238, 214] },
  edge: [120, 104, 70],
  dither: 0.45,
};

/** A sea turtle from above, in one pose of its stroke (0..1): an oval shell with its scutes, a small head, long
 *  front flippers that sweep back and forth, small rear ones. */
function turtleShape(L: number, stroke: number): Shape {
  const W = L * 0.36;
  const sweep = Math.sin(stroke * Math.PI * 2); // -1 back .. 1 forward
  const flipper = (x: number, y: number, rootU: number, len: number, angle: number, width: number) => {
    // a long tapering paddle from the shell's side, pointing out and back at `angle` (radians from straight out)
    const rx = L * rootU;
    const ry = W * 0.82;
    const dx = x - rx;
    const dy = y - ry;
    const along = dx * Math.sin(angle) + dy * Math.cos(angle);
    const across = dx * Math.cos(angle) - dy * Math.sin(angle);
    return along > 0 && along < len && Math.abs(across) < width * (1 - along / (len * 1.15));
  };
  return (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    const e = ((u - 0.52) / 0.34) ** 2 + (ay / W) ** 2;
    if (e <= 1) {
      // scutes: a row down the middle and a row each side, with darker seams between
      const v = ay / W;
      const seamAcross = Math.abs(Math.sin((u - 0.18) * Math.PI * 5)) < 0.22;
      const seamAlong = Math.abs(v - 0.42) < 0.07;
      if (e > 0.82) return [0.9, 0]; // the rim
      return [seamAcross || seamAlong ? 0.85 : 0.35 + 0.25 * v, 0];
    }
    if (u >= 0.04 && u < 0.2 && ay < W * 0.3 * Math.sqrt((u - 0.04) / 0.16)) return [0.4, 1]; // the head
    if (flipper(x, ay, 0.32, L * 0.62, 1.05 - 0.45 * sweep, W * 0.3)) return [0.6, 1]; // front flippers: long, slim
    if (flipper(x, ay, 0.8, L * 0.2, 1.7 + 0.2 * sweep, W * 0.24)) return [0.5, 1]; // rear flippers
    return null;
  };
}

export const turtle = (w: World, pose?: { x: number; y: number; angle: number }) => {
  const L = Math.min(w.w * 0.9, 380) * 0.36;
  const poses = [0.25, 0.5, 0.75].map((p) => turtleShape(L, p));
  return new Swimmer(w, {
    length: L,
    shape: turtleShape(L, 0),
    poses,
    extent: L * 0.36 + L * 0.62 + CELL,
    seed: seedCounter++,
    speed: [26, 32],
    turnRadius: L * 4,
    wave: { amp: 0, freq: 1 },
    sideView: false,
    look: TURTLE_LOOK,
    halfWidth: L * 0.4,
    reach: 1.05,
    transit: true,
    flap: { amp: 0, freq: 0.7 }, // the stroke: one pose after another
    alpha: 0.9,
    shadow: { dx: 8, dy: 10, alpha: 0.13 },
  }, pose);
};

// ---------------------------------------------------------------- riders and shadows
/** A small fish that keeps to a place on a bigger animal: a remora beside its body, or a pilot fish ahead of its
 *  snout. It follows with a little lag and wobble, so it rides rather than being painted on. */
class Rider implements Actor {
  private x: number;
  private y: number;
  private phase: number;
  constructor(
    w: World,
    private host: Swimmer,
    private u: number,
    private v: number,
    private glyph: string,
    private color: RGB,
  ) {
    const p = host.bodyAt(u, v);
    this.x = p.x;
    this.y = p.y;
    this.phase = w.rand() * 6.28;
  }
  update(dt: number) {
    this.phase += dt * 3;
    const p = this.host.bodyAt(this.u, this.v + Math.sin(this.phase) * 2);
    const k = Math.min(1, dt * 7);
    this.x += (p.x - this.x) * k;
    this.y += (p.y - this.y) * k;
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    ctx.save();
    glyphMode(ctx, w, 700);
    ctx.fillStyle = rgba(this.color, 0.9);
    ctx.fillText(this.glyph, Math.round(this.x * w.dpr), Math.round(this.y * w.dpr)); // glides with its host
    ctx.restore();
  }
}

/** Draws the shadows of a group of animals before any of them, so no shadow falls across another animal. */
class ShadowLayer implements Actor {
  constructor(private animals: Swimmer[]) {
    for (const a of animals) a.shadowLayered = true;
  }
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    for (const a of this.animals) a.drawShadow(ctx, w);
  }
}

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

function koiShape(L: number, rand: () => number): Shape {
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
  return (x, y) => {
    const u = x / L;
    if (u < 0 || u > 1.3) return null;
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
  };
}

const koi = (w: World, scale: number) => {
  const L = Math.min(w.w * 0.58, 240) * scale;
  return new Swimmer(w, {
    length: L,
    shape: koiShape(L, w.rand),
    extent: L * 0.15 * 2, // the pectoral fins
    seed: seedCounter++,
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

function whaleShape(L: number): Shape {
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
  return (x, y) => {
    const u = x / L;
    if (u < 0 || u > 1.1) return null;
    const body = u <= 0.95 && y >= up(u) && y <= down(u);
    const finIndex = body ? -1 : fins.findIndex(([a, b, c]) => inTriangle(x, y, a!, b!, c!));
    if (!body && finIndex < 0) return null;
    if (finIndex === 0) return [0.35, 2];
    if (finIndex > 0) return [0.7, 0];
    if (Math.hypot(x - L * 0.17, y - W * 0.12) < W * 0.1) return [1, 0]; // eye
    if (u < 0.2 && y < up(u) * 0.55 && hash2(Math.floor(x / 6), Math.floor(y / 6)) < 0.28) return [0.1, 1]; // tubercles
    if (y > 0 && u < 0.5 && Math.floor(y / 4.5) % 2 === 0) return [0.3, 1]; // ventral grooves
    return [y < 0 ? 0.55 + 0.3 * (-y / -up(u)) : 0.4, 0];
  };
}

const whale = (w: World, scale: number, ghost?: number) => {
  const L = Math.min(w.w * 0.9, 400) * scale;
  return new Swimmer(w, {
    length: L,
    shape: whaleShape(L),
    extent: L * 0.13 * 2.8, // the long pectoral fin, below
    seed: seedCounter++,
    coverage: ghost ? 0.5 : 1, // a far animal: only its fully covered tiles show, as sparse dashes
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
  /** The school's middle now (what the sharks circle while the assistant thinks). */
  centre = { x: 0, y: 0 };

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
    this.goal = freeGoal(w, { x0: 0.08, x1: 0.92, y0: 0.08, y1: 0.92 });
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
    this.centre = { x: cx, y: cy };
    const al = Math.hypot(ax, ay) || 1;
    // the assistant thinking: the school balls up and mills in a circle (a bait ball), as fish do under predators
    const mill = w.mood ?? 0;
    const space = 22 - 8 * mill;
    // the pointer is a predator too, and so is the front of a ripple as it passes
    const pointer = w.pointer;
    this.regoal -= dt;
    if (this.regoal <= 0 || Math.hypot(this.goal.x - cx, this.goal.y - cy) < 40) this.pickGoal(w);
    const predators = this.o.predators?.() ?? [];
    for (const f of this.fish) {
      // toward the goal, along with the school, toward its middle
      const gl = Math.hypot(this.goal.x - f.x, this.goal.y - f.y) || 1;
      let dx = ((this.goal.x - f.x) / gl) * s * 0.55 * (1 - 0.7 * mill) + (ax / al) * s * 0.45 * (1 - mill) + (cx - f.x) * 0.3 * (1 + 2 * mill);
      let dy = ((this.goal.y - f.y) / gl) * s * 0.55 * (1 - 0.7 * mill) + (ay / al) * s * 0.45 * (1 - mill) + (cy - f.y) * 0.3 * (1 + 2 * mill);
      if (mill > 0.02) {
        const rx = f.x - cx;
        const ry = f.y - cy;
        const r = Math.hypot(rx, ry) || 1;
        dx += (-ry / r) * s * 0.9 * mill;
        dy += (rx / r) * s * 0.9 * mill;
      }
      // a little space between neighbours
      for (const g of this.fish) {
        if (g === f) continue;
        const ex = f.x - g.x;
        const ey = f.y - g.y;
        const d2 = ex * ex + ey * ey;
        if (d2 > 0 && d2 < space * space) {
          // loose spacing (1–2 tiles), so the school reads as an airy pattern rather than a block
          const d = Math.sqrt(d2);
          dx += (ex / d) * (space - d) * 5;
          dy += (ey / d) * (space - d) * 5;
        }
      }
      // scatter from the big animals, the pointer and a passing ripple
      if (pointer) {
        const ex = f.x - pointer.x;
        const ey = f.y - pointer.y;
        const d = Math.hypot(ex, ey);
        if (d > 0 && d < 70) {
          dx += (ex / d) * s * 3 * (1 - d / 70);
          dy += (ey / d) * s * 3 * (1 - d / 70);
        }
      }
      const wave = rippleAt(w, f.x, f.y, 20);
      if (wave) {
        const ex = f.x - wave.x;
        const ey = f.y - wave.y;
        const d = Math.hypot(ex, ey) || 1;
        dx += (ex / d) * s * 2.5;
        dy += (ey / d) * s * 2.5;
      }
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
      if (taken.has(key)) continue; // one fish per tile's worth of space: the school reads as a clean pattern
      taken.add(key);
      ctx.fillStyle = f.c;
      // each fish glides, a device pixel at a time (hopping from tile to tile, a school looked jerky)
      ctx.fillText(f.ch, Math.round(f.x * w.dpr), Math.round(f.y * w.dpr));
    }
    ctx.restore();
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
    ctx.fillText(this.ch, Math.round(this.x * w.dpr), Math.round(this.y * w.dpr)); // glides
    ctx.restore();
  }
}

// ================================================================ scenes
// Draw order = depth: drifting specks, schools of tiny fish, then the big animals (who keep clear of each other).

/** A pod: animals that steer around each other; also what the small fish flee from. They start apart: each is
 *  placed again (up to a few dozen times) until it's clear of those placed before it. */
function pod(w: World, members: Swimmer[]) {
  const apart = (a: Swimmer, b: Swimmer) => {
    const clear = (a.halfWidth + b.halfWidth) * STEER.clearance + CELL;
    return a.spine.every((p) => b.spine.every((q) => Math.hypot(p.x - q.x, p.y - q.y) > clear));
  };
  members.forEach((m, i) => {
    for (let tries = 0; tries < 40 && !members.slice(0, i).every((o) => apart(m, o)); tries++) m.place(w);
  });
  for (const m of members) m.pod = members;
  // drawn smallest first: a bigger animal swims higher (nearer the surface) and passes over a smaller one
  const drawn = [...members].sort((a, b) => a.length - b.length);
  return { members: drawn, bodies: () => members.flatMap((m) => m.spine) };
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

/** Sunlit shallows seen from above: caustic light drifting over warm sand, a seabed at the edges, a shark far
 *  below, four sharks with their shadows and wakes (remoras and pilot fish riding with the biggest), two schools of
 *  small fish, and now and then a visitor passing beneath: a manta or a sea turtle. */
export function sharks(): Scene {
  let nextVisitor = 0;
  let visitors = 0;
  return {
    alpha: 1,
    backdrop: stillBackdrop((ctx, w) => {
      gridBackdrop(ctx, w, '#f5f1e9', [70, 56, 30], 0.05);
      vignette(ctx, w, [150, 120, 80], 0.1);
    }),
    populate(w) {
      nextVisitor = w.t + between(w.rand, 25, 40); // the first one soon, so it's seen
      const actors: Actor[] = [new Caustics([255, 255, 250], [196, 180, 146], [60, 140, 150]), new Seabed(w)];
      for (let i = 0; i < Math.round((w.w * w.h) / 16000); i++) actors.push(new Drift(w, 'rgba(90,76,52,0.45)', false));
      actors.push(shark(w, 0.34, undefined, pick(w.rand, SHARK_KINDS), Math.floor(w.rand() * 4), { ghost: 0.42 }));
      // four different sharks: each kind and each colouring once, in four sizes
      const kinds = distinct(w.rand, SHARK_KINDS, SHARK_SIZES.length);
      const palettes = distinct(w.rand, [0, 1, 2, 3], SHARK_SIZES.length);
      const p = pod(w, kinds.map((k, i) => shark(w, SHARK_SIZES[i]!, undefined, k, palettes[i]!, { world: true })));
      const school = (count: number) =>
        new Boids(w, {
          count,
          glyphs: ['-', '-', '-', '-', '.', '_'],
          colors: ['rgba(28,28,28,0.72)', 'rgba(28,28,28,0.55)', 'rgba(110,110,106,0.6)'],
          speed: 70,
          predators: p.bodies,
        });
      const schools = [school(34), school(26)];
      // while the assistant thinks, the sharks circle the bigger school
      for (const m of p.members) m.focus = () => schools[0]!.centre;
      // the biggest shark: two remoras beside it, three pilot fish just ahead of its snout
      const big = p.members[p.members.length - 1]!; // drawn last: the biggest
      const hw = big.halfWidth;
      const riders = [
        new Rider(w, big, 0.42, hw * 1.3, '=', [74, 70, 64]),
        new Rider(w, big, 0.5, -hw * 1.25, '=', [74, 70, 64]),
        new Rider(w, big, -0.07, 0, '≡', [46, 56, 74]),
        new Rider(w, big, -0.03, hw * 0.75, '≡', [46, 56, 74]),
        new Rider(w, big, -0.03, -hw * 0.75, '≡', [46, 56, 74]),
      ];
      actors.push(new ShadowLayer(p.members), ...schools, ...p.members, ...riders, new Ripples([22, 100, 110]));
      return actors;
    },
    spawn(w, actors) {
      if (w.still || w.t < nextVisitor) return actors;
      if (actors.some((a) => a instanceof Swimmer && a.visitor)) {
        nextVisitor = w.t + 10; // one at a time
        return actors;
      }
      const v = (visitors++ % 2 === 0 ? manta : turtle)(w);
      nextVisitor = w.t + between(w.rand, 70, 120);
      // beneath the sharks and the fish: just before their shadows
      const at = Math.max(0, actors.findIndex((a) => a instanceof ShadowLayer));
      return [...actors.slice(0, at), v, ...actors.slice(at)];
    },
  };
}

export function koiPond(): Scene {
  return {
    alpha: 1,
    backdrop: stillBackdrop((ctx, w) => gridBackdrop(ctx, w, '#e8f1ec', [30, 70, 50], 0.05)),
    populate(w) {
      const actors: Actor[] = [new LilyPads(w)];
      for (let i = 0; i < Math.round((w.w * w.h) / 14000); i++) actors.push(new Drift(w, 'rgba(40,80,60,0.45)', false));
      const p = pod(w, [1, 0.85, 0.72].map((s) => koi(w, s)));
      actors.push(
        new Boids(w, {
          count: 22,
          glyphs: ['·', '-', '.'],
          colors: ['rgba(120,120,110,0.7)', 'rgba(214,120,70,0.75)', 'rgba(90,110,100,0.6)'],
          speed: 60,
          predators: p.bodies,
        }),
        ...p.members,
        new Ripples([200, 110, 60]),
      );
      return actors;
    },
  };
}

/** A still jelly (preview tool, tests). */
export const jelly = (w: World, pose: { x: number; y: number; heading: number; size?: number }, kind: JellyKind = 'nettle', palette: JellyPalette = 'amber') =>
  new Jelly(w, kind, palette, 1, pose);

/** Deep water at night: light rays from far above, marine snow at three depths, three small far jellies, and four
 *  of different kinds near: a sea nettle, a moon jelly, an Atolla and a little comb jelly. `abyss`: the blue-green
 *  of real deep-sea bioluminescence (blue travels furthest in seawater) instead of the amber. */
export function jellyfish(palette: JellyPalette = 'amber'): Scene {
  const abyss = palette === 'abyss';
  const paper = abyss ? '#06111a' : '#0d0c10';
  return {
    alpha: 1,
    backdrop: stillBackdrop((ctx, w) => gridBackdrop(ctx, w, paper, [255, 255, 255], 0.035)),
    populate(w) {
      const actors: Actor[] = [new LightRays(w, abyss ? [120, 200, 255] : [255, 206, 150], abyss ? 1.1 : 1)];
      actors.push(...snowfall(w, abyss ? [190, 226, 255] : [255, 196, 150], 7000));
      const far = (['moon', 'nettle', 'moon'] as const).map((k) => new Jelly(w, k, palette, 0));
      for (const j of far) j.others = far;
      const near = (['nettle', 'moon', 'atolla', 'comb'] as const).map((k) => new Jelly(w, k, palette, 1));
      for (const j of near) j.others = near;
      actors.push(...far, ...near, new Ripples(abyss ? [140, 220, 255] : [255, 200, 150], abyss ? [90, 210, 255] : [255, 176, 110]));
      return actors;
    },
  };
}

export function whales(): Scene {
  return {
    alpha: 1,
    backdrop: stillBackdrop((ctx, w) => gridBackdrop(ctx, w, '#0b1a2e', [255, 255, 255], 0.035)),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 7000); i++) actors.push(new Drift(w, 'rgba(210,228,245,0.45)', true));
      actors.push(whale(w, 0.85, 0.3)); // far away, in dashes (not part of the pod: it's at another depth)
      const p = pod(w, [whale(w, 0.78), whale(w, 0.5)]);
      actors.push(
        new Boids(w, {
          count: 30,
          glyphs: ['-', '·', '-', '.'],
          colors: ['rgba(170,205,235,0.75)', 'rgba(200,225,245,0.6)', 'rgba(130,175,215,0.7)'],
          speed: 64,
          predators: p.bodies,
        }),
        ...p.members,
        new Ripples([170, 205, 235]),
      );
      return actors;
    },
  };
}
