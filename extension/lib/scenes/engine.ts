// A tiny canvas engine for the animated theme backgrounds. A scene is a list of actors that update and draw
// themselves; the engine handles DPR scaling, resizing, a frame-rate cap, pausing and reduced motion.
// All sprites are original, drawn in code (ASCII glyphs or pixel blocks), in the spirit of ASCII/pixel UI art.

export interface World {
  w: number; // CSS pixels
  h: number;
  t: number; // seconds since start
  rand: () => number;
  dpr: number; // device pixels per CSS pixel (draw crisp tiles on whole device pixels)
  calm: number; // 0 = full scene, 1 = calm (a conversation is open): eased, read by actors to slow down
}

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

export interface Runner {
  stop(): void;
  /** Calm mode (a conversation is open): the scene fades and slows down, smoothly. */
  setCalm(calm: boolean): void;
}

const CALM_ALPHA = 0.16; // how much of the scene stays visible while you're reading

/** Run `scene` on `canvas`. `animate=false` draws a single still frame (reduced motion). */
export function run(canvas: HTMLCanvasElement, scene: Scene, opts: { animate: boolean; fps?: number }): Runner {
  const ctx = canvas.getContext('2d');
  if (!ctx) return { stop() {}, setCalm() {} };
  const world: World = { w: 0, h: 0, t: 0, rand: seeded(7), dpr: 1, calm: 0 };
  let calmTarget = 0;
  let actors: Actor[] = [];
  let raf = 0;
  let last = 0;
  let stopped = false;
  const minFrame = 1000 / (opts.fps ?? 30);

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    world.dpr = dpr;
    const { width, height } = canvas.getBoundingClientRect();
    const resized = Math.round(width) !== world.w || Math.round(height) !== world.h;
    world.w = Math.round(width);
    world.h = Math.round(height);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false; // pixel art stays sharp
    if (resized || !actors.length) actors = scene.populate(world);
  };

  const frame = (dt: number) => {
    world.t += dt;
    world.calm += (calmTarget - world.calm) * (dt ? Math.min(1, dt * 1.8) : 1); // ~1 s ease
    ctx.clearRect(0, 0, world.w, world.h);
    scene.backdrop(ctx, world);
    if (scene.spawn) actors = scene.spawn(world, actors);
    ctx.save();
    ctx.globalAlpha = scene.alpha * (1 - (1 - CALM_ALPHA) * world.calm);
    for (const a of actors) {
      if (dt) a.update(dt, world);
      a.draw(ctx, world);
    }
    ctx.restore();
    actors = actors.filter((a) => !a.dead);
  };

  const loop = (now: number) => {
    if (stopped) return;
    raf = requestAnimationFrame(loop);
    if (document.visibilityState !== 'visible') return; // paused while the panel is hidden
    if (now - last < minFrame) return;
    const dt = last ? Math.min((now - last) / 1000, 0.1) : 0;
    last = now;
    frame(dt);
  };

  const ro = new ResizeObserver(() => {
    resize();
    if (!opts.animate) frame(0);
  });
  ro.observe(canvas);
  resize();
  if (opts.animate) {
    frame(0); // the first frame now, not a frame later: a theme change's snapshot already shows the new scene
    raf = requestAnimationFrame(loop);
  } else {
    // a still, settled frame: advance the scene a few seconds without drawing in between
    for (let i = 0; i < 60; i++) {
      world.t += 0.1;
      for (const a of actors) a.update(0.1, world);
    }
    frame(0);
  }
  return {
    stop() {
      stopped = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
    },
    setCalm(calm: boolean) {
      calmTarget = calm ? 1 : 0;
      if (!opts.animate) frame(0); // the still frame redraws at the new strength
    },
  };
}
