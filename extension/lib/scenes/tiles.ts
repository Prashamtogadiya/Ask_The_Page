// The tile layer every mosaic scene shares: a grid of tiles in device pixels, each a quantised colour and a
// character. Shapes are rasterised into a CellGrid; drawCells paints it crisply, with per-tile dither and
// hysteresis so edges don't flicker as animals move.
import { type AnyCanvas, makeCanvas } from './canvas';
import { MONO, type World } from './engine';

export const CELL = 11; // CSS px per tile (device size = round(CELL * dpr))
const LIGHT_GLYPHS = ['t', ';', ':', '%', 'X', 'S', 'x', '+'];
const DARK_GLYPHS = ['%', 'S', 'X', '8', '#', '@', '$', '&'];
const EDGE_GLYPHS = ['.', ',', "'", ';', '`', '.'];
export type RGB = readonly [number, number, number];
export type Ramp = readonly RGB[]; // light → dark

/** An animal's outline and markings in its own frame: x along the body (0 = head, px), y across it (px).
 *  Returns [shade 0 light .. 1 dark, tone = index into the creature's ramps], or null outside the shape. */
export type Shape = (x: number, y: number) => readonly [number, number] | null;

export interface Cell {
  gx: number;
  gy: number;
  n: number;
  shade: number;
  noise: number; // 0..1: the tile's dither
  tones: number[]; // sample counts per tone
}

export const FULL = 9 * 0.92; // samples in a fully covered tile
const HOLD = 0.12; // hysteresis: a tile keeps its look until its coverage is this far below the line (a ninth of a tile)

export const devCell = (w: World) => Math.max(5, Math.round(CELL * w.dpr));

/** Accumulate world-space points (CSS px) into device-pixel grid cells. */
/** A tile's key in a grid (tile indices from about −8000 to 8000 either way: indices relative to a moving animal
 *  can be negative), and back. */
const tileKey = (gx: number, gy: number) => (gy + 8192) * 16384 + (gx + 8192);
const keyTile = (key: number) => ({ gx: (key % 16384) - 8192, gy: Math.floor(key / 16384) - 8192 });

/** Tiles in device pixels. A grid's origin (ox, oy, device px) is where its tile (0, 0) starts: 0 for things that
 *  stay put (rocks, lily pads), and the animal's own head for a moving animal. Its tiles then travel with it, a
 *  whole device pixel at a time: each tile stays on the same part of the body, with the same character and shade,
 *  so the animal moves as one piece. (Tiles fixed to the screen instead each flip as the body's edge crosses them,
 *  one by one: a moving head looked as if its parts lagged each other.) */
export class CellGrid {
  cells = new Map<number, Cell>();
  ox = 0;
  oy = 0;
  constructor(
    private w: World,
    private nTones: number,
    origin?: { x: number; y: number }, // CSS px: the grid moves with this point (rounded to whole device pixels)
  ) {
    if (origin) {
      this.ox = Math.round(origin.x * w.dpr);
      this.oy = Math.round(origin.y * w.dpr);
    }
  }
  /** The tile under a point (CSS px). */
  at(px: number, py: number): { gx: number; gy: number } {
    const dc = devCell(this.w);
    return { gx: Math.floor((px * this.w.dpr - this.ox) / dc), gy: Math.floor((py * this.w.dpr - this.oy) / dc) };
  }
  /** Whether a tile is (roughly) on the canvas. */
  private visible(gx: number, gy: number, dc: number) {
    const x = this.ox + gx * dc;
    const y = this.oy + gy * dc;
    return x > -2 * dc && y > -2 * dc && x < this.w.w * this.w.dpr + dc && y < this.w.h * this.w.dpr + dc;
  }
  /** weight: how much this sample counts toward the tile's coverage (1 = one sample of a lattice 3 to a tile). */
  add(px: number, py: number, shade: number, tone: number, noise: number, weight = 1) {
    const dc = devCell(this.w);
    const gx = Math.floor((px * this.w.dpr - this.ox) / dc);
    const gy = Math.floor((py * this.w.dpr - this.oy) / dc);
    if (!this.visible(gx, gy, dc)) return;
    const key = tileKey(gx, gy);
    let c = this.cells.get(key);
    if (!c) {
      c = { gx, gy, n: 0, shade: 0, noise, tones: new Array(this.nTones).fill(0) };
      this.cells.set(key, c);
    }
    c.n += weight;
    c.shade += shade * weight;
    c.tones[tone] = (c.tones[tone] ?? 0) + weight;
  }
  /** A whole tile at once (gx, gy in tiles): its coverage, summed shade and coverage per tone. */
  tile(gx: number, gy: number, n: number, shade: number, tones: number[], noise: number) {
    const dc = devCell(this.w);
    if (!this.visible(gx, gy, dc)) return;
    this.cells.set(tileKey(gx, gy), { gx, gy, n, shade, noise, tones });
  }
}

/** Deterministic 0..1 for a pair of integers. */
export function hash2(x: number, y: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export interface Look {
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

const pickFrom = <T>(xs: readonly T[], r: number) => xs[Math.min(xs.length - 1, Math.floor(r * xs.length))]!;
const lum = (c: RGB) => (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
export const rgba = (c: RGB, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(2)})`;

/** What a tile looks like now, kept from frame to frame: which shade of which ramp, and the colour it shows (r, g, b,
 *  opacity), on its way to that shade. */
interface Held {
  tone: number;
  shade: number;
  now: [number, number, number, number];
  dark?: boolean; // which characters it carries: the ones for dark tiles, or for light ones
  ink: number; // 0..1: how far its character has come in since it last changed
}
const holds = new WeakMap<Map<number, number>, { t: number; tiles: Map<number, Held> }>();
const FADE_S = 0.6; // seconds: while you read, a tile takes about this long to reach a new shade
const COME_S = 0.2; // ... and a new tile, or a new character on one, this long to come in

/** Draw the cells crisply in device pixels: quantised tile + contrasting character, or a bare character.
 *  memory: what each tile showed last frame (kept up to date here). With it, a tile steps down (solid → pale →
 *  bare character) only once its coverage is clearly below the line, not the moment it dips a sample under it, and
 *  a bare character appears only where the edge has touched the tile two frames running: an edge tile then changes
 *  once as an edge passes over it, rather than flickering while the edge sits on the line.
 *  While you read (world.calm) the inside of an animal is steadied too: a tile keeps its shade until the shading under
 *  it is clearly past the next one, and then fades there. Its body bends a little all the time, and tiles that sat
 *  between two shades tipped back and forth: hundreds of small jumps a second, right beside the text. */
export function drawCells(ctx: CanvasRenderingContext2D, w: World, grid: CellGrid, look: Look, memory?: Map<number, number>) {
  const dc = devCell(w);
  const gap = Math.max(1, Math.round(w.dpr)); // ≈1 CSS px of paper between tiles
  const full = look.fill ?? FULL;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // device pixels: whole-pixel tiles, no blur
  ctx.font = `500 ${Math.max(6, Math.round(dc * 0.74))}px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const soft = look.softEdge ?? 0.22;
  const shown = memory ? new Map<number, number>() : null;
  // the steadying, with the conversation's calm: 0 leaves every tile as it always was
  const calm = memory && !w.still && !look.ghost ? Math.max(0, Math.min(1, w.calm)) : 0;
  const past = memory && calm > 0 ? holds.get(memory) : undefined;
  const held = calm > 0 ? new Map<number, Held>() : null;
  const dt = past ? w.t - past.t : 0;
  const going = past && dt >= 0 && dt < 0.5;
  const go = going ? 1 - calm * Math.exp(-dt / FADE_S) : 1; // how far a colour moves this frame
  const come = going ? 1 - calm * Math.exp(-dt / COME_S) : 1; // ... and what is new comes in
  /** The colour to paint: on its way from what the tile showed last to `to`. */
  const ease = (key: number, tone: number, shade: number, to: RGB, alpha: number): string => {
    if (!held) return rgba(to, alpha);
    const was = past?.tiles.get(key);
    const from = was ? was.now : ([to[0], to[1], to[2], 0] as Held['now']); // a new tile fades in
    const now: Held['now'] = [
      from[0] + (to[0] - from[0]) * go,
      from[1] + (to[1] - from[1]) * go,
      from[2] + (to[2] - from[2]) * go,
      from[3] + (alpha - from[3]) * come,
    ];
    held.set(key, { tone, shade, now, ink: 1 });
    return rgba([Math.round(now[0]), Math.round(now[1]), Math.round(now[2])], now[3]);
  };
  // the very first frame has nothing to go by (and may be the only one: the still frame under reduced motion)
  const primed = !!memory && memory.size > 0;
  for (const [key, c] of grid.cells) {
    const density = Math.min(1, c.n / full);
    // 3 = a solid tile, 2 = a pale edge tile, 1 = a bare character (0.5: touched, not drawn yet)
    let level = density >= 0.5 ? 3 : density >= soft ? 2 : 1;
    const before = memory?.get(key) ?? 0;
    if (before > level && before >= 2 && density >= (before === 3 ? 0.5 : soft) - HOLD * (1 + 0.6 * calm)) level = before;
    // a bare character only where the edge has touched the tile two frames running: not a one-frame speck
    if (primed && level === 1 && before === 0 && !look.ghost) level = 0.5;
    shown?.set(key, level);
    if (level < 1) continue;
    const x = grid.ox + c.gx * dc;
    const y = grid.oy + c.gy * dc;
    const cx = x + Math.floor((dc - gap) / 2);
    const cy = y + Math.floor((dc - gap) / 2) + 1;
    const r1 = hash2(c.gx, c.gy); // per tile: which character
    if (look.ghost) {
      if (r1 > 0.36 || density < 0.5) continue; // a far animal: sparse dashes centred in the cells
      ctx.fillStyle = rgba(look.edge, look.ghost);
      ctx.fillText('-', cx, cy);
      continue;
    }
    const r2 = hash2(Math.floor(c.noise * 1e6), 7); // which tiles get a tinted fill or a coloured character
    let tone = 0;
    for (let i = 1; i < c.tones.length; i++) if ((c.tones[i] ?? 0) > (c.tones[tone] ?? 0)) tone = i;
    const was = past?.tiles.get(key);
    // (a marking's edge crossing a tile: the other colour has to win clearly, by about two of its nine samples)
    if (was && was.tone !== tone && (c.tones[was.tone] ?? 0) + 0.24 * calm * c.n >= (c.tones[tone] ?? 0)) tone = was.tone;
    if (level === 3) {
      // inside the body a tile is never paper-pale (that reads as a hole); pale tiles belong to the soft edge
      const level = Math.max(0.16, Math.min(0.999, c.shade / c.n + (c.noise - 0.5) * look.dither));
      const tinted = look.accents && r2 < (look.accentRate ?? 0.03);
      const ramp = tinted ? pickFrom(look.accents!, hash2(Math.floor(c.noise * 1e6), 11)) : (look.ramps[tone] ?? look.ramps[0]!);
      let step = Math.floor(level * ramp.length);
      if (was && was.tone === tone && was.shade >= 0 && was.shade < ramp.length) {
        const within = level * ramp.length - was.shade; // 0..1: still inside the shade it shows
        if (within > -0.85 * calm && within < 1 + 0.85 * calm) step = was.shade;
      }
      const fill = ramp[step]!;
      ctx.fillStyle = ease(key, tone, step, fill, 0.95);
      ctx.fillRect(x, y, dc - gap, dc - gap);
      let dark = lum(fill) < 0.55;
      let ink = 1;
      const mine = held?.get(key);
      if (mine && was?.dark !== undefined) {
        // the character goes with the colour that shows, not the one it's heading for, and a new one fades in
        dark = lum([mine.now[0], mine.now[1], mine.now[2]]) < (was.dark ? 0.6 : 0.5);
        ink = dark === was.dark ? was.ink + (1 - was.ink) * come : come;
        mine.ink = ink;
      }
      if (mine) mine.dark = dark;
      const inkAccent = look.inkAccents && !tinted && r2 > 1 - (look.inkAccentRate ?? 0.08);
      ctx.fillStyle = inkAccent
        ? rgba(pickFrom(look.inkAccents!, hash2(Math.floor(c.noise * 1e6), 13)), 0.95 * ink)
        : rgba(dark ? look.ink.light : look.ink.dark, (dark ? 0.92 : 0.8) * ink);
      ctx.fillText(pickFrom(dark ? DARK_GLYPHS : LIGHT_GLYPHS, r1), cx, cy);
    } else if (level === 2) {
      // the soft edge: a pale, see-through tile in the animal's own colour, with a faint character
      const ramp = look.ramps[tone] ?? look.ramps[0]!;
      ctx.fillStyle = ease(
        key,
        tone,
        was?.tone === tone ? was.shade : -1,
        ramp[look.dark ? Math.floor(ramp.length / 2) : 0]!,
        look.dark ? 0.3 : 0.6,
      );
      ctx.fillRect(x, y, dc - gap, dc - gap);
      ctx.fillStyle = rgba(look.dark ? look.ink.light : look.ink.dark, look.dark ? 0.45 : 0.3);
      ctx.fillText(pickFrom(LIGHT_GLYPHS, r1), cx, cy);
    } else {
      ctx.fillStyle = rgba(look.edge, 0.55);
      ctx.fillText(pickFrom(look.edgeGlyphs ?? EDGE_GLYPHS, r1), cx, cy);
    }
  }
  if (memory && shown) {
    // and a bare character stays one frame after the edge has left it (so, shown a frame late, it lasts as long
    // as the edge touched it; only a one-frame touch never shows)
    if (!look.ghost) {
      ctx.fillStyle = rgba(look.edge, 0.55);
      for (const [key, before] of memory) {
        if (before !== 1 || grid.cells.has(key)) continue;
        const { gx, gy } = keyTile(key);
        ctx.fillText(
          pickFrom(look.edgeGlyphs ?? EDGE_GLYPHS, hash2(gx, gy)),
          grid.ox + gx * dc + Math.floor((dc - gap) / 2),
          grid.oy + gy * dc + Math.floor((dc - gap) / 2) + 1,
        );
        shown.set(key, 0.25);
      }
    }
    if (held) holds.set(memory, { t: w.t, tiles: held });
    memory.clear();
    for (const [k, v] of shown) memory.set(k, v);
  }
  ctx.restore();
}

/** Flat paper + a faint, fine grid. Like the reference: about 8 CSS px apart (finer than the tiles, so it reads
 *  as texture rather than boxes) and only ~4% darker than the paper at 2× (thinner lines on lower-density
 *  screens are drawn lighter, so they look the same). The art is what draws the eye, not the grid. */
export function gridBackdrop(ctx: CanvasRenderingContext2D, w: World, paper: string, line: RGB, strength = 0.045) {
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
export function wallPull(w: World, x: number, y: number, cos: number, sin: number, ahead: number): { level: number; angle: number } {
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

export function inTriangle(px: number, py: number, a: number[], b: number[], c: number[]): boolean {
  const s = (p1: number[], p2: number[], x: number, y: number) => (x - p2[0]!) * (p1[1]! - p2[1]!) - (p1[0]! - p2[0]!) * (y - p2[1]!);
  const d1 = s(a, b, px, py);
  const d2 = s(b, c, px, py);
  const d3 = s(c, a, px, py);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

/** A goal for an animal inside `box` (fractions of the panel). While you read it's taken away from the messages
 *  when it can be (a few tries; otherwise the one furthest out of them), so the animals gather in the empty parts
 *  of the panel. Outside reading it's simply random (the same draws as before, so seeded scenes are unchanged). */
export function freeGoal(w: World, box: { x0: number; x1: number; y0: number; y1: number }): { x: number; y: number } {
  const pick = () => ({ x: w.w * (box.x0 + w.rand() * (box.x1 - box.x0)), y: w.h * (box.y0 + w.rand() * (box.y1 - box.y0)) });
  const t = w.text;
  if (!t || w.calm < 0.5) return pick();
  const m = CELL * 2; // a little clear of the text
  // hardly any room outside the text: wander as usual (the fade behind the text keeps it readable), rather than all
  // crowding into the same sliver of the panel
  const bx0 = w.w * box.x0;
  const bx1 = w.w * box.x1;
  const by0 = w.h * box.y0;
  const by1 = w.h * box.y1;
  const ox = Math.max(0, Math.min(bx1, t.x + t.w + m) - Math.max(bx0, t.x - m));
  const oy = Math.max(0, Math.min(by1, t.y + t.h + m) - Math.max(by0, t.y - m));
  if (1 - (ox * oy) / ((bx1 - bx0) * (by1 - by0)) < 0.2) return pick();
  // how far out of the text area a point is (negative: inside, by how much)
  const out = (p: { x: number; y: number }) => {
    const dx = Math.max(t.x - m - p.x, p.x - (t.x + t.w + m));
    const dy = Math.max(t.y - m - p.y, p.y - (t.y + t.h + m));
    return dx > 0 || dy > 0 ? Math.hypot(Math.max(0, dx), Math.max(0, dy)) : Math.max(dx, dy);
  };
  let best = pick();
  let score = out(best);
  for (let i = 0; i < 9 && score <= 0; i++) {
    const c = pick();
    const s = out(c);
    if (s > score) {
      best = c;
      score = s;
    }
  }
  return best;
}

/** A backdrop that doesn't change (paper, grid, vignette), drawn once per panel size into a canvas of its own and
 *  then copied each frame: one image copy instead of re-stroking hundreds of grid lines and refilling gradients.
 *  Without a canvas (tests) it simply draws directly. */
export function stillBackdrop(draw: (ctx: CanvasRenderingContext2D, w: World) => void): (ctx: CanvasRenderingContext2D, w: World) => void {
  let cache: { key: string; canvas: AnyCanvas } | null = null;
  return (ctx, w) => {
    const key = `${w.w}x${w.h}@${w.dpr}`;
    if (cache?.key !== key) {
      const made = makeCanvas(w.w * w.dpr, w.h * w.dpr);
      if (!made) return draw(ctx, w);
      made.ctx.setTransform(w.dpr, 0, 0, w.dpr, 0, 0);
      draw(made.ctx, w);
      cache = { key, canvas: made.canvas };
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(cache.canvas, 0, 0);
    ctx.restore();
  };
}
