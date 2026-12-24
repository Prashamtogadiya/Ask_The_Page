// The sharks theme: ascii-sharks (by drewdi, MIT: see LICENSE in this folder) running inside AskThePage's scene
// engine. Their World (fish schools and hunting sharks) and AsciiRenderer (cells, body-keyed glyphs, wake) are used
// as they are, apart from the changes marked "AskThePage:" in those files; this adapter connects them to the panel:
//   - their fixed 60 Hz simulation steps run inside our loop (slowed to a third while you read, like every scene);
//   - the pointer is their predator, and the app's events (a question sent, an answer done, a click) are splashes;
//   - while the assistant thinks, the sharks are hungry: they hunt;
//   - while you read, the sharks keep out of the messages (their "clear centre", moved onto the text);
//   - it draws onto the scene's layer, so the engine's fade behind the text applies, in the worker or on the page.
// Around them, the rest of the sea (extras.ts, ours, drawn their way): sunlight on the seabed, rocks and seagrass at
// the edges, specks, a shark far below, a manta or a turtle passing beneath, the sharks' shadows, V-wakes, remoras
// and pilot fish with the biggest shark, bubbles.
import { type Actor, MONO, type Scene, type World as SceneWorld } from '../engine';
import { Ripples } from '../sea';
import { stillBackdrop } from '../tiles';
import { Bubbles, FarShark, Riders, Seabed, Specks, Sunlight, Visitors, VWakes } from './extras';
import { useRandom } from './math';
import { AsciiRenderer, paintStage, type Theme } from './renderer';
import { type SharkSpec, World } from './world';

const STEP = 1 / 60;
const MAX_STEPS = 8; // a long frame (a busy machine) catches up at most this far, then lets the rest go

/** Who's in the water: five sharks, first is biggest. One cast for every panel size: seven sharks in a wide panel
 *  (their full-window cast) overlapped in 77% of frames at 800×900, five in 38%; with sizes capped (MAX_LENGTH), less
 *  again. The arguments stay for callers that pass the panel size. */
export function sharkCast(width = 400, _height?: number): SharkSpec[] {
  const cast: SharkSpec[] = [
    { kind: 'whale', size: 1.0 },
    { kind: 'greathammer', size: 0.92 },
    { kind: 'thresher', size: 0.84 },
    { kind: 'hammerhead', size: 0.82 },
    { kind: 'tiger', size: 0.76 },
  ];
  // a narrow panel (the side panel) has room for four: with five, two bodies overlapped in 29% of frames while the
  // assistant answered (hunting) beside an open conversation, 22% with four (8% → 3% swimming free). The thresher
  // goes: its long tail sweeps the widest.
  return width < 560 ? cast.filter((c) => c.kind !== 'thresher') : cast;
}

/** The longest base length (px): theirs grows with the panel to 430 px, so in an 800 px panel each shark was ~350 px
 *  and five barely fitted; a 400 px panel (176 px) is unchanged. */
const MAX_LENGTH = 240;

/** How quiet the scene is while you read: 0 (full detail) .. 1, eased with the conversation opening. */
export const quietness = (w: SceneWorld) => {
  const t = Math.max(0, Math.min(1, (w.calm - 0.05) / 0.9));
  return t * t * (3 - 2 * t);
};

/** How far the quiet silhouettes lean from the paper toward deep water, per reading setting. */
export const QUIET_DEPTH = { subtle: 0.13, balanced: 0.2, vivid: 0.28 } as const;

/** An actor that steps back while you read: drawn at (1 − amount × quietness). */
export class Quieted implements Actor {
  constructor(
    readonly inner: Actor,
    private amount: number,
  ) {}
  update(dt: number, w: SceneWorld) {
    this.inner.update(dt, w);
  }
  draw(ctx: CanvasRenderingContext2D, w: SceneWorld) {
    const k = 1 - this.amount * quietness(w);
    if (k <= 0.01) return;
    ctx.save();
    ctx.globalAlpha *= k;
    this.inner.draw(ctx, w);
    ctx.restore();
  }
}

export class Ocean implements Actor {
  readonly world: World;
  readonly renderer: AsciiRenderer;
  private acc = 0;
  private lastDt = STEP;
  private sized = '';
  private heard = new Set<string>(); // app events already splashed (they stay in World.events for a few seconds)
  private prepared = false; // this frame's cells are worked out (the shadows, drawn first, and the sharks share them)

  constructor(
    private theme: Theme,
    w: SceneWorld,
  ) {
    useRandom(w.rand); // seeded: the still frame is the same every time
    this.world = new World(sharkCast(w.w, w.h), undefined, true, true);
    this.world.maxLength = MAX_LENGTH;
    this.renderer = new AsciiRenderer(theme);
    this.renderer.setFontFamily(MONO);
    this.renderer.shadowLift = { x: 0.07, y: 0.09 }; // a shadow on the seabed, the sun high in the upper left
    this.resize(w);
  }

  private resize(w: SceneWorld) {
    const key = `${w.w}x${w.h}@${w.dpr}`;
    if (key === this.sized || w.w < 1 || w.h < 1) return;
    this.sized = key;
    this.renderer.resize(w.w, w.h, w.dpr);
    this.world.resize(w.w, w.h, this.renderer.cellWidth, this.renderer.cellHeight);
  }

  update(dt: number, w: SceneWorld) {
    useRandom(w.rand); // the source is shared by the module: this scene's, while it runs
    this.resize(w);
    const world = this.world;
    // the pointer: a predator the fish flee
    world.pointer.active = !!w.pointer && !w.still;
    if (w.pointer) {
      world.pointer.x = w.pointer.x;
      world.pointer.y = w.pointer.y;
    }
    // the app's events: a splash where each happened (once)
    for (const e of w.events ?? []) {
      const id = `${e.kind}@${e.t}`;
      if (this.heard.has(id) || w.still) continue;
      this.heard.add(id);
      world.splash(e.x, e.y);
    }
    if (this.heard.size > 32) this.heard = new Set([...this.heard].slice(-16));
    // the assistant thinking: hungry sharks hunt
    if ((w.mood ?? 0) > 0.5) for (const sh of world.sharks) sh.hunger = Math.max(sh.hunger, 0.65);
    // reading: keep out of the messages instead of the middle
    const reading = w.calm > 0.5;
    world.clearCentre = !reading;
    // the reading look: solid, quiet silhouettes (see AsciiRenderer.quiet), eased in with the conversation; the
    // reading setting decides how deep their tone goes
    this.renderer.quiet = quietness(w);
    this.renderer.quietDepth = QUIET_DEPTH[w.reading ?? 'balanced'];
    world.avoid = reading ? (w.text ?? null) : null;
    // the simulation: fixed steps, at a third of the pace while you read
    const scaled = dt * (1 - 0.65 * w.calm);
    this.acc += scaled;
    let steps = 0;
    while (this.acc >= STEP && steps < MAX_STEPS) {
      world.step(STEP);
      this.acc -= STEP;
      steps++;
    }
    if (steps === MAX_STEPS) this.acc = 0;
    // their renderer clears the events it draws; steps without a draw in between (a still frame settling) mustn't
    // pile them up
    if (world.events.length > 64) world.events.splice(0, world.events.length - 64);
    this.lastDt = scaled || STEP;
    this.prepared = false;
  }

  /** This frame's cells, worked out once (whoever draws first). */
  prepare() {
    if (this.prepared) return;
    this.prepared = true;
    this.renderer.prepare(this.world, this.lastDt);
  }

  draw(ctx: CanvasRenderingContext2D) {
    this.prepare();
    this.renderer.paint(this.world, ctx);
  }
}

/** The sharks' shadows on the seabed: drawn before the fish, the visitors' bodies and the sharks. */
class Shadows implements Actor {
  constructor(private ocean: Ocean) {}
  update() {}
  draw(ctx: CanvasRenderingContext2D) {
    this.ocean.prepare();
    this.ocean.renderer.paintShadows(ctx);
  }
}

/** The sharks theme: on paper (light) or on the black stage (dark). */
export function oceanScene(theme: Theme = 'light'): Scene {
  return {
    alpha: 1,
    fps: 60, // their motion is drawn every frame: at 30 it steps visibly
    quietReading: true, // its own reading look: solid silhouettes, not a faded copy of the detailed one
    backdrop: stillBackdrop((ctx, w) => paintStage(ctx, w.w, w.h, w.dpr, theme)),
    populate: (w) => {
      const ocean = new Ocean(theme, w);
      const sharks = () => ocean.world.sharks;
      // bottom to top: sunlight on the seabed, the seabed, specks in the water, a shark far below, a visitor passing
      // beneath, the sharks' shadows, their V-wakes, the fish and the sharks, the riders and bubbles, ripples
      return [
        // while you read: the light stays (fainter), the seabed is a hint, the rest of the busy detail steps away
        new Quieted(new Sunlight(theme), 0.5),
        new Quieted(new Seabed(theme, w), 0.85),
        new Quieted(new Specks(theme, w), 1),
        new Quieted(new FarShark(theme, w), 1),
        new Quieted(new Visitors(theme, w), 1),
        new Shadows(ocean),
        new Quieted(new VWakes(theme, () => ocean.world), 1),
        ocean,
        new Quieted(new Riders(theme, sharks, w), 1),
        new Quieted(new Bubbles(theme, sharks, w), 1),
        new Ripples(theme === 'light' ? [40, 40, 40] : [110, 230, 255]),
      ];
    },
  };
}
