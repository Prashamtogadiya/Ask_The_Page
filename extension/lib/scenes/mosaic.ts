// ASCII-mosaic creatures: silhouettes rasterised every frame onto a grid of tinted tiles, each with a
// character, drawn on whole device pixels so they stay crisp at any display scale. Original shapes, in code.
//
// Swimmers (sharks, koi, whales) are a spine that follows its own trail: the head steers toward wandering
// targets with a limited turn rate, body points sit at fixed distances back along the trail, so the body
// bends through each curve; a travelling wave adds the tail sweep. Side-view animals roll instead of turning
// belly-up. Jellyfish pulse: the bell contracts, pushes them up, and the tentacles trail with a lag.
import { type Actor, between, MONO, pick, type Scene, type World } from './engine';

const CELL = 9; // CSS px per tile (device size = round(CELL * dpr))
const GLYPHS = ['.', ':', '-', '+', 'x', 'o', 's', '%', '$', '8', 'B', '#'];
type RGB = readonly [number, number, number];

interface Sample {
  x: number; // along the body (0 = head)
  y: number; // across the body
  shade: number; // 0 light .. 1 dark
  tone: number; // index into the creature's colours
}

interface Cell {
  gx: number;
  gy: number;
  n: number;
  shade: number;
  tones: number[]; // sample counts per tone
}

const devCell = (w: World) => Math.max(5, Math.round(CELL * w.dpr));

/** Accumulate world-space points (CSS px) into device-pixel grid cells. */
class CellGrid {
  cells = new Map<number, Cell>();
  constructor(
    private w: World,
    private nTones: number,
  ) {}
  add(px: number, py: number, shade: number, tone: number) {
    const dc = devCell(this.w);
    const gx = Math.floor((px * this.w.dpr) / dc);
    const gy = Math.floor((py * this.w.dpr) / dc);
    if (gx < -1 || gy < -1 || gx * dc > this.w.w * this.w.dpr + dc || gy * dc > this.w.h * this.w.dpr + dc) return;
    const key = (gy + 64) * 4096 + (gx + 64);
    let c = this.cells.get(key);
    if (!c) {
      c = { gx, gy, n: 0, shade: 0, tones: new Array(this.nTones).fill(0) };
      this.cells.set(key, c);
    }
    c.n++;
    c.shade += shade;
    c.tones[tone] = (c.tones[tone] ?? 0) + 1;
  }
}

/** Deterministic 0..1 per grid cell, so a tile keeps its variation as a creature moves over it. */
function cellHash(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

interface Look {
  tones: RGB[]; // creature colours
  ink: { dark: RGB; light: RGB };
  paper: RGB; // the backdrop: tiles fade toward it where the body is lighter
  glowEdges?: boolean; // dark themes: sparse edge cells glow in the creature's colour instead of ink
  fill?: number; // samples per tile for full density
}

/** Draw the cells crisply in device pixels: tinted tile + character. */
function drawCells(ctx: CanvasRenderingContext2D, w: World, grid: CellGrid, look: Look) {
  const dc = devCell(w);
  const full = look.fill ?? 4.8;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // device pixels: whole-pixel tiles, no blur
  ctx.font = `${Math.max(6, Math.round(dc * 0.86))}px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const c of grid.cells.values()) {
    const density = Math.min(1, c.n / full);
    const shade = c.shade / c.n;
    let tone = 0;
    for (let i = 1; i < c.tones.length; i++) if ((c.tones[i] ?? 0) > (c.tones[tone] ?? 0)) tone = i;
    const base = look.tones[tone] ?? look.tones[0]!;
    const h = cellHash(c.gx, c.gy);
    const x = c.gx * dc;
    const y = c.gy * dc;
    const cx = x + Math.floor(dc / 2);
    const cy = y + Math.floor(dc / 2) + 1;
    const g = GLYPHS[Math.min(GLYPHS.length - 1, Math.floor((density * 0.55 + shade * 0.45) * GLYPHS.length))]!;
    if (density > 0.42) {
      const k = Math.max(0.15, Math.min(1, 0.5 + 0.5 * shade + (h - 0.5) * 0.2)); // body shading + texture
      const r = Math.round(base[0] * k + look.paper[0] * (1 - k));
      const gg = Math.round(base[1] * k + look.paper[1] * (1 - k));
      const b = Math.round(base[2] * k + look.paper[2] * (1 - k));
      ctx.fillStyle = `rgba(${r},${gg},${b},${(0.55 + 0.45 * density).toFixed(2)})`;
      ctx.fillRect(x, y, dc - 1, dc - 1);
      const lum = (0.299 * r + 0.587 * gg + 0.114 * b) / 255;
      const ink = lum > 0.52 ? look.ink.dark : look.ink.light;
      ctx.fillStyle = `rgba(${ink[0]},${ink[1]},${ink[2]},${(0.6 + 0.35 * density).toFixed(2)})`;
      ctx.fillText(g, cx, cy);
    } else {
      const ink = look.glowEdges ? base : look.ink.dark;
      ctx.fillStyle = `rgba(${ink[0]},${ink[1]},${ink[2]},${(0.45 + 0.4 * density).toFixed(2)})`;
      ctx.fillText(g, cx, cy);
    }
  }
  ctx.restore();
}

/** Flat colour + crisp 1-device-pixel grid on the same pitch as the tiles. */
function gridBackdrop(ctx: CanvasRenderingContext2D, w: World, paper: string, line: string) {
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, w.w, w.h);
  const dc = devCell(w);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.strokeStyle = line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  const W = Math.ceil(w.w * w.dpr);
  const H = Math.ceil(w.h * w.dpr);
  for (let x = 0; x <= W; x += dc) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, H);
  }
  for (let y = 0; y <= H; y += dc) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(W, y + 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

function inTriangle(px: number, py: number, a: number[], b: number[], c: number[]): boolean {
  const s = (p1: number[], p2: number[], x: number, y: number) =>
    (x - p2[0]!) * (p1[1]! - p2[1]!) - (p1[0]! - p2[0]!) * (y - p2[1]!);
  const d1 = s(a, b, px, py);
  const d2 = s(b, c, px, py);
  const d3 = s(c, a, px, py);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

/** Sample a shape on a fine lattice (≈2 samples per tile edge). `at` returns [shade, tone] or null if outside. */
function lattice(x0: number, x1: number, y0: number, y1: number, at: (x: number, y: number) => [number, number] | null) {
  const out: Sample[] = [];
  const step = CELL / 2.2;
  for (let x = x0; x <= x1; x += step) {
    for (let y = y0; y <= y1; y += step) {
      const v = at(x, y);
      if (v) out.push({ x, y, shade: Math.max(0, Math.min(1, v[0])), tone: v[1] });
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
}

class Swimmer implements Actor {
  private trail: { x: number; y: number }[] = [];
  private angle: number;
  private x: number;
  private y: number;
  private side = 1;
  private target = { x: 0, y: 0 };
  private retarget = 0;
  private readonly speed: number;
  private readonly phase: number;
  private readonly still: boolean;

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
    this.phase = w.rand() * 6.28;
    this.x = pose?.x ?? between(w.rand, w.w * 0.1, w.w * 0.9);
    this.y = pose?.y ?? between(w.rand, w.h * 0.1, w.h * 0.9);
    this.angle = pose?.angle ?? w.rand() * Math.PI * 2;
    this.side = !spec.sideView || Math.cos(this.angle) >= 0 ? 1 : -1; // start upright (no roll at the start)
    for (let d = spec.length * 1.25; d >= 0; d -= 2) {
      this.trail.push({ x: this.x - Math.cos(this.angle) * d, y: this.y - Math.sin(this.angle) * d });
    }
    this.pickTarget(w);
  }

  private pickTarget(w: World) {
    // targets stay inside the panel; the body's length and the turn's arc still carry it past the edges now and then
    this.target = { x: between(w.rand, w.w * 0.15, w.w * 0.85), y: between(w.rand, w.h * 0.1, w.h * 0.9) };
    this.retarget = between(w.rand, 5, 10);
  }

  update(dt: number, w: World) {
    if (this.still) return;
    const speed = this.speed * (1 - 0.65 * w.calm); // calm: slower while you read
    this.retarget -= dt;
    const dx = this.target.x - this.x;
    const dy = this.target.y - this.y;
    if (this.retarget <= 0 || dx * dx + dy * dy < 70 * 70) this.pickTarget(w);
    let diff = Math.atan2(dy, dx) - this.angle;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    const rate = speed / this.spec.turnRadius; // the turn radius stays the same at any speed
    this.angle += Math.max(-rate * dt, Math.min(rate * dt, diff));
    if (this.spec.sideView) {
      const want = Math.cos(this.angle) >= 0 ? 1 : -1;
      this.side += (want - this.side) * Math.min(1, dt * 1.6);
    }
    this.x += Math.cos(this.angle) * speed * dt;
    this.y += Math.sin(this.angle) * speed * dt;
    const last = this.trail[this.trail.length - 1]!;
    if (Math.hypot(this.x - last.x, this.y - last.y) > 1.5) this.trail.push({ x: this.x, y: this.y });
    let length = 0;
    for (let i = this.trail.length - 1; i > 0; i--) {
      length += Math.hypot(this.trail[i]!.x - this.trail[i - 1]!.x, this.trail[i]!.y - this.trail[i - 1]!.y);
      if (length > this.spec.length * 1.2) {
        this.trail.splice(0, i - 1);
        break;
      }
    }
  }

  private frames() {
    const out: { px: number; py: number; nx: number; ny: number }[] = [];
    const want = Math.ceil((this.spec.length * 1.15) / 3) + 1;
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
    const grid = new CellGrid(w, this.spec.look.tones.length);
    const L = this.spec.length;
    for (const s of this.spec.samples) {
      const f = frames[Math.min(frames.length - 1, Math.round(s.x / 3))]!;
      const u = s.x / L;
      const wave = this.still ? 0 : Math.sin(w.t * this.spec.wave.freq + this.phase - u * 5) * this.spec.wave.amp * u * u;
      const lateral = s.y * this.side + wave;
      grid.add(f.px + f.nx * lateral, f.py + f.ny * lateral, s.shade, s.tone);
    }
    drawCells(ctx, w, grid, this.spec.look);
  }
}

// ---------------------------------------------------------------- shark (side view)
const SHARK_LOOK: Look = {
  tones: [
    [92, 102, 118],
    [126, 110, 90],
    [84, 110, 134],
  ],
  ink: { dark: [30, 34, 42], light: [236, 238, 242] },
  paper: [247, 247, 246],
};

function sharkSamples(L: number): Sample[] {
  const W = L * 0.14;
  const up = (u: number) =>
    -(u < 0.1
      ? W * 0.55 * Math.pow(u / 0.1, 0.75)
      : u < 0.36
        ? W * (0.55 + 0.4 * ((u - 0.1) / 0.26))
        : u < 0.86
          ? W * (0.95 - 0.8 * Math.pow((u - 0.36) / 0.5, 1.2))
          : W * 0.15 * Math.max(0, 1 - (u - 0.86) / 0.14));
  const down = (u: number) =>
    u < 0.12
      ? W * 0.38 * Math.pow(u / 0.12, 0.7)
      : u < 0.34
        ? W * (0.38 + 0.37 * ((u - 0.12) / 0.22))
        : u < 0.86
          ? W * (0.75 - 0.65 * Math.pow((u - 0.34) / 0.52, 1.1))
          : W * 0.1 * Math.max(0, 1 - (u - 0.86) / 0.14);
  const fins = [
    [[L * 0.32, up(0.32)], [L * 0.5, up(0.5)], [L * 0.47, up(0.47) - W * 1.35]], // first dorsal
    [[L * 0.7, up(0.7)], [L * 0.76, up(0.76)], [L * 0.77, up(0.77) - W * 0.4]], // second dorsal
    [[L * 0.22, down(0.22)], [L * 0.32, down(0.32)], [L * 0.42, down(0.4) + W * 1.15]], // pectoral
    [[L * 0.6, down(0.6)], [L * 0.66, down(0.66)], [L * 0.7, down(0.68) + W * 0.42]], // pelvic
    [[L * 0.84, up(0.84)], [L * 0.93, 0], [L * 1.12, -W * 1.55]], // tail, upper lobe
    [[L * 0.86, 0], [L * 0.93, 0], [L * 1.03, W * 0.9]], // tail, lower lobe
  ];
  return lattice(0, L * 1.13, -W * 2.6, W * 2.2, (x, y) => {
    const u = x / L;
    const body = u <= 1 && y >= up(u) && y <= down(u);
    const fin = !body && fins.some(([a, b, c]) => inTriangle(x, y, a!, b!, c!));
    if (!body && !fin) return null;
    const tone = cellHash(Math.floor(x / 13), Math.floor(y / 13)) < 0.2 ? 1 : cellHash(Math.floor(x / 11), Math.floor(y / 17)) < 0.2 ? 2 : 0;
    if (fin) return [y < 0 ? 0.9 : 0.62, tone];
    if (Math.hypot(x - L * 0.09, y + W * 0.2) < W * 0.13) return [1, 0]; // eye
    const gills = u > 0.18 && u < 0.26 && Math.abs((u - 0.18) % 0.025) < 0.006 && y > up(u) * 0.3 && y < down(u) * 0.6;
    if (gills) return [0.95, 0];
    const shade = y < 0 ? 0.6 + 0.4 * Math.min(1, -y / -up(u)) : 0.42 - 0.32 * Math.min(1, y / (down(u) + 1e-6)); // countershading
    return [shade, tone];
  });
}

export const shark = (w: World, scale: number, pose?: { x: number; y: number; angle: number }) => {
  const L = Math.min(w.w * 0.85, 360) * scale;
  return new Swimmer(
    w,
    { length: L, samples: sharkSamples(L), speed: [62, 84], turnRadius: 130, wave: { amp: L * 0.075, freq: 4.2 }, sideView: true, look: SHARK_LOOK },
    pose,
  );
};

// ---------------------------------------------------------------- koi (top view)
const KOI_LOOK: Look = {
  tones: [
    [214, 204, 186], // white (cream, so it reads against the pond)
    [238, 98, 40], // orange
    [30, 30, 34], // black
    [244, 160, 110], // fins
  ],
  ink: { dark: [44, 36, 30], light: [250, 246, 238] },
  paper: [232, 241, 236],
};

function koiSamples(L: number, rand: () => number): Sample[] {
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
  return lattice(0, L * 1.3, -W * 2.2, W * 2.2, (x, y) => {
    const u = x / L;
    const ay = Math.abs(y);
    if (u <= 0.86 && ay <= half(u)) {
      if (spots.some((s) => Math.hypot(x - s.x, y - s.y) < s.r)) return [0.95, 2];
      if (patches.some((p) => Math.hypot(x - p.x, y - p.y) < p.r)) return [0.75, 1];
      return [0.95 - 0.2 * (ay / half(u)), 0];
    }
    // pectoral fins: rounded, translucent, swept back
    const fx = (x - L * 0.3) / (W * 0.7);
    const fy = (ay - (half(0.3) + W * 0.45)) / (W * 0.55);
    if (fx * fx + fy * fy < 1) return [0.7, 3];
    // tail: a wide flowing fan with a notch in the middle
    if (u > 0.82 && u < 1.28) {
      const t = (u - 0.82) / 0.46;
      const spread = W * (0.22 + 1.15 * t);
      const notch = W * Math.max(0, (t - 0.55) * 1.3);
      if (ay <= spread && ay >= notch) return [0.55 + 0.3 * (1 - t), 3];
    }
    return null;
  });
}

const koi = (w: World, scale: number) => {
  const L = Math.min(w.w * 0.42, 190) * scale;
  return new Swimmer(w, {
    length: L,
    samples: koiSamples(L, w.rand),
    speed: [80, 110],
    turnRadius: 90,
    wave: { amp: L * 0.11, freq: 5.5 },
    sideView: false,
    look: KOI_LOOK,
  });
};

/** Static lily pads (mosaic circles with a notch) at the edges of the pond. */
class LilyPads implements Actor {
  private pads: { x: number; y: number; r: number; a: number }[];
  constructor(w: World) {
    this.pads = [
      { x: w.w * 0.04, y: w.h * 0.12, r: 34, a: 0.6 },
      { x: w.w * 0.96, y: w.h * 0.55, r: 28, a: 3.6 },
      { x: w.w * 0.12, y: w.h * 0.93, r: 40, a: 5.2 },
    ];
  }
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const grid = new CellGrid(w, 2);
    for (const p of this.pads) {
      for (let x = -p.r; x <= p.r; x += CELL / 2.2) {
        for (let y = -p.r; y <= p.r; y += CELL / 2.2) {
          const d = Math.hypot(x, y);
          if (d > p.r) continue;
          let ang = Math.atan2(y, x) - p.a;
          ang = Math.atan2(Math.sin(ang), Math.cos(ang));
          if (Math.abs(ang) < 0.28 && d > p.r * 0.1) continue; // the notch
          grid.add(p.x + x, p.y + y, 0.45 + 0.4 * (d / p.r), d < p.r * 0.85 ? 0 : 1);
        }
      }
    }
    drawCells(ctx, w, grid, {
      tones: [
        [92, 150, 96],
        [62, 118, 72],
      ],
      ink: { dark: [24, 52, 30], light: [228, 244, 226] },
      paper: [232, 241, 236],
    });
  }
}

// ---------------------------------------------------------------- whale (humpback, side view)
const WHALE_LOOK: Look = {
  tones: [
    [70, 96, 128], // back
    [196, 212, 226], // belly grooves
    [214, 226, 236], // white pectoral fins
  ],
  ink: { dark: [16, 28, 46], light: [226, 236, 246] },
  paper: [11, 26, 46],
  glowEdges: true,
};

function whaleSamples(L: number): Sample[] {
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
  return lattice(0, L * 1.1, -W * 1.6, W * 3.0, (x, y) => {
    const u = x / L;
    const body = u <= 0.95 && y >= up(u) && y <= down(u);
    const finIndex = body ? -1 : fins.findIndex(([a, b, c]) => inTriangle(x, y, a!, b!, c!));
    if (!body && finIndex < 0) return null;
    if (finIndex === 0) return [0.3, 2];
    if (finIndex > 0) return [0.85, 0];
    if (Math.hypot(x - L * 0.17, y - W * 0.12) < W * 0.1) return [1, 0]; // eye
    if (u < 0.2 && y < up(u) * 0.55 && cellHash(Math.floor(x / 6), Math.floor(y / 6)) < 0.28) return [0.2, 1]; // tubercles
    if (y > 0 && u < 0.5 && Math.floor(y / 4.5) % 2 === 0) return [0.25, 1]; // ventral grooves
    return [y < 0 ? 0.75 + 0.25 * (-y / -up(u)) : 0.55, 0];
  });
}

const whale = (w: World, scale: number) => {
  const L = Math.min(w.w * 1.05, 460) * scale;
  return new Swimmer(w, {
    length: L,
    samples: whaleSamples(L),
    speed: [38, 50],
    turnRadius: 170,
    wave: { amp: L * 0.05, freq: 1.8 },
    sideView: true,
    look: WHALE_LOOK,
  });
};

// ================================================================ jellyfish
const JELLY_LOOK: Look = {
  tones: [
    [255, 196, 120], // bell
    [255, 122, 89], // rim
    [255, 150, 70], // tentacles
  ],
  ink: { dark: [40, 22, 10], light: [255, 240, 220] },
  paper: [13, 12, 16],
  glowEdges: true,
  fill: 4.2,
};

class Jellyfish implements Actor {
  private x = 0;
  private y = 0;
  private phase = 0;
  private size = 0;
  private sway = 0;
  constructor(w: World, onScreen: boolean) {
    this.reset(w, onScreen);
  }
  private reset(w: World, onScreen: boolean) {
    this.size = between(w.rand, 30, 50);
    this.x = between(w.rand, this.size, w.w - this.size);
    this.y = onScreen ? between(w.rand, 0, w.h) : w.h + this.size * 4;
    this.phase = w.rand() * 6.28;
    this.sway = w.rand() * 6.28;
  }
  update(dt: number, w: World) {
    const slow = 1 - 0.65 * w.calm;
    this.phase += dt * 3 * slow;
    const thrust = Math.max(0, Math.sin(this.phase)); // the bell contracts → a push upward
    this.y -= (10 + 60 * thrust) * dt * slow;
    this.x += Math.sin(w.t * 0.3 + this.sway) * 6 * dt * slow;
    if (this.y < -this.size * 4.5) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const grid = new CellGrid(w, 3);
    const pulse = Math.sin(this.phase);
    const R = this.size * (1 - 0.13 * Math.max(0, pulse)); // contracts
    const H = this.size * 1.05 * (1 + 0.12 * Math.max(0, pulse)); // a tall dome
    const step = CELL / 2.2;
    // bell: a dome with a frilled rim
    for (let y = -H; y <= 0; y += step) {
      const half = R * Math.sqrt(Math.max(0, 1 - (y / H) ** 2));
      for (let x = -half; x <= half; x += step) {
        const rim = y > -H * 0.14;
        grid.add(this.x + x, this.y + y, rim ? 0.75 : 0.35 + 0.35 * (Math.abs(x) / (half + 1e-6)), rim ? 1 : 0);
      }
    }
    // tentacles: they lag behind the bell's pulse and sway
    const n = 4;
    for (let k = 0; k < n; k++) {
      const x0 = -R * 0.95 + (1.9 * R * k) / (n - 1);
      const len = this.size * (2.6 + (1.2 * ((k * 37) % 5)) / 5);
      for (let s = CELL; s <= len; s += CELL * 1.1) {
        const lag = Math.sin(this.phase - s / 16 + k * 1.7) * (2 + s * 0.12);
        grid.add(this.x + x0 * (1 + s / (len * 6)) + lag, this.y + s, 0.3, 2);
      }
    }
    // oral arms: two wavy ribbons in the middle, shorter than the tentacles
    for (const side of [-1, 1]) {
      for (let s = CELL * 0.5; s <= this.size * 1.6; s += step) {
        const lag = Math.sin(this.phase * 0.8 - s / 12 + side) * 5;
        grid.add(this.x + side * R * 0.22 + lag, this.y + s, 0.7, 1);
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
    this.ch = pick(w.rand, ['-', '-', '--', '.', '·']);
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
    ctx.font = `${Math.round(dc * 0.9)}px ${MONO}`;
    ctx.textBaseline = 'top';
    ctx.fillStyle = this.color;
    ctx.fillText(this.ch, Math.round(this.x * w.dpr), Math.round(this.y * w.dpr));
    ctx.restore();
  }
}

// ================================================================ scenes
export function sharks(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#f7f7f6', 'rgba(20,24,30,0.055)'),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 9000); i++) actors.push(new Drift(w, 'rgba(40,44,52,0.6)', false));
      actors.push(shark(w, 1), shark(w, 0.78), shark(w, 0.62));
      return actors;
    },
  };
}

export function koiPond(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#e8f1ec', 'rgba(30,70,50,0.07)'),
    populate(w) {
      const actors: Actor[] = [new LilyPads(w)];
      for (let i = 0; i < Math.round((w.w * w.h) / 14000); i++) actors.push(new Drift(w, 'rgba(40,80,60,0.45)', false));
      for (const s of [1, 0.85, 0.75, 0.65]) actors.push(koi(w, s));
      return actors;
    },
  };
}

export function jellyfish(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#0d0c10', 'rgba(255,255,255,0.045)'),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 10000); i++) actors.push(new Drift(w, 'rgba(255,190,140,0.35)', true));
      for (let i = 0; i < 3; i++) actors.push(new Jellyfish(w, true));
      return actors;
    },
  };
}

export function whales(): Scene {
  return {
    alpha: 1,
    backdrop: (ctx, w) => gridBackdrop(ctx, w, '#0b1a2e', 'rgba(255,255,255,0.045)'),
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 7000); i++) actors.push(new Drift(w, 'rgba(210,228,245,0.45)', true));
      actors.push(whale(w, 1), whale(w, 0.55));
      return actors;
    },
  };
}
