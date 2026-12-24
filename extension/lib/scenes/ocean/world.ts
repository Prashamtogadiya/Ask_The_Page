// Adapted from ascii-sharks by drewdi (https://github.com/stackedlol/ascii-sharks), MIT License: see LICENSE in
// this folder. Changes for AskThePage are marked "AskThePage:".

/**
 * Artificial-life sim for the hero: tiny fish schools and the sharks that hunt them.
 *
 * Fish: Reynolds boids (separation / alignment / cohesion) in Couzin-style
 * zones, with a blind spot behind each fish. Alarm spreads from fish to fish
 * through the school (a "wave of agitation"), so a whole school bolts even
 * when only its edge can see the shark. Fleeing fish break sideways around the
 * shark's path, which gives the fountain effect seen in real bait balls.
 *
 * Sharks: Reynolds steering (wander + pursuit + separation) on a
 * follow-the-leader spine. Hunger builds over time and drops when they eat.
 * They prefer fish in sparse spots, since dense schools confuse predators,
 * so stragglers get picked off. Eaten fish come back later as new schools
 * swimming in from the edges, which keeps the population steady.
 */
import { angleDiff, clamp, current, rand, randInt, random, TAU } from "./math";
import { pickSpecies, SPECIES } from "./species";

export const SHARK_NODES = 20;

export type SharkKind = "classic" | "hammerhead" | "zebra" | "tiger" | "greathammer" | "mako" | "thresher" | "nurse" | "whale";

/** Which sharks to put in the water; size is relative to the biggest. */
export type SharkSpec = { kind: SharkKind; size: number };

// The landing hero: four of the same shark at different depths.
const DEFAULT_SHARKS: SharkSpec[] = [
  { kind: "classic", size: 1 },
  { kind: "classic", size: 0.7 },
  { kind: "classic", size: 0.84 },
  { kind: "classic", size: 0.77 },
];

export interface Fish {
  x: number;
  y: number;
  vx: number;
  vy: number;
  species: number;
  /** 0 calm → 1 panicking. Spreads to neighbours. */
  alarm: number;
  alive: boolean;
  respawnAt: number;
  /** Tail-beat phase. */
  phase: number;
  /** Smoothed angular velocity (rad/s); hard turns flash silver. */
  turn: number;
  /** 0.55 far → 1 near. */
  depth: number;
  /** Rotation sense shared by a school when it mills into a bait ball. */
  millDir: 1 | -1;
}

export interface Shark {
  id: number;
  kind: SharkKind;
  length: number;
  /** Spine positions, snout first: [x0, y0, x1, y1, ...]. */
  nodes: Float32Array;
  heading: number;
  speed: number;
  /** Tail-beat phase; drives the body wave in the renderer. */
  phase: number;
  /** Smoothed angular velocity (rad/s); the shark banks its fins into turns. */
  turn: number;
  hunger: number;
  wander: number;
  orbitDir: 1 | -1;
  orbitRadius: number;
  target: Fish | null;
  retargetAt: number;
  /** 0 far / dim → 1 near / bright. */
  depth: number;
  /** AskThePage: 0 .. 1, eased: how far it has sunk beneath a bigger shark it overlaps (drawn fainter). */
  under: number;
}

/** AskThePage: a rectangle, px. */
export type Box = { x: number; y: number; w: number; h: number };

/** AskThePage: below this share of the panel free of the text, nothing keeps out of it (there's nowhere to go: the
 *  scene's fade behind the text does the work), as everywhere in AskThePage (see freeGoal). */
const MIN_FREE = 0.2;

/** AskThePage: the biggest of the four bands around `box` (above, below, left, right of it), or null when even that
 *  is under MIN_FREE of the panel. */
export function freeBand(box: Box, W: number, H: number): Box | null {
  const x0 = Math.max(0, box.x);
  const y0 = Math.max(0, box.y);
  const x1 = Math.min(W, box.x + box.w);
  const y1 = Math.min(H, box.y + box.h);
  const bands: Box[] = [
    { x: 0, y: 0, w: W, h: y0 },
    { x: 0, y: y1, w: W, h: H - y1 },
    { x: 0, y: 0, w: x0, h: H },
    { x: x1, y: 0, w: W - x1, h: H },
  ];
  let best: Box | null = null;
  for (const b of bands) if (b.w > 0 && b.h > 0 && (!best || b.w * b.h > best.w * best.h)) best = b;
  return best && best.w * best.h >= MIN_FREE * W * H ? best : null;
}

/** AskThePage: a push out of `box`: full strength (1) anywhere inside it, toward `to` (the free part of the panel:
 *  out through the nearest side might lead into a strip too small to stay in, and straight back), fading to 0 over
 *  `margin` px outside it. Written into `out` (a unit direction and its weight w). */
export function pushOut(
  x: number,
  y: number,
  box: Box,
  margin: number,
  to: { x: number; y: number },
  out: { x: number; y: number; w: number },
) {
  out.w = 0;
  if (x > box.x && x < box.x + box.w && y > box.y && y < box.y + box.h) {
    const d = Math.hypot(to.x - x, to.y - y) || 1;
    out.x = (to.x - x) / d;
    out.y = (to.y - y) / d;
    out.w = 1;
    return;
  }
  // outside: away from the nearest point of the box, fading with the distance
  const nx = clamp(x, box.x, box.x + box.w);
  const ny = clamp(y, box.y, box.y + box.h);
  const d = Math.hypot(x - nx, y - ny);
  if (d >= margin || d < 1e-6) return;
  out.x = (x - nx) / d;
  out.y = (y - ny) / d;
  out.w = 1 - d / margin;
}

/** AskThePage: how far ahead (seconds) the sharks look for each other. */
const LOOK_AHEAD = [0.35, 0.8, 1.3, 1.9, 2.5];

/** AskThePage: a shark's body half-width at s (0 snout .. 1 tail), × its length: a simple profile of their shapes
 *  (the renderer's exact outlines include fins; this is the body the others must keep clear of). */
function bodyHalf(kind: SharkKind, s: number): number {
  const w = s < 0.3 ? 0.1 : 0.015 + 0.085 * (1 - (s - 0.3) / 0.7);
  return kind === "whale" ? w * 1.2 : w;
}

export interface WorldEvent {
  kind: "eat" | "splash";
  x: number;
  y: number;
}

const FISH_SEPARATION_K = 420;
const FISH_ALIGN_K = 1.4;
const FISH_COHESION_K = 1;
const FISH_FLEE_K = 1100;
const BLIND_COS = -0.6; // ~127° either side of the heading is visible

export class World {
  width = 0;
  height = 0;
  time = 0;
  fish: Fish[] = [];
  sharks: Shark[] = [];
  events: WorldEvent[] = [];
  pointer = { x: 0, y: 0, active: false };
  /** AskThePage: an area the sharks and fish keep out of (the messages, while you read), in px; null: none. */
  avoid: Box | null = null;
  /** AskThePage: the longest a shark's base length may be (theirs: 430, for a full-window hero). */
  maxLength = 430;
  /** AskThePage: the biggest free part of the panel beside the avoided area (where the sharks patrol), worked out
   *  each step; null when nothing is avoided or the free part is too small to swim in. */
  private haven: Box | null = null;

  /** Fish neighbourhood radius; the spatial hash bucket size matches it. */
  private perception = 60;
  /** Per-species personal space in px (x, y). */
  private sepX: number[] = [];
  private sepY: number[] = [];
  private foreignSep = 40;
  private bucketCols = 0;
  private bucketRows = 0;
  private bucketHead = new Int32Array(0);
  private bucketCount = new Uint16Array(0);
  private bucketNext = new Int32Array(0);
  private lastSpawn = 0;
  private tmp = { x: 0, y: 0 };
  private push = { x: 0, y: 0, w: 0 }; // AskThePage
  private havenMid = { x: 0, y: 0 }; // AskThePage

  /**
   * fishCount overrides the area-based population (the sidebar wants a single small school).
   * clearCentre keeps a soft ellipse in the middle free for a headline; off for a plain tank.
   * contain keeps every shark wholly in frame instead of letting bodies dip off the edges.
   */
  constructor(
    private sharkSpecs: SharkSpec[] = DEFAULT_SHARKS,
    private fishCount?: number,
    public clearCentre = true, // AskThePage: public, so it can be switched off while you read
    private contain = false,
  ) {}

  /** How far every part of a contained shark keeps from the frame: fins and tail lobes reach about this far out. */
  private insetFor(length: number) {
    return length * 0.3;
  }

  /** Slide a spine so none of it lies within `inset` of the frame. */
  private fitInFrame(nodes: Float32Array, inset: number) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < SHARK_NODES; k++) {
      const x = nodes[k * 2]!;
      const y = nodes[k * 2 + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const sx = minX < inset ? inset - minX : maxX > this.width - inset ? this.width - inset - maxX : 0;
    const sy = minY < inset ? inset - minY : maxY > this.height - inset ? this.height - inset - maxY : 0;
    if (sx === 0 && sy === 0) return;
    for (let k = 0; k < SHARK_NODES; k++) {
      nodes[k * 2]! += sx;
      nodes[k * 2 + 1]! += sy;
    }
  }

  resize(width: number, height: number, cellW: number, cellH: number) {
    const first = this.width === 0;
    this.width = width;
    this.height = height;
    // Spacing is set in grid cells so every fish lands in its own cell.
    this.sepX = SPECIES.map((sp) => sp.spacing[0]! * cellW);
    this.sepY = SPECIES.map((sp) => sp.spacing[1]! * cellH);
    this.perception = Math.max(cellH * 3, cellW * 5.5);
    this.foreignSep = cellW * 3;

    if (first || this.fish.length === 0) {
      this.seed();
      return;
    }
    for (const f of this.fish) {
      f.x = clamp(f.x, 0, width);
      f.y = clamp(f.y, 0, height);
    }
  }

  seed() {
    const { width: W, height: H } = this;
    const minSide = Math.min(W, H);
    const baseLength = clamp(minSide * 0.44, Math.min(170, this.maxLength), this.maxLength);
    const sharkCount = this.sharkSpecs.length;

    this.sharks = [];
    for (let i = 0; i < sharkCount; i++) {
      const { kind, size } = this.sharkSpecs[i]!;
      const length = baseLength * size;
      const inset = this.insetFor(length);
      // Contained sharks orbit inside the inset, so the circuit itself never asks them to leave.
      const orbitRadius = this.contain
        ? Math.max(
            minSide * 0.1,
            Math.min(minSide * rand(0.28, 0.4), (H / 2 - inset - length * 0.1) / ((H / minSide) * 0.9), (W / 2 - inset) / ((W / minSide) * 0.9)),
          )
        : minSide * rand(0.28, 0.4);
      const a = (i / sharkCount) * TAU + rand(-0.4, 0.4);
      const orbitDir: 1 | -1 = i % 2 === 0 ? 1 : -1;
      const x = W / 2 + Math.cos(a) * orbitRadius * (W / minSide) * 0.9;
      // AskThePage: the circuit is stretched to the canvas's shape both ways (theirs only sideways, for a wide hero):
      // in a tall, narrow side panel a round circuit curled every shark into a C
      const y = H / 2 + Math.sin(a) * orbitRadius * (H / minSide) * 0.9;
      const heading = a + (orbitDir * Math.PI) / 2;
      const nodes = new Float32Array(SHARK_NODES * 2);
      const seg = length / (SHARK_NODES - 1);
      for (let n = 0; n < SHARK_NODES; n++) {
        nodes[n * 2]! = x - Math.cos(heading) * seg * n;
        nodes[n * 2 + 1]! = y - Math.sin(heading) * seg * n;
      }
      if (this.contain) this.fitInFrame(nodes, inset);
      this.sharks.push({
        id: i + 1,
        kind,
        length,
        nodes,
        heading,
        speed: 30,
        phase: rand(0, TAU),
        turn: 0,
        hunger: rand(0.25, 0.75),
        wander: 0,
        orbitDir,
        orbitRadius,
        target: null,
        retargetAt: 0,
        depth: clamp(size, 0, 1),
        under: 0,
      });
    }
    // Smaller (farther) sharks draw first so the big one swims over them.
    this.sharks.sort((a, b) => a.length - b.length);

    const total = this.fishCount ?? clamp(Math.round((W * H) / 4400), 85, 340);
    this.fish = [];
    while (this.fish.length < total) {
      const species = pickSpecies();
      const sp = SPECIES[species]!;
      const size = Math.min(randInt(sp.schoolSize[0]!, sp.schoolSize[1]!), total - this.fish.length);
      const millDir: 1 | -1 = random() < 0.5 ? 1 : -1;
      const cx = rand(W * 0.06, W * 0.94);
      const cy = rand(H * 0.08, H * 0.92);
      // Mostly level headings: fish cruise sideways far more than up or down.
      const dir = (random() < 0.5 ? 0 : Math.PI) + rand(-0.5, 0.5);
      for (let k = 0; k < size; k++) {
        this.fish.push({
          x: cx + rand(-1, 1) * this.sepX[species]! * Math.sqrt(size),
          y: cy + rand(-1, 1) * this.sepY[species]! * Math.sqrt(size) * 0.6,
          vx: Math.cos(dir) * sp.cruise,
          vy: Math.sin(dir) * sp.cruise,
          species,
          alarm: 0,
          alive: true,
          respawnAt: 0,
          phase: rand(0, TAU),
          turn: 0,
          depth: rand(0.55, 1),
          millDir,
        });
      }
    }
    this.bucketNext = new Int32Array(this.fish.length);
  }

  splash(x: number, y: number) {
    this.events.push({ kind: "splash", x, y });
    const r = 240;
    for (const f of this.fish) {
      if (!f.alive) continue;
      const dx = f.x - x;
      const dy = f.y - y;
      const d = Math.hypot(dx, dy);
      if (d > r || d < 1e-3) continue;
      // Flash expansion: everybody nearby bolts straight out.
      const k = (1 - d / r) * 260;
      f.vx += (dx / d) * k;
      f.vy += (dy / d) * k;
      f.alarm = 1;
    }
  }

  step(dt: number) {
    this.time += dt;
    // AskThePage
    this.haven = this.avoid ? freeBand(this.avoid, this.width, this.height) : null;
    if (this.haven) {
      this.havenMid.x = this.haven.x + this.haven.w / 2;
      this.havenMid.y = this.haven.y + this.haven.h / 2;
    }
    this.rebuildHash();
    this.stepFish(dt);
    this.stepSharks(dt);
    this.easeUnder(dt); // AskThePage
    this.respawn();
  }

  private rebuildHash() {
    const size = this.perception;
    const pad = 2;
    this.bucketCols = Math.ceil(this.width / size) + pad * 2;
    this.bucketRows = Math.ceil(this.height / size) + pad * 2;
    const n = this.bucketCols * this.bucketRows;
    if (this.bucketHead.length !== n) {
      this.bucketHead = new Int32Array(n);
      this.bucketCount = new Uint16Array(n);
    }
    this.bucketHead.fill(-1);
    this.bucketCount.fill(0);
    if (this.bucketNext.length !== this.fish.length) {
      this.bucketNext = new Int32Array(this.fish.length);
    }
    for (let i = 0; i < this.fish.length; i++) {
      const f = this.fish[i]!;
      if (!f.alive) continue;
      const b = this.bucketOf(f.x, f.y);
      this.bucketNext[i]! = this.bucketHead[b]!;
      this.bucketHead[b]! = i;
      this.bucketCount[b]!++;
    }
  }

  private bucketOf(x: number, y: number) {
    const size = this.perception;
    const c = clamp(Math.floor(x / size) + 2, 0, this.bucketCols - 1);
    const r = clamp(Math.floor(y / size) + 2, 0, this.bucketRows - 1);
    return r * this.bucketCols + c;
  }

  private stepFish(dt: number) {
    const { fish, sharks, pointer, width: W, height: H, time } = this;
    const R = this.perception;
    const R2 = R * R;
    const foreignSep = this.foreignSep;
    const size = this.perception;
    const cols = this.bucketCols;
    const rows = this.bucketRows;
    const head = this.bucketHead;
    const next = this.bucketNext;
    const cur = this.tmp;
    const calmDecay = Math.exp(-dt * 0.7);
    const contagion = Math.min(1, dt * 6);

    for (let i = 0; i < fish.length; i++) {
      const f = fish[i]!;
      if (!f.alive) continue;
      const sp = SPECIES[f.species]!;
      // Alarmed fish want more room: the school flashes apart around a
      // shark and closes back up once the threat fades.
      const spread = 1 + 1.8 * f.alarm;
      const sepX = this.sepX[f.species]! * spread;
      const sepY = this.sepY[f.species]! * spread;

      const speed = Math.hypot(f.vx, f.vy) || 1;
      const hx = f.vx / speed;
      const hy = f.vy / speed;

      let ax = 0;
      let ay = 0;
      let sx = 0;
      let sy = 0;
      let avx = 0;
      let avy = 0;
      let cx = 0;
      let cy = 0;
      let n = 0;
      let neighbourAlarm = 0;

      const bc = clamp(Math.floor(f.x / size) + 2, 0, cols - 1);
      const br = clamp(Math.floor(f.y / size) + 2, 0, rows - 1);
      for (let r = Math.max(0, br - 1); r <= Math.min(rows - 1, br + 1); r++) {
        for (let c = Math.max(0, bc - 1); c <= Math.min(cols - 1, bc + 1); c++) {
          let j = head[r * cols + c]!;
          while (j !== -1) {
            if (j !== i) {
              const o = fish[j]!;
              const dx = o.x - f.x;
              const dy = o.y - f.y;
              const d2 = dx * dx + dy * dy;
              if (d2 < R2 && d2 > 1e-6) {
                const d = Math.sqrt(d2);
                // Blind zone directly behind the fish.
                if ((dx * hx + dy * hy) / d > BLIND_COS) {
                  // Elliptical personal space: wide along x, tight along y.
                  const qx = dx / sepX;
                  const qy = dy / sepY;
                  const q2 = qx * qx + qy * qy;
                  if (q2 < 1) {
                    const q = Math.sqrt(q2) || 1e-3;
                    const k = (1 - q) / q;
                    sx -= qx * k;
                    sy -= qy * k;
                  }
                  if (o.species === f.species) {
                    avx += o.vx;
                    avy += o.vy;
                    cx += dx;
                    cy += dy;
                    n++;
                  } else if (d < foreignSep) {
                    // Different species keep their own schools.
                    const k = ((1 - d / foreignSep) / d) * 0.6;
                    sx -= dx * k;
                    sy -= dy * k;
                  }
                  if (o.alarm > neighbourAlarm) neighbourAlarm = o.alarm;
                }
              }
            }
            j = next[j]!;
          }
        }
      }

      ax += sx * FISH_SEPARATION_K;
      ay += sy * FISH_SEPARATION_K;
      if (n > 0) {
        const alignK = FISH_ALIGN_K * sp.align;
        const cohesionK = FISH_COHESION_K * sp.cohesion * (1 - 0.8 * f.alarm);
        ax += (avx / n - f.vx) * alignK + (cx / n) * cohesionK;
        ay += (avy / n - f.vy) * alignK + (cy / n) * cohesionK;
        if (sp.mill > 0) {
          // Circle the local centre: the school spins into a bait ball.
          const cl = Math.hypot(cx, cy) || 1;
          ax += (-cy / cl) * f.millDir * sp.mill * (1 - f.alarm);
          ay += (cx / cl) * f.millDir * sp.mill * (1 - f.alarm);
        }
      }

      // Predators. Distance is measured to the nearest point along the front
      // half of the shark, so fish also give the flanks a wide berth.
      let fear = 0;
      for (const sh of sharks) {
        const fearR = sh.length * 0.6 + 60;
        let best = Infinity;
        let bx = 0;
        let by = 0;
        for (let k = 0; k <= 12; k += 3) {
          const nx = sh.nodes[k * 2]!;
          const ny = sh.nodes[k * 2 + 1]!;
          const d2 = (f.x - nx) ** 2 + (f.y - ny) ** 2;
          if (d2 < best) {
            best = d2;
            bx = nx;
            by = ny;
          }
        }
        const d = Math.sqrt(best);
        if (d >= fearR || d < 1e-3) continue;
        let w = 1 - d / fearR;
        w *= w;
        const awayX = (f.x - bx) / d;
        const awayY = (f.y - by) / d;
        // Fountain effect: break to whichever side of the shark's path you're on.
        const shx = Math.cos(sh.heading);
        const shy = Math.sin(sh.heading);
        const side = shx * (f.y - sh.nodes[1]!) - shy * (f.x - sh.nodes[0]!) >= 0 ? 1 : -1;
        ax += (awayX * 0.7 - shy * side * 0.9) * FISH_FLEE_K * w;
        ay += (awayY * 0.7 + shx * side * 0.9) * FISH_FLEE_K * w;
        fear = Math.max(fear, Math.sqrt(w));
      }

      if (pointer.active) {
        const pr = 130;
        const dx = f.x - pointer.x;
        const dy = f.y - pointer.y;
        const d = Math.hypot(dx, dy);
        if (d < pr && d > 1e-3) {
          const w = (1 - d / pr) ** 2;
          ax += (dx / d) * FISH_FLEE_K * w;
          ay += (dy / d) * FISH_FLEE_K * w;
          fear = Math.max(fear, Math.sqrt(w) * 0.8);
        }
      }

      // Alarm: direct threat sets it, neighbours pass it along (slightly
      // weaker each hop), and it fades on its own.
      let alarm = Math.max(f.alarm * calmDecay, fear);
      const relayed = neighbourAlarm * 0.86;
      if (relayed > alarm) alarm += (relayed - alarm) * contagion;
      f.alarm = alarm;

      // Soft walls.
      const m = 36;
      if (f.x < m) ax += (m - f.x) * 7;
      else if (f.x > W - m) ax -= (f.x - (W - m)) * 7;
      if (f.y < m) ay += (m - f.y) * 7;
      else if (f.y > H - m) ay -= (f.y - (H - m)) * 7;
      // AskThePage: while you read, the schools keep out of the messages too (the sharks follow the fish), as long as
      // there's somewhere else to be
      if (this.haven && this.avoid) {
        const p = this.push;
        pushOut(f.x, f.y, this.avoid, 40, this.havenMid, p);
        if (p.w > 0) {
          ax += p.x * 260 * p.w;
          ay += p.y * 260 * p.w;
        }
      }

      // Ambient current and a little individual restlessness.
      current(f.x, f.y, time, cur);
      ax += cur.x * 0.5 + (random() - 0.5) * sp.jitter;
      ay += cur.y * 0.5 + (random() - 0.5) * sp.jitter;
      // Swim level, except when bolting from danger.
      ay -= f.vy * sp.verticalDrag * (1 - 0.7 * f.alarm);

      // Relax toward a preferred speed that rises with panic.
      const preferred = sp.cruise * (1 + 1.3 * f.alarm);
      ax += (preferred - speed) * hx * 1.6;
      ay += (preferred - speed) * hy * 1.6;

      const before = Math.atan2(f.vy, f.vx);
      f.vx += ax * dt;
      f.vy += ay * dt;
      const maxSpeed = sp.maxSpeed * (1 + 1.8 * f.alarm);
      const s = Math.hypot(f.vx, f.vy);
      if (s > maxSpeed) {
        f.vx *= maxSpeed / s;
        f.vy *= maxSpeed / s;
      } else if (s < sp.minSpeed && s > 1e-3) {
        f.vx *= sp.minSpeed / s;
        f.vy *= sp.minSpeed / s;
      }
      f.turn += (angleDiff(before, Math.atan2(f.vy, f.vx)) / dt - f.turn) * Math.min(1, dt * 8);
      f.phase += dt * (7 + Math.hypot(f.vx, f.vy) * 0.12);
      f.x = clamp(f.x + f.vx * dt, -60, W + 60);
      f.y = clamp(f.y + f.vy * dt, -60, H + 60);
    }
  }

  private stepSharks(dt: number) {
    const { sharks, width: W, height: H, time } = this;
    const minSide = Math.min(W, H);
    const cxW = W / 2;
    const cyW = H / 2;

    for (const sh of sharks) {
      const L = sh.length;
      const nodes = sh.nodes;
      const hx = nodes[0]!;
      const hy = nodes[1]!;

      sh.hunger = Math.min(1, sh.hunger + dt * 0.03);

      // Momentum.
      let dx = Math.cos(sh.heading);
      let dy = Math.sin(sh.heading);

      // Wander: a slowly drifting offset on a circle ahead of the snout.
      sh.wander = clamp(sh.wander + (random() - 0.5) * dt * 3.2, -1.1, 1.1);
      dx += Math.cos(sh.heading + sh.wander) * 0.45;
      dy += Math.sin(sh.heading + sh.wander) * 0.45;

      // Hunt.
      if (time >= sh.retargetAt) {
        sh.target = this.findPrey(sh);
        sh.retargetAt = time + 0.45;
      }
      const t = sh.target;
      let hunting = false;
      let closing = 0;
      if (t && t.alive && sh.hunger > 0.3) {
        // Pursuit: aim at where the fish is about to be.
        const tx = t.x + t.vx * 0.35 - hx;
        const ty = t.y + t.vy * 0.35 - hy;
        const d = Math.hypot(tx, ty) || 1;
        const w = 1.4 + 2.6 * sh.hunger;
        dx += (tx / d) * w;
        dy += (ty / d) * w;
        hunting = true;
        closing = clamp(1 - d / (L * 0.9), 0, 1);
      } else {
        // Patrol: a lazy circuit around the headline.
        // AskThePage: an ellipse in a tall panel too; while you read, around the free part of the panel instead,
        // as big as fits there
        const hv = this.haven;
        const px = hv ? hv.x + hv.w / 2 : cxW;
        const py = hv ? hv.y + hv.h / 2 : cyW;
        const sx = hv ? Math.max(1, hv.w / Math.min(hv.w, hv.h)) : W / minSide;
        const sy = hv ? Math.max(1, hv.h / Math.min(hv.w, hv.h)) : H / minSide;
        const rx = (hx - px) / sx;
        const ry = (hy - py) / sy;
        const r = Math.hypot(rx, ry) || 1;
        // in the strip beside the text there is room for one circuit: all the same way round (half of them going
        // the other way met head-on in a quarter of the frames), each in its own lane
        const lane = hv ? 0.45 + 0.55 * ((sh.id % sharks.length) / Math.max(1, sharks.length - 1)) : 1;
        const room = hv ? Math.min(hv.w, hv.h) * 0.36 * lane : Infinity;
        const dir = hv ? 1 : sh.orbitDir;
        const radius = Math.min(sh.orbitRadius, room) * (1 + 0.15 * Math.sin(time * 0.05 + sh.id));
        const radial = clamp((radius - r) / radius, -1, 1);
        dx += ((-ry / r) * dir + (rx / r) * radial * 0.9) * 0.55;
        dy += ((rx / r) * dir + (ry / r) * radial * 0.9) * 0.55;
      }

      // Give other sharks room.
      for (const other of sharks) {
        if (other === sh) continue;
        for (let k = 0; k < SHARK_NODES; k += 4) {
          const ox = hx - other.nodes[k * 2]!;
          const oy = hy - other.nodes[k * 2 + 1]!;
          const d = Math.hypot(ox, oy);
          const range = (L + other.length) * 0.45;
          if (d < range && d > 1e-3) {
            const w = (1 - d / range) * 3;
            dx += (ox / d) * w;
            dy += (oy / d) * w;
          }
        }
      }

      // AskThePage: look ahead. Where will this snout be over the next two seconds, and where will each other
      // shark's body be (carried on at its own speed)? Turn away from the earliest point of contact now, harder the
      // sooner it is, and the smaller of the two eases off and passes behind. Theirs only reacted to bodies already
      // close to the snout, so sharks met before they saw each other (bodies touching in 41% of frames in a
      // 400×760 panel).
      const yielding = this.lookAhead(sh, hx, hy, hunting);
      dx += this.tmp.x;
      dy += this.tmp.y;

      // Keep the headline mostly clear: a soft elliptical no-swim zone.
      const ex = (hx - cxW) / (W * 0.3);
      const ey = (hy - cyW) / (H * 0.16);
      const e2 = ex * ex + ey * ey;
      if (this.clearCentre && e2 < 1) {
        const e = Math.sqrt(e2) || 1e-3;
        const w = (1 - e) * (hunting ? 1 : 2.5);
        dx += (ex / e) * w;
        dy += (ey / e) * w;
      }

      // AskThePage: keep out of the messages while you read (when there's somewhere else to swim): a push out of the
      // text, as strong anywhere inside it as at its edge, fading over a short margin outside, so the sharks swim
      // the free part of the panel.
      if (this.haven && this.avoid) {
        const p = this.push;
        pushOut(hx, hy, this.avoid, L * 0.3, this.havenMid, p);
        if (p.w > 0) {
          const w = p.w * 4.5; // more than any chase (at most 4) and the others' shove (3)
          dx += p.x * w;
          dy += p.y * w;
        }
      }

      const inset = this.insetFor(L);
      if (this.contain) {
        // Containment: the whole animal stays in frame. The body swings wide of the snout's path
        // when the shark turns, so the distance to each wall is taken from whichever part of the
        // spine is nearest it; steering away from the wall draws the body after the snout, harder
        // the closer it gets, until the wall overrides the hunt.
        // AskThePage: a narrower band while you read, when the sharks share a strip beside the text: the full one
        // would push them out of the strip, onto the text (fitInFrame still keeps every body in frame)
        const band = L * (this.haven ? 0.38 : 0.65);
        let minX = hx;
        let maxX = hx;
        let minY = hy;
        let maxY = hy;
        for (let k = 1; k < SHARK_NODES; k++) {
          const x = nodes[k * 2]!;
          const y = nodes[k * 2 + 1]!;
          if (x < minX) minX = x;
          else if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          else if (y > maxY) maxY = y;
        }
        let px = 0;
        let py = 0;
        if (minX - inset < band) px += 1 - (minX - inset) / band;
        if (W - inset - maxX < band) px -= 1 - (W - inset - maxX) / band;
        if (minY - inset < band) py += 1 - (minY - inset) / band;
        if (H - inset - maxY < band) py -= 1 - (H - inset - maxY) / band;
        const m = Math.hypot(px, py);
        if (m > 1e-3) {
          // Ease in fast: most of the push arrives in the outer half of the band, so the turn
          // is made well before the line and the line itself is rarely touched.
          const w = Math.sqrt(Math.min(1, m)) * 8;
          dx += (px / m) * w;
          dy += (py / m) * w;
        }
      } else {
        // Turn back once the snout leaves the frame, so bodies dip off-screen
        // now and then but the sharks never wander away for good.
        const over = Math.max(-hx, hx - W, -hy, hy - H);
        if (over > -L * 0.05) {
          const w = clamp((over + L * 0.05) / (L * 0.35), 0, 1) * 3.5;
          const toX = cxW - hx;
          const toY = cyW - hy;
          const d = Math.hypot(toX, toY) || 1;
          dx += (toX / d) * w;
          dy += (toY / d) * w;
        }
      }

      const desired = Math.atan2(dy, dx);
      // Sharks can't pivot on the spot: the turning circle grows with speed.
      const agility = Math.min(hunting ? 1.7 + closing : 0.8, sh.speed / (L * 0.22));
      const maxTurn = agility * dt;
      const turned = clamp(angleDiff(sh.heading, desired), -maxTurn, maxTurn);
      sh.heading += turned;
      sh.turn += (turned / dt - sh.turn) * Math.min(1, dt * 3);

      const cruise = 30 + L * 0.04;
      // AskThePage: over the text while you read, it swims on with purpose, to clear it sooner
      const av = this.haven ? this.avoid : null;
      const overText = !!av && hx > av.x && hx < av.x + av.w && hy > av.y && hy < av.y + av.h;
      const targetSpeed = (hunting ? cruise * (1.45 + closing * 1.5) : cruise) * (overText ? 1.8 : 1) * yielding;
      sh.speed += (targetSpeed - sh.speed) * Math.min(1, dt * 1.1);
      sh.phase += dt * (2 + sh.speed / 24);

      nodes[0]! += Math.cos(sh.heading) * sh.speed * dt;
      nodes[1]! += Math.sin(sh.heading) * sh.speed * dt;
      if (this.contain) {
        // The line itself, should steering not have been enough.
        nodes[0]! = clamp(nodes[0]!, inset, W - inset);
        nodes[1]! = clamp(nodes[1]!, inset, H - inset);
      }

      // Follow-the-leader spine, with a stiffness limit per joint so the
      // body bends into a C at most and never folds back on itself.
      const seg = L / (SHARK_NODES - 1);
      const maxBend = 0.16;
      let prevAngle = sh.heading + Math.PI;
      for (let k = 1; k < SHARK_NODES; k++) {
        const px = nodes[(k - 1) * 2]!;
        const py = nodes[(k - 1) * 2 + 1]!;
        let angle = Math.atan2(nodes[k * 2 + 1]! - py, nodes[k * 2]! - px);
        angle = prevAngle + clamp(angleDiff(prevAngle, angle), -maxBend, maxBend);
        nodes[k * 2]! = px + Math.cos(angle) * seg;
        nodes[k * 2 + 1]! = py + Math.sin(angle) * seg;
        prevAngle = angle;
      }
      // Last resort for a tail that swings past the line: slide the whole body in.
      if (this.contain) this.fitInFrame(nodes, inset);

      // Feed.
      if (sh.hunger > 0.15) {
        const mouthR = L * 0.05 + 8;
        const mx = nodes[0]!;
        const my = nodes[1]!;
        for (const f of this.fish) {
          if (!f.alive) continue;
          if ((f.x - mx) ** 2 + (f.y - my) ** 2 < mouthR * mouthR) {
            f.alive = false;
            f.respawnAt = time + rand(3, 8);
            sh.hunger = Math.max(0, sh.hunger - 0.16);
            this.events.push({ kind: "eat", x: f.x, y: f.y });
          }
        }
      }
    }
  }

  /**
   * Pick prey in the shark's forward cone, preferring close fish in sparse
   * buckets (stragglers) over fish buried in a dense school.
   */
  /** AskThePage: a shark whose body overlaps a bigger one's sinks beneath it (eased over about a third of a
   *  second, both ways), so the rare crossing reads as one passing under the other. */
  private easeUnder(dt: number) {
    const k = Math.min(1, dt * 3);
    for (const sh of this.sharks) {
      let beneath = 0;
      for (const o of this.sharks) {
        if (o === sh || o.length <= sh.length) continue;
        if (this.bodiesTouch(sh, o)) {
          beneath = 1;
          break;
        }
      }
      sh.under += (beneath - sh.under) * k;
    }
  }

  private bodiesTouch(a: Shark, b: Shark): boolean {
    for (let i = 0; i < SHARK_NODES; i += 2) {
      const ha = a.length * bodyHalf(a.kind, i / (SHARK_NODES - 1));
      for (let j = 0; j < SHARK_NODES; j += 2) {
        const hb = b.length * bodyHalf(b.kind, j / (SHARK_NODES - 1));
        if (Math.hypot(a.nodes[i * 2]! - b.nodes[j * 2]!, a.nodes[i * 2 + 1]! - b.nodes[j * 2 + 1]!) < ha + hb) return true;
      }
    }
    return false;
  }

  /** AskThePage: the look-ahead steer (see stepSharks): written into this.tmp; returns the speed factor (1, or
   *  less when giving way to a bigger shark). */
  private lookAhead(sh: Shark, hx: number, hy: number, hunting: boolean): number {
    const L = sh.length;
    const speed = Math.max(sh.speed, 24);
    const vx = Math.cos(sh.heading) * speed;
    const vy = Math.sin(sh.heading) * speed;
    const mine = L * bodyHalf(sh.kind, 0.15);
    let ax = 0;
    let ay = 0;
    let slow = 1;
    for (const other of this.sharks) {
      if (other === sh) continue;
      const ovx = Math.cos(other.heading) * other.speed;
      const ovy = Math.sin(other.heading) * other.speed;
      for (const tau of LOOK_AHEAD) {
        const px = hx + vx * tau;
        const py = hy + vy * tau;
        let gap = Infinity;
        let bx = 0;
        let by = 0;
        for (let k = 0; k < SHARK_NODES; k += 2) {
          const qx = other.nodes[k * 2]! + ovx * tau;
          const qy = other.nodes[k * 2 + 1]! + ovy * tau;
          const g = Math.hypot(px - qx, py - qy) - mine - other.length * bodyHalf(other.kind, k / (SHARK_NODES - 1)) - 6;
          if (g < gap) {
            gap = g;
            bx = qx;
            by = qy;
          }
        }
        if (gap >= 0) continue;
        const soon = 1 - tau / LOOK_AHEAD[LOOK_AHEAD.length - 1]!; // 0 (far off) .. ~0.8 (imminent)
        const d = Math.hypot(px - bx, py - by) || 1;
        const w = (1.4 + 5.8 * soon) * Math.min(1, 0.35 - gap / (L * 0.2)) * (hunting ? 1.3 : 1);
        ax += ((px - bx) / d) * w;
        ay += ((py - by) / d) * w;
        if (other.length > L) slow = Math.min(slow, 0.4 + 0.6 * (1 - soon));
        break; // the earliest contact decides
      }
    }
    this.tmp.x = ax;
    this.tmp.y = ay;
    return slow;
  }

  private findPrey(sh: Shark): Fish | null {
    const range = sh.length * 0.9 + 160;
    const hx = sh.nodes[0]!;
    const hy = sh.nodes[1]!;
    const fx = Math.cos(sh.heading);
    const fy = Math.sin(sh.heading);
    const inset = this.contain ? this.insetFor(sh.length) : 0;
    let best: Fish | null = null;
    let bestScore = Infinity;
    let currentScore = Infinity;

    for (const f of this.fish) {
      if (!f.alive) continue;
      // A contained shark can't reach fish hugging the frame; don't let them pin it to the wall.
      if (inset && (f.x < inset || f.x > this.width - inset || f.y < inset || f.y > this.height - inset)) continue;
      // AskThePage: while you read, fish over the messages are left alone (a chase would lead the shark onto the text)
      const av = this.haven ? this.avoid : null;
      if (av && f.x > av.x && f.x < av.x + av.w && f.y > av.y && f.y < av.y + av.h) continue;
      const dx = f.x - hx;
      const dy = f.y - hy;
      const d = Math.hypot(dx, dy);
      if (d > range || d < 1e-3) continue;
      const cos = (dx * fx + dy * fy) / d;
      if (cos < 0.2) continue;
      const crowd = this.bucketCount[this.bucketOf(f.x, f.y)]!;
      // AskThePage: leave fish that another shark is closer to, or already chasing nearby: two sharks diving into
      // the same school is how they ended up on top of each other (40 of every 100 frames in a narrow panel)
      let taken = 1;
      for (const o of this.sharks) {
        if (o === sh) continue;
        const chasing = o.target?.alive && o.hunger > 0.3;
        if (chasing && Math.hypot(f.x - o.target!.x, f.y - o.target!.y) < (o.length + sh.length) * 0.5) {
          taken = Infinity; // another shark is on this school: patrol instead of piling in
          break;
        }
        if (Math.hypot(f.x - o.nodes[0]!, f.y - o.nodes[1]!) < d * 0.9) taken = 3;
      }
      if (taken === Infinity) continue;
      const score = d * (1 + (1 - cos) * 0.8) * (1 + crowd * 0.07) * taken;
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
      if (f === sh.target) currentScore = score;
    }
    // Stick with the current target unless something is clearly better.
    if (sh.target && currentScore < bestScore * 1.3) return sh.target;
    return best;
  }

  private respawn() {
    const { time, width: W, height: H } = this;
    const due: Fish[] = [];
    for (const f of this.fish) if (!f.alive && f.respawnAt <= time) due.push(f);
    if (due.length === 0) return;
    if (due.length < 6 && time - this.lastSpawn < 9) return;
    this.lastSpawn = time;

    // A new school swims in from a random edge.
    const side = randInt(0, 3);
    const along = rand(0.15, 0.85);
    const x = side === 0 ? -20 : side === 1 ? W + 20 : along * W;
    const y = side === 2 ? -20 : side === 3 ? H + 20 : along * H;
    const inward = Math.atan2(H / 2 - y, W / 2 - x) + rand(-0.5, 0.5);
    const species = pickSpecies();
    const sp = SPECIES[species]!;
    const millDir: 1 | -1 = random() < 0.5 ? 1 : -1;
    for (const f of due.slice(0, sp.schoolSize[1]!)) {
      f.alive = true;
      f.species = species;
      f.alarm = 0;
      f.turn = 0;
      f.millDir = millDir;
      f.x = x + rand(-1, 1) * this.perception;
      f.y = y + rand(-1, 1) * this.perception;
      f.vx = Math.cos(inward) * sp.cruise * 1.4;
      f.vy = Math.sin(inward) * sp.cruise * 1.4;
    }
  }
}
