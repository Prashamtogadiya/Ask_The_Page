// A tiny canvas engine for the animated theme backgrounds. A scene is a list of actors that update and draw
// themselves; the engine handles DPR scaling, resizing, a frame-rate cap, pausing and reduced motion.
// All sprites are original, drawn in code (ASCII glyphs or pixel blocks), in the spirit of ASCII/pixel UI art.
//
// The reading state: while a conversation is open the animals are drawn on a layer of their own, which is shown
// at CALM_ALPHA where there's no text; the whole block of messages becomes frosted glass (the scene behind it
// blurred and faint, the backdrop showing through), cut further to UNDER_TEXT right behind each line of text. The
// animals also choose goals away from the text. So the scene stays alive in the empty parts of the panel without
// getting in the way of reading.
//
// The scene also hears the app (World.mood, World.events, World.pointer): animals react while an answer is being
// worked on, ripples spread when a question is sent and when an answer is done, jellies flash when touched.

import { type AnyCanvas, makeCanvas } from './canvas';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type SceneEventKind = 'send' | 'done' | 'touch'; // a question sent, an answer done, a click in the panel

/** Something that happened in the app, where (CSS px) and when (world seconds). */
export interface SceneEvent {
  kind: SceneEventKind;
  x: number;
  y: number;
  t: number;
}

export interface World {
  w: number; // CSS pixels
  h: number;
  t: number; // seconds since start
  rand: () => number;
  dpr: number; // device pixels per CSS pixel (draw crisp tiles on whole device pixels)
  calm: number; // 0 = full scene, 1 = calm (a conversation is open): eased, read by actors to slow down
  mood?: number; // 0..1, eased: the assistant is working on an answer (1 thinking, lower while it writes)
  events?: SceneEvent[]; // app events from the last EVENT_LIFE seconds, oldest first
  pointer?: { x: number; y: number } | null; // the mouse over the panel (CSS px); null when it's elsewhere
  text?: Rect | null; // where the messages are on screen while you read (animals keep out of it)
  lines?: Rect[] | null; // the text itself, line by line (the fade covers these); null: fade the whole block
  reading?: ReadingLevel; // how much of the scene shows while you read
  still?: boolean; // a single still frame (reduced motion, or animation turned off): no flashes or ripples
}

export const EVENT_LIFE = 6; // seconds an app event stays in World.events
export interface Actor {
  update(dt: number, world: World): void;
  draw(ctx: CanvasRenderingContext2D, world: World): void;
  dead?: boolean;
}

export interface Scene {
  /** fill the background (gradients, grids) */
  backdrop(ctx: CanvasRenderingContext2D, world: World): void;
  /** initial actors, given the current size */
  populate(world: World): Actor[];
  /** called every frame: may spawn new actors (e.g. a passing shark) */
  spawn?(world: World, actors: Actor[]): Actor[];
  /** overall opacity of the actors (readability over moving art) */
  alpha: number;
  /** frames a second it wants (default 30); reading runs at two thirds of it, idle at half */
  fps?: number;
  /** the scene quiets itself while you read (its own reading look, from world.calm and world.reading), so the
   *  engine doesn't fade it as a whole: only the messages' block is frosted and cut behind the lines */
  quietReading?: boolean;
}

export const MONO = '"Cascadia Mono", "Consolas", ui-monospace, "SF Mono", Menlo, monospace';

/** Multi-line ASCII sprite in one colour (or a colour per line). */
export function drawAscii(
  ctx: CanvasRenderingContext2D,
  lines: string[],
  x: number,
  y: number,
  size: number,
  colors: string | string[],
): void {
  ctx.font = `${size}px ${MONO}`;
  ctx.textBaseline = 'top';
  lines.forEach((line, i) => {
    ctx.fillStyle = Array.isArray(colors) ? (colors[i] ?? colors[0] ?? '#000') : colors;
    ctx.fillText(line, Math.round(x), Math.round(y + i * size * 1.05));
  });
}

/** Pixel sprite: rows of characters, each a key into `palette` ('.' = empty). */
export function drawPixels(
  ctx: CanvasRenderingContext2D,
  rows: string[],
  x: number,
  y: number,
  px: number,
  palette: Record<string, string>,
): void {
  const ox = Math.round(x);
  const oy = Math.round(y);
  rows.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) {
      const color = palette[row[c] ?? '.'];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(ox + c * px, oy + r * px, px, px);
    }
  });
}

export const between = (rand: () => number, a: number, b: number) => a + rand() * (b - a);
export const pick = <T>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;

/** Deterministic PRNG (mulberry32) so a frozen frame looks the same each time. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Activity = 'idle' | 'thinking' | 'answering';

export interface Runner {
  stop(): void;
  /** Calm mode (a conversation is open): the scene fades and slows down, smoothly. */
  setCalm(calm: boolean): void;
  /** What the assistant is doing: the animals react while it thinks (eased in and out). */
  setActivity(activity: Activity): void;
  /** An app event at a point (CSS px): a ripple spreads from it. Ignored on a still frame. */
  pulse(kind: SceneEventKind, at: { x: number; y: number }): void;
  /** The mouse over the panel (CSS px), or null when it left. */
  setPointer(p: { x: number; y: number } | null): void;
  /** Where the messages are, asked each frame while reading (null: nowhere): a block, or the text's layout. */
  setTextArea(get: (() => Rect | TextLayout | null) | null): void;
  /** How much of the scene shows while you read. */
  setReading(level: ReadingLevel): void;
}

export const CALM_ALPHA = 0.55; // the scene's strength away from the text while you read
export const UNDER_TEXT = 0.08; // ... and behind the text (worst-case contrast measured: muted text stays ≥ 4.5:1)

/** How much of the scene shows while you read: away from the text, and behind it. Balanced keeps all text at WCAG
 *  AA (measured, worst frame); Vivid shows twice as much behind the text, and secondary text may fall below AA. */
export type ReadingLevel = 'subtle' | 'balanced' | 'vivid';
/** outside: the scene's strength away from the messages; under: what's left right behind a line of text; frost: how
 *  much of the blurred scene shows over the rest of the messages' block (× outside), between the lines. */
export const READING: Record<ReadingLevel, { outside: number; under: number; frost: number }> = {
  subtle: { outside: 0.38, under: 0.04, frost: 0.5 },
  balanced: { outside: CALM_ALPHA, under: UNDER_TEXT, frost: 0.75 },
  vivid: { outside: 0.75, under: 0.16, frost: 1 },
};

/** Where the messages are: the block (and, when known, the lines of text in it). A plain rectangle means a block. */
export interface TextLayout {
  block: Rect;
  lines: Rect[] | null;
}
const asLayout = (t: Rect | TextLayout | null | undefined): TextLayout | null =>
  !t ? null : 'block' in t ? t : { block: t, lines: null };
const FEATHER = 28; // px: the soft edge of the faded area around the text
const CLEAR = 10; // px: fully faded this far beyond the text, before the soft edge
const LINE_CLEAR = 4; // px: around each line of text, fully faded this far beyond it
const LINE_FEATHER = 10; // px: ... then a soft edge this wide (the art comes back between paragraphs, beside lines)

/** The fade's shape for a set of lines (white, fully opaque where faded), drawn once and kept while the lines stay
 *  the same: each frame then costs one image copy, however many lines there are. */
const masks = new WeakMap<object, { key: number; made: NonNullable<ReturnType<typeof makeCanvas>> }>();

type Made = NonNullable<ReturnType<typeof makeCanvas>>;
const FROST_HALVINGS = 3; // the block is halved three times (1/8 of its size) and scaled back up: a soft blur, cheaply
const FROST_CELL = 2 ** FROST_HALVINGS; // device px of the scene in one px of the small copy
const FROST_SMOOTH = 1.15; // px of blur on the small copy (~9 px on screen): no tile edges left in the frost
const FROST_SETTLE = 0.16; // seconds: the frost follows the scene this softly, so tiles changing under it don't flicker
const frosts = new WeakMap<object, Made[]>();
function scratch(owner: object, i: number, w: number, h: number): Made | null {
  const list = frosts.get(owner) ?? [];
  let m = list[i];
  if (!m || m.canvas.width !== w || m.canvas.height !== h) {
    const made = makeCanvas(w, h);
    if (!made) return null;
    m = list[i] = made;
    frosts.set(owner, list);
  }
  return m;
}

/** The frost as it settles: each frame is mixed into what was there (~0.2 s to follow), on the scene's own grid, so it
 *  stays right when the messages scroll or grow. A tile that changes its character or shade then fades instead of
 *  blinking. A still frame, or the first one, is shown as it is. */
export function settled(owner: object, now: AnyCanvas, x: number, y: number, w: number, h: number, world: World): AnyCanvas {
  if (world.still) {
    memory.delete(owner); // time stands still: what was there may be another theme's
    return now;
  }
  const before = memory.get(owner);
  const dt = before ? world.t - before.t : 0;
  const same = before && before.x === x && before.y === y && before.w === w && before.h === h;
  if (same && dt === 0) return before.made.canvas; // redrawn without moving on (a resize)
  // two canvases, by turns: this frame's, and the one it is mixed from
  const spare = before?.spare;
  const made = spare && spare.canvas.width === w && spare.canvas.height === h ? spare : makeCanvas(w, h);
  if (!made) return now;
  const keep = before && dt > 0 && dt < 0.5 ? Math.exp(-dt / FROST_SETTLE) : 0;
  const c = made.ctx;
  c.clearRect(0, 0, w, h);
  if (keep && before) {
    // only where there is a past: what scrolls into the block is new, and shows at once
    const ox = before.x - x;
    const oy = before.y - y;
    c.drawImage(now, 0, 0);
    c.clearRect(ox, oy, before.w, before.h);
    c.save();
    c.beginPath();
    c.rect(ox, oy, before.w, before.h);
    c.clip();
    c.globalCompositeOperation = 'lighter'; // both are see-through: a true mix of the two, colour and opacity
    c.globalAlpha = keep;
    c.drawImage(before.made.canvas, ox, oy);
    c.globalAlpha = 1 - keep;
    c.drawImage(now, 0, 0);
    c.restore();
  } else c.drawImage(now, 0, 0);
  memory.set(owner, { made, spare: before?.made, x, y, w, h, t: world.t });
  return made.canvas;
}
const memory = new WeakMap<object, { made: Made; spare?: Made; x: number; y: number; w: number; h: number; t: number }>();

/** Frosted glass for the messages' block: the layer's pixels in and around `block`, blurred (shrunk and scaled back up:
 *  a real blur filter on an animated canvas costs a full-size filter pass every frame) and masked to the block with a
 *  soft edge. Returns the frosted patch and where it goes (device px), or null without canvases (tests). */
function frostBlock(layer: CanvasRenderingContext2D, block: Rect, world: World): { canvas: AnyCanvas; x: number; y: number } | null {
  const d = world.dpr;
  const W = layer.canvas.width;
  const H = layer.canvas.height;
  // Whole cells of a grid that never moves. Halving exactly, on that grid, averages every pixel: shrinking to 1/3 at
  // whatever offset skipped some, so the characters blinked in and out of the frost as an animal glided along.
  const x0 = Math.max(0, Math.floor(((block.x - FEATHER) * d) / FROST_CELL)) * FROST_CELL;
  const y0 = Math.max(0, Math.floor(((block.y - FEATHER) * d) / FROST_CELL)) * FROST_CELL;
  const cols = Math.ceil((Math.min(W, Math.ceil((block.x + block.w + FEATHER) * d)) - x0) / FROST_CELL);
  const rows = Math.ceil((Math.min(H, Math.ceil((block.y + block.h + FEATHER) * d)) - y0) / FROST_CELL);
  if (cols < 1 || rows < 1) return null;
  const rw = cols * FROST_CELL;
  const rh = rows * FROST_CELL;
  let src: AnyCanvas = layer.canvas;
  let sx = x0;
  let sy = y0;
  let sw = rw;
  let sh = rh;
  for (let i = 0; i < FROST_HALVINGS; i++) {
    const m = scratch(layer, i, sw / 2, sh / 2);
    if (!m) return null;
    m.ctx.setTransform(1, 0, 0, 1, 0, 0);
    m.ctx.clearRect(0, 0, sw / 2, sh / 2);
    m.ctx.imageSmoothingEnabled = true;
    m.ctx.imageSmoothingQuality = 'low'; // at exactly half the size this is the average of each 2 × 2
    m.ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw / 2, sh / 2);
    src = m.canvas;
    sx = 0;
    sy = 0;
    sw /= 2;
    sh /= 2;
  }
  // Shrinking alone keeps each tile's hard edges: scaled back up they show as a mosaic of square smears (plain to see
  // on Vivid, which shows the most of it). A real blur on the shrunk copy (1/8 of the size: cheap) makes it a glow.
  const small = scratch(layer, FROST_HALVINGS + 2, sw, sh);
  if (small && 'filter' in small.ctx) {
    small.ctx.setTransform(1, 0, 0, 1, 0, 0);
    small.ctx.clearRect(0, 0, sw, sh);
    small.ctx.filter = `blur(${FROST_SMOOTH}px)`;
    small.ctx.drawImage(src, 0, 0);
    small.ctx.filter = 'none';
    src = small.canvas;
  }
  src = settled(layer, src, x0 / FROST_CELL, y0 / FROST_CELL, sw, sh, world);
  const out = scratch(layer, FROST_HALVINGS, rw, rh);
  if (!out) return null;
  const o = out.ctx;
  o.setTransform(1, 0, 0, 1, 0, 0);
  o.globalCompositeOperation = 'source-over';
  o.clearRect(0, 0, rw, rh);
  o.imageSmoothingEnabled = true;
  o.imageSmoothingQuality = 'low';
  o.drawImage(src, 0, 0, sw, sh, 0, 0, rw, rh);
  // keep it to the block, with the same soft edge as the cut it fills. The soft edge is drawn in several pieces, so it
  // goes onto a mask of its own first: as destination-in, each piece would erase the others
  const mask = scratch(layer, FROST_HALVINGS + 1, rw, rh);
  if (!mask) return null;
  mask.ctx.setTransform(1, 0, 0, 1, 0, 0);
  mask.ctx.clearRect(0, 0, rw, rh);
  mask.ctx.setTransform(d, 0, 0, d, -x0, -y0);
  featherRect(mask.ctx, block, FEATHER, 1);
  o.globalCompositeOperation = 'destination-in';
  o.drawImage(mask.canvas, 0, 0);
  o.globalCompositeOperation = 'source-over';
  return { canvas: out.canvas, x: x0, y: y0 };
}
function linesKey(lines: Rect[], dpr: number, w: number, h: number): number {
  let k = Math.imul(Math.round(dpr * 100), 31) ^ Math.imul(w, 17) ^ Math.imul(h, 13);
  for (const r of lines) k = Math.imul(k ^ (Math.round(r.x) * 3 + Math.round(r.y) * 7 + Math.round(r.w) * 11 + Math.round(r.h) * 13), 0x01000193);
  return k ^ lines.length;
}
function lineMask(owner: object, lines: Rect[], world: World, width: number, height: number) {
  const key = linesKey(lines, world.dpr, width, height);
  const kept = masks.get(owner);
  if (kept && kept.key === key) return kept.made.canvas;
  const made = kept && kept.made.canvas.width === width && kept.made.canvas.height === height ? kept.made : makeCanvas(width, height);
  if (!made) return null;
  const m = made.ctx;
  m.setTransform(1, 0, 0, 1, 0, 0);
  m.clearRect(0, 0, width, height);
  m.setTransform(world.dpr, 0, 0, world.dpr, 0, 0);
  for (const r of lines) {
    featherRect(m, { x: r.x - LINE_CLEAR, y: r.y - LINE_CLEAR, w: r.w + 2 * LINE_CLEAR, h: r.h + 2 * LINE_CLEAR }, LINE_FEATHER, 1);
  }
  masks.set(owner, { key, made });
  return made.canvas;
}
const MOOD: Record<Activity, number> = { idle: 0, thinking: 1, answering: 0.55 };
const IDLE_AFTER_MS = 60_000; // no pointer, typing or answers for a minute: half the frame rate (battery)
const IDLE_SLOWER = 2; // frame interval × this after a minute with nothing happening (battery)
const READING_SLOWER = 1.5; // frame interval × this while you read (it all moves at a third of the speed)

/** Fill r with alpha a, fading to nothing over f px outside it (a soft-edged rectangle, without a blur filter). */
export function featherRect(ctx: CanvasRenderingContext2D, r: Rect, f: number, a: number): void {
  const { x, y, w, h } = r;
  if (w <= 0 || h <= 0 || a <= 0) return;
  const fill = (g: CanvasGradient | string, rx: number, ry: number, rw: number, rh: number) => {
    ctx.fillStyle = g;
    ctx.fillRect(rx, ry, rw, rh);
  };
  const c = `rgba(0,0,0,${a})`;
  const z = 'rgba(0,0,0,0)';
  fill(c, x, y, w, h);
  const lin = (x0: number, y0: number, x1: number, y1: number) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, c);
    g.addColorStop(1, z);
    return g;
  };
  fill(lin(0, y, 0, y - f), x, y - f, w, f); // above
  fill(lin(0, y + h, 0, y + h + f), x, y + h, w, f); // below
  fill(lin(x, 0, x - f, 0), x - f, y, f, h); // left
  fill(lin(x + w, 0, x + w + f, 0), x + w, y, f, h); // right
  for (const [cx, cy, sx, sy] of [
    [x, y, -1, -1],
    [x + w, y, 1, -1],
    [x, y + h, -1, 1],
    [x + w, y + h, 1, 1],
  ] as const) {
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, f);
    g.addColorStop(0, c);
    g.addColorStop(1, z);
    fill(g, sx < 0 ? cx - f : cx, sy < 0 ? cy - f : cy, f, f);
  }
}

/** Advance the world and its actors by dt seconds (eases calm and mood toward their targets, drops old events). */
export function step(world: World, actors: Actor[], dt: number, targets: { calm: number; mood: number }): void {
  world.t += dt;
  const k = dt ? Math.min(1, dt * 1.8) : 1; // ~1 s ease
  world.calm += (targets.calm - world.calm) * k;
  world.mood = (world.mood ?? 0) + (targets.mood - (world.mood ?? 0)) * (dt ? Math.min(1, dt * 1.4) : 1);
  if (world.events?.length) world.events = world.events.filter((e) => world.t - e.t < EVENT_LIFE);
  if (dt) for (const a of actors) a.update(dt, world);
}

/** Draw a frame: the backdrop on ctx, the actors on `layer` (faded behind the text while reading), then the layer
 *  over the backdrop. Without a layer (tests) the actors are drawn straight onto ctx at the calm strength. */
export function paint(ctx: CanvasRenderingContext2D, layer: CanvasRenderingContext2D | null, scene: Scene, world: World, actors: Actor[]): void {
  const level = READING[world.reading ?? 'balanced'];
  const outside = scene.quietReading ? 1 : level.outside;
  const strength = scene.alpha * (1 - (1 - outside) * world.calm);
  const calm = world.calm;
  ctx.clearRect(0, 0, world.w, world.h);
  scene.backdrop(ctx, world);
  // the layer only when part of it is to be faded (reading, with text on screen): otherwise straight onto the canvas,
  // which saves a copy of the whole panel every frame
  if (!layer || !world.text || calm <= 0.01) {
    ctx.save();
    ctx.globalAlpha = strength;
    for (const a of actors) a.draw(ctx, world);
    ctx.restore();
    return;
  }
  layer.setTransform(1, 0, 0, 1, 0, 0);
  layer.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
  layer.setTransform(world.dpr, 0, 0, world.dpr, 0, 0);
  for (const a of actors) a.draw(layer, world);
  // While you read, the whole block of messages becomes frosted glass: the scene behind it blurred and faint (the
  // paper shows through as the tint), so the art between paragraphs is a soft glow, not crisp sharks; and right behind
  // each line of text it is cut further, to `under` (the level the worst-case contrast was measured at).
  const t = world.text;
  const block = { x: t.x - CLEAR, y: t.y - CLEAR, w: t.w + 2 * CLEAR, h: t.h + 2 * CLEAR };
  const frosted = frostBlock(layer, block, world);
  layer.save();
  layer.globalCompositeOperation = 'destination-out';
  featherRect(layer, block, FEATHER, calm);
  layer.restore();
  if (frosted) {
    layer.save();
    layer.setTransform(1, 0, 0, 1, 0, 0);
    layer.globalAlpha = calm * level.frost;
    layer.drawImage(frosted.canvas, frosted.x, frosted.y);
    layer.restore();
  }
  const mask = world.lines ? lineMask(layer, world.lines, world, layer.canvas.width, layer.canvas.height) : null;
  const frost = frosted ? level.frost : 0;
  const cut = frost > 0 ? Math.max(0, 1 - level.under / outside / frost) : 0;
  if (mask && cut > 0) {
    layer.save();
    layer.globalCompositeOperation = 'destination-out';
    layer.setTransform(1, 0, 0, 1, 0, 0);
    layer.globalAlpha = calm * cut;
    layer.drawImage(mask, 0, 0);
    layer.restore();
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = strength;
  ctx.drawImage(layer.canvas, 0, 0);
  ctx.restore();
}

const sameRect = (a: Rect | null | undefined, b: Rect | null | undefined) =>
  a === b || (!!a && !!b && Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.w - b.w) < 1 && Math.abs(a.h - b.h) < 1);

/** What the loop needs from where it runs: the page (run) or the background worker (scene.worker.ts). */
export interface Host {
  size(): { w: number; h: number }; // the canvas's size on screen, CSS px
  dpr(): number; // device pixels per CSS pixel
  visible(): boolean; // the panel is showing
  raf(cb: (now: number) => void): number;
  cancel(id: number): void;
  now(): number;
}

export interface Loop extends Runner {
  /** The size or screen density changed: size the canvas again (and lay the scene out again if it changed). */
  resize(): void;
  /** Where the messages are, given rather than asked for (a worker can't measure the page). */
  setText(r: Rect | TextLayout | null): void;
  /** A still frame: look at the text area again and redraw if it moved. */
  refresh(): void;
}

const NOOP: Loop = {
  stop() {},
  setCalm() {},
  setActivity() {},
  pulse() {},
  setPointer() {},
  setTextArea() {},
  setReading() {},
  resize() {},
  setText() {},
  refresh() {},
};

const clampDpr = (d: number) => Math.min(d || 1, 3);

export interface LoopOptions {
  animate: boolean; // false: a single still frame
  fps?: number;
  calm?: boolean; // start in the reading state (a theme switched mid-conversation starts faded behind the text)
  text?: Rect | TextLayout | null; // where the messages are now (given)
  textArea?: () => Rect | TextLayout | null; // ... or how to find out (asked each frame)
  reading?: ReadingLevel;
  onFirstFrame?: () => void;
}

/** The animation loop on any canvas, wherever it runs (`host`). `animate=false`: a single still frame.
 *  `onFirstFrame`: called once the scene's first frame is drawn (the theme reveal waits for it). */
export function loop(
  canvas: AnyCanvas,
  scene: Scene,
  opts: LoopOptions,
  host: Host,
): Loop {
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | null;
  if (!ctx) return NOOP;
  let layerMade: ReturnType<typeof makeCanvas> = null;
  const world: World = { w: 0, h: 0, t: 0, rand: seeded(7), dpr: 1, calm: 0, mood: 0, events: [], pointer: null, text: null, still: !opts.animate };
  const targets = { calm: opts.calm ? 1 : 0, mood: 0 };
  world.calm = targets.calm;
  let textArea: (() => Rect | TextLayout | null) | null = opts.textArea ?? null;
  let pushedText: TextLayout | null = asLayout(opts.text);
  world.reading = opts.reading ?? 'balanced';
  let actors: Actor[] = [];
  let raf = 0;
  let last = 0;
  let stopped = false;
  let firstDrawn = false;
  let lastActive = host.now();
  const busyFrame = 1000 / (opts.fps ?? scene.fps ?? 30);
  // reading: everything moves at a third of its speed, so fewer frames look the same (30 → 20 fps, 60 → 40);
  // a minute with nothing happening: half (30 → 15, 60 → 30)
  const readingFrame = busyFrame * READING_SLOWER;
  const idleFrame = busyFrame * IDLE_SLOWER;
  const wake = () => {
    lastActive = host.now();
  };

  const resize = () => {
    const dpr = clampDpr(host.dpr());
    const { w: width, h: height } = host.size();
    const resized = Math.round(width) !== world.w || Math.round(height) !== world.h || dpr !== world.dpr;
    world.dpr = dpr;
    world.w = Math.round(width);
    world.h = Math.round(height);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    if (!layerMade || layerMade.canvas.width !== canvas.width || layerMade.canvas.height !== canvas.height) {
      layerMade = makeCanvas(canvas.width, canvas.height);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false; // pixel art stays sharp
    if (layerMade) layerMade.ctx.imageSmoothingEnabled = false;
    if (resized || !actors.length) actors = scene.populate(world);
    wake();
  };

  const readText = () => {
    const t = world.calm > 0.01 ? (textArea ? asLayout(textArea()) : pushedText) : null;
    world.text = t?.block ?? null;
    world.lines = t?.lines ?? null;
  };

  const draw = () => {
    paint(ctx, layerMade?.ctx ?? null, scene, world, actors);
    if (!firstDrawn) {
      firstDrawn = true;
      opts.onFirstFrame?.();
    }
  };

  const frame = (dt: number) => {
    step(world, actors, dt, targets);
    if (scene.spawn && dt) actors = scene.spawn(world, actors);
    readText();
    draw();
    actors = actors.filter((a) => !a.dead);
  };

  const tick = (now: number) => {
    if (stopped) return;
    raf = host.raf(tick);
    if (!host.visible()) return; // paused while the panel is hidden
    if (clampDpr(host.dpr()) !== world.dpr) resize(); // moved to a screen of another density
    const resting = (world.mood ?? 0) < 0.05;
    const interval =
      resting && now - lastActive > IDLE_AFTER_MS ? idleFrame : resting && world.calm > 0.9 ? readingFrame : busyFrame;
    // 2 ms of slack: frames come every 16.7 ms on a 60 Hz screen, and the second one can land a hair short of
    // 33.3 ms (timing jitter): without it the loop waits for the third and runs at 20-27 fps instead of 30
    if (now - last < interval - 2) return;
    const dt = last ? Math.min((now - last) / 1000, 0.1) : 0;
    last = now;
    frame(dt);
  };

  // a still frame only redraws when something it shows changes: the size, calm, or where the text is
  const redrawStill = () => {
    readText();
    draw();
  };

  resize();
  if (opts.animate) {
    frame(0); // the first frame now, not a frame later: a theme change's snapshot already shows the new scene
    raf = host.raf(tick);
  } else {
    // a still, settled frame: advance the scene a few seconds without drawing in between
    for (let i = 0; i < 60; i++) step(world, actors, 0.1, targets);
    redrawStill();
  }
  return {
    stop() {
      stopped = true;
      host.cancel(raf);
    },
    resize() {
      if (stopped) return;
      resize();
      if (!opts.animate) redrawStill();
    },
    setCalm(calm: boolean) {
      targets.calm = calm ? 1 : 0;
      wake();
      if (!opts.animate) {
        world.calm = targets.calm; // no easing on a still frame
        redrawStill();
      }
    },
    setActivity(activity: Activity) {
      targets.mood = opts.animate ? MOOD[activity] : 0;
      wake();
    },
    pulse(kind: SceneEventKind, at: { x: number; y: number }) {
      if (!opts.animate || !host.visible()) return; // a hidden panel doesn't replay it later
      world.events = [...(world.events ?? []).slice(-5), { kind, x: at.x, y: at.y, t: world.t }];
      wake();
    },
    setPointer(p: { x: number; y: number } | null) {
      world.pointer = p;
      if (p) wake();
    },
    setTextArea(get: (() => Rect | TextLayout | null) | null) {
      textArea = get;
      if (!opts.animate) redrawStill();
    },
    setReading(level: ReadingLevel) {
      world.reading = level;
      if (!opts.animate) redrawStill();
    },
    setText(r: Rect | TextLayout | null) {
      const next = asLayout(r);
      const moved = !sameRect(next?.block, pushedText?.block) || next?.lines !== pushedText?.lines;
      pushedText = next;
      if (moved && !opts.animate && world.calm > 0.01) redrawStill();
    },
    refresh() {
      if (stopped || opts.animate || world.calm < 0.01 || !textArea) return;
      const t = asLayout(textArea());
      if (!sameRect(t?.block, world.text) || (t?.lines ?? null) !== (world.lines ?? null)) redrawStill();
    },
  };
}

/** Run `scene` on a canvas in the page. `animate=false` draws a single still frame (reduced motion, or animation
 *  turned off). (The panel normally hands its canvas to the background worker instead: scene.worker.ts.) */
export function run(canvas: HTMLCanvasElement, scene: Scene, opts: LoopOptions): Runner {
  const host: Host = {
    size: () => {
      const r = canvas.getBoundingClientRect();
      return { w: r.width, h: r.height };
    },
    dpr: () => window.devicePixelRatio,
    visible: () => document.visibilityState === 'visible',
    raf: (cb) => requestAnimationFrame(cb),
    cancel: (id) => cancelAnimationFrame(id),
    now: () => performance.now(),
  };
  const l = loop(canvas, scene, opts, host);
  if (l === NOOP) return NOOP;
  const ro = new ResizeObserver(() => l.resize());
  ro.observe(canvas);
  // the messages scroll and grow under a still frame too: follow them now and then (cheap: a rect comparison)
  const poll = opts.animate ? 0 : window.setInterval(() => l.refresh(), 400);
  return {
    ...l,
    stop() {
      l.stop();
      clearInterval(poll);
      ro.disconnect();
    },
  };
}
