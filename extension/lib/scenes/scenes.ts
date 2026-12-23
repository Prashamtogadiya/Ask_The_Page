// The animated theme scenes. All art is original and drawn in code: ASCII sprites for Lagoon and Meadow,
// pixel blocks for Ember and Night. Each export is a factory, so every mount gets fresh state.
import { type Actor, between, drawAscii, drawPixels, pick, type Scene, type World } from './engine';

// ---------------------------------------------------------------- shared helpers
const MIRROR: Record<string, string> = { '(': ')', ')': '(', '<': '>', '>': '<', '/': '\\', '\\': '/', '[': ']', ']': '[', '{': '}', '}': '{' };
/** Flip an ASCII sprite horizontally (a right-facing fish becomes left-facing). */
export function mirror(lines: string[]): string[] {
  const width = Math.max(...lines.map((l) => l.length));
  return lines.map((l) => [...l.padEnd(width)].reverse().map((ch) => MIRROR[ch] ?? ch).join(''));
}

function linear(ctx: CanvasRenderingContext2D, w: World, stops: [number, string][]) {
  const g = ctx.createLinearGradient(0, 0, 0, w.h);
  for (const [at, c] of stops) g.addColorStop(at, c);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w.w, w.h);
}

// ================================================================ Lagoon (ASCII sea)
const FISH = [['><>'], ['><(((º>'], ['>=(°>'], ['><((°>']];
const SHARK = [
  '            _        ',
  '      _____/ \\___    ',
  ' |\\  /           \\   ',
  ' | >< ~~      o   >  ',
  ' |/  \\___________/   ',
];
const FISH_COLORS = ['#ff7a8a', '#f2b632', '#3b8fd6', '#13908c', '#ff9a5a'];

class Fish implements Actor {
  x: number;
  y: number;
  speed: number;
  dir: 1 | -1;
  sprite: string[];
  color: string;
  size: number;
  phase: number;
  constructor(w: World, onScreen: boolean) {
    this.dir = w.rand() < 0.5 ? 1 : -1;
    const base = pick(w.rand, FISH);
    this.sprite = this.dir === 1 ? base : mirror(base);
    this.size = between(w.rand, 14, 19);
    this.speed = between(w.rand, 10, 28);
    this.y = between(w.rand, w.h * 0.08, w.h * 0.85);
    this.x = onScreen ? between(w.rand, 0, w.w) : this.dir === 1 ? -60 : w.w + 10;
    this.color = pick(w.rand, FISH_COLORS);
    this.phase = w.rand() * 6.28;
  }
  update(dt: number, w: World) {
    this.x += this.dir * this.speed * dt;
    if (this.dir === 1 ? this.x > w.w + 20 : this.x < -80) {
      Object.assign(this, new Fish(w, false));
    }
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    drawAscii(ctx, this.sprite, this.x, this.y + Math.sin(w.t * 1.4 + this.phase) * 3, this.size, this.color);
  }
}

class Shark implements Actor {
  x: number;
  y: number;
  dir: 1 | -1;
  sprite: string[];
  dead = false;
  constructor(w: World) {
    this.dir = w.rand() < 0.5 ? 1 : -1;
    this.sprite = this.dir === 1 ? SHARK : mirror(SHARK);
    this.y = between(w.rand, w.h * 0.2, w.h * 0.6);
    this.x = this.dir === 1 ? -200 : w.w + 20;
  }
  update(dt: number, w: World) {
    this.x += this.dir * 22 * dt;
    if (this.dir === 1 ? this.x > w.w + 40 : this.x < -220) this.dead = true;
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    drawAscii(ctx, this.sprite, this.x, this.y + Math.sin(w.t * 0.8) * 4, 13, '#3f6f88');
  }
}

class Bubble implements Actor {
  x = 0;
  y = 0;
  speed = 0;
  ch = 'o';
  phase = 0;
  constructor(w: World, onScreen: boolean) {
    this.reset(w, onScreen);
  }
  reset(w: World, onScreen: boolean) {
    this.x = between(w.rand, 0, w.w);
    this.y = onScreen ? between(w.rand, 0, w.h) : w.h + 10;
    this.speed = between(w.rand, 10, 26);
    this.ch = pick(w.rand, ['o', '°', 'O', '.', 'o']);
    this.phase = w.rand() * 6.28;
  }
  update(dt: number, w: World) {
    this.y -= this.speed * dt;
    if (this.y < -10) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    drawAscii(ctx, [this.ch], this.x + Math.sin(w.t * 2 + this.phase) * 4, this.y, 14, '#ffffff');
  }
}

class Seaweed implements Actor {
  constructor(
    private x: number,
    private height: number,
    private color: string,
  ) {}
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const tick = Math.floor(w.t * 1.6);
    const lines = Array.from({ length: this.height }, (_, i) => ((i + tick) % 2 ? '(' : ')'));
    drawAscii(ctx, lines, this.x, w.h - this.height * 12.6 - 6, 12, this.color);
  }
}

class Floor implements Actor {
  constructor(private items: { x: number; ch: string; color: string }[]) {}
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    for (const it of this.items) drawAscii(ctx, [it.ch], it.x, w.h - 18, 13, it.color);
  }
}

export function lagoon(): Scene {
  let nextShark = 4;
  return {
    alpha: 0.78,
    backdrop(ctx, w) {
      linear(ctx, w, [
        [0, '#e9fbf8'],
        [0.55, '#c9f1ee'],
        [1, '#a8e3e2'],
      ]);
      // soft light rays drifting through the water
      ctx.save();
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = '#ffffff';
      for (let i = 0; i < 3; i++) {
        const x = ((w.t * 6 + i * 160) % (w.w + 200)) - 100;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x + 40, 0);
        ctx.lineTo(x + 140, w.h);
        ctx.lineTo(x + 60, w.h);
        ctx.fill();
      }
      ctx.restore();
    },
    populate(w) {
      const actors: Actor[] = [];
      const fish = Math.max(7, Math.round((w.w * w.h) / 30000));
      for (let i = 0; i < fish; i++) actors.push(new Fish(w, true));
      for (let i = 0; i < Math.round(w.w / 30); i++) actors.push(new Bubble(w, true));
      for (let x = 14; x < w.w; x += between(w.rand, 50, 110)) {
        actors.push(new Seaweed(x, Math.round(between(w.rand, 3, 7)), pick(w.rand, ['#2e9e6e', '#1f8a5c', '#48b07c'])));
      }
      const floor = [];
      for (let x = 30; x < w.w; x += between(w.rand, 70, 140)) {
        floor.push({ x, ch: pick(w.rand, ['*', '@', '✶']), color: pick(w.rand, ['#ff8a7a', '#e9b872', '#f2a5c0']) });
      }
      actors.push(new Floor(floor));
      return actors;
    },
    spawn(w, actors) {
      if (w.t > nextShark) {
        nextShark = w.t + between(w.rand, 22, 34);
        return [...actors, new Shark(w)];
      }
      return actors;
    },
  };
}

// ================================================================ Meadow (ASCII garden)
const PETALS = ['✿', '❀', '✾', '✽', '♥', '❁'];
const PETAL_COLORS = ['#f28cb1', '#f6c94c', '#b39ddb', '#ff9e7a', '#f06292'];

class Petal implements Actor {
  x = 0;
  y = 0;
  speed = 0;
  drift = 0;
  ch = '✿';
  color = '#f28cb1';
  size = 13;
  phase = 0;
  constructor(w: World, onScreen: boolean) {
    this.reset(w, onScreen);
  }
  reset(w: World, onScreen: boolean) {
    this.x = between(w.rand, 0, w.w);
    this.y = onScreen ? between(w.rand, 0, w.h) : w.h + 12;
    this.speed = between(w.rand, 6, 16);
    this.drift = between(w.rand, -6, 6);
    this.ch = pick(w.rand, PETALS);
    this.color = pick(w.rand, PETAL_COLORS);
    this.size = between(w.rand, 11, 16);
    this.phase = w.rand() * 6.28;
  }
  update(dt: number, w: World) {
    this.y -= this.speed * dt;
    this.x += this.drift * dt;
    if (this.y < -16 || this.x < -16 || this.x > w.w + 16) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    drawAscii(ctx, [this.ch], this.x + Math.sin(w.t + this.phase) * 6, this.y, this.size, this.color);
  }
}

class Butterfly implements Actor {
  x: number;
  y: number;
  vx: number;
  phase: number;
  color: string;
  constructor(w: World) {
    this.x = between(w.rand, 0, w.w);
    this.y = between(w.rand, w.h * 0.15, w.h * 0.7);
    this.vx = between(w.rand, 8, 18) * (w.rand() < 0.5 ? 1 : -1);
    this.phase = w.rand() * 6.28;
    this.color = pick(w.rand, ['#7e57c2', '#ef6c9c', '#ff9800']);
  }
  update(dt: number, w: World) {
    this.x += this.vx * dt;
    if (this.x > w.w + 20) this.x = -20;
    if (this.x < -20) this.x = w.w + 20;
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const open = Math.floor(w.t * 5 + this.phase) % 2 === 0;
    const y = this.y + Math.sin(w.t * 1.3 + this.phase) * 14;
    drawAscii(ctx, [open ? '}i{' : ')i('], this.x, y, 13, this.color);
  }
}

class Garden implements Actor {
  constructor(private plants: { x: number; top: string; color: string; stem: number }[]) {}
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    for (const p of this.plants) {
      const sway = Math.sin(w.t * 1.2 + p.x) * 1.5;
      drawAscii(ctx, [p.top], p.x + sway, w.h - 14 - p.stem * 12.6 - 14, 14, p.color);
      drawAscii(ctx, Array.from({ length: p.stem }, () => '|'), p.x + 3, w.h - 14 - p.stem * 12.6, 12, '#6aa84f');
    }
    for (let x = 0; x < w.w; x += 26) drawAscii(ctx, [',\\|/,'], x, w.h - 15, 11, '#7cb342');
  }
}

export function meadow(): Scene {
  return {
    alpha: 0.62,
    backdrop(ctx, w) {
      linear(ctx, w, [
        [0, '#fffaf1'],
        [0.6, '#fff1e2'],
        [1, '#fde4cf'],
      ]);
    },
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.max(10, Math.round((w.w * w.h) / 22000)); i++) actors.push(new Petal(w, true));
      for (let i = 0; i < 3; i++) actors.push(new Butterfly(w));
      const plants = [];
      for (let x = 18; x < w.w; x += between(w.rand, 45, 90)) {
        plants.push({ x, top: pick(w.rand, ['✿', '❀', '❁', '✾']), color: pick(w.rand, PETAL_COLORS), stem: Math.round(between(w.rand, 1, 4)) });
      }
      actors.push(new Garden(plants));
      return actors;
    },
  };
}

// ================================================================ Ember (dark, pixel blocks)
const EMBER = ['#ff4d1a', '#ff7a1a', '#ffb347', '#ffd27a'];
const FLAME = ['...a...', '..aba..', '.abcba.', '.bcccb.', 'abcdcba', '.bcccb.', '..bbb..'];

class Spark implements Actor {
  x = 0;
  y = 0;
  vy = 0;
  size = 2;
  life = 0;
  max = 1;
  color = '#ff7a1a';
  constructor(w: World, onScreen: boolean) {
    this.reset(w, onScreen);
  }
  reset(w: World, onScreen: boolean) {
    this.x = between(w.rand, 0, w.w);
    this.y = onScreen ? between(w.rand, w.h * 0.2, w.h) : w.h + 4;
    this.vy = between(w.rand, 12, 42);
    this.size = pick(w.rand, [2, 2, 3, 4]);
    this.max = between(w.rand, 4, 10);
    this.life = onScreen ? between(w.rand, 0, this.max) : 0;
    this.color = pick(w.rand, EMBER);
  }
  update(dt: number, w: World) {
    this.y -= this.vy * dt;
    this.x += Math.sin(w.t * 3 + this.y * 0.05) * 6 * dt;
    this.life += dt;
    if (this.life > this.max || this.y < -6) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const fade = 1 - this.life / this.max;
    const flicker = 0.6 + 0.4 * Math.sin(w.t * 12 + this.x);
    ctx.save();
    ctx.globalAlpha *= Math.max(0, fade * flicker);
    ctx.fillStyle = this.color;
    ctx.fillRect(Math.round(this.x), Math.round(this.y), this.size, this.size);
    ctx.restore();
  }
}

class Flame implements Actor {
  x = 0;
  y = 0;
  vy = 0;
  px = 3;
  constructor(w: World, onScreen: boolean) {
    this.reset(w, onScreen);
  }
  reset(w: World, onScreen: boolean) {
    this.x = between(w.rand, 10, w.w - 30);
    this.y = onScreen ? between(w.rand, 0, w.h) : w.h + 30;
    this.vy = between(w.rand, 5, 10);
    this.px = pick(w.rand, [2, 3, 3, 4]);
  }
  update(dt: number, w: World) {
    this.y -= this.vy * dt;
    if (this.y < -40) this.reset(w, false);
  }
  draw(ctx: CanvasRenderingContext2D) {
    ctx.save();
    ctx.globalAlpha *= 0.55;
    drawPixels(ctx, FLAME, this.x, this.y, this.px, { a: EMBER[0]!, b: EMBER[1]!, c: EMBER[2]!, d: EMBER[3]! });
    ctx.restore();
  }
}

export function ember(): Scene {
  return {
    alpha: 0.85,
    backdrop(ctx, w) {
      ctx.fillStyle = '#0e0d0c';
      ctx.fillRect(0, 0, w.w, w.h);
      // fine grid lines
      ctx.strokeStyle = 'rgba(255,255,255,0.035)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0.5; x < w.w; x += 16) {
        ctx.moveTo(x, 0);
        ctx.lineTo(x, w.h);
      }
      for (let y = 0.5; y < w.h; y += 16) {
        ctx.moveTo(0, y);
        ctx.lineTo(w.w, y);
      }
      ctx.stroke();
      // warm glow from below
      const g = ctx.createRadialGradient(w.w * 0.6, w.h * 1.05, 10, w.w * 0.6, w.h * 1.05, w.h * 0.7);
      g.addColorStop(0, 'rgba(255,110,30,0.22)');
      g.addColorStop(1, 'rgba(255,110,30,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w.w, w.h);
    },
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 6000); i++) actors.push(new Spark(w, true));
      for (let i = 0; i < 3; i++) actors.push(new Flame(w, true));
      return actors;
    },
  };
}

// ================================================================ Night (dark, pixel blocks)
const SATELLITE = ['bb.....bb', 'bb.ccc.bb', 'bbbcdcbbb', 'bb.ccc.bb', 'bb.....bb'];
const MOON = ['..mmm.', '.mm...', 'mm....', 'mm....', '.mm...', '..mmm.'];

class Star implements Actor {
  constructor(
    private x: number,
    private y: number,
    private size: number,
    private color: string,
    private speed: number,
    private phase: number,
  ) {}
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    ctx.save();
    ctx.globalAlpha *= 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(w.t * this.speed + this.phase));
    ctx.fillStyle = this.color;
    ctx.fillRect(this.x, this.y, this.size, this.size);
    ctx.restore();
  }
}

class ShootingStar implements Actor {
  x: number;
  y: number;
  dead = false;
  life = 0;
  constructor(w: World) {
    this.x = between(w.rand, w.w * 0.2, w.w);
    this.y = between(w.rand, 0, w.h * 0.4);
  }
  update(dt: number) {
    this.x -= 260 * dt;
    this.y += 120 * dt;
    this.life += dt;
    if (this.life > 1.2) this.dead = true;
  }
  draw(ctx: CanvasRenderingContext2D) {
    ctx.save();
    for (let i = 0; i < 14; i++) {
      ctx.globalAlpha = Math.max(0, (1 - i / 14) * (1 - this.life / 1.2));
      ctx.fillStyle = i === 0 ? '#ffffff' : '#bcd7ff';
      ctx.fillRect(Math.round(this.x + i * 4), Math.round(this.y - i * 1.85), 2, 2);
    }
    ctx.restore();
  }
}

class Satellite implements Actor {
  x: number;
  y: number;
  constructor(w: World) {
    this.x = between(w.rand, w.w * 0.1, w.w * 0.6);
    this.y = between(w.rand, w.h * 0.3, w.h * 0.5);
  }
  update(dt: number, w: World) {
    this.x += 9 * dt;
    if (this.x > w.w + 40) this.x = -40;
  }
  draw(ctx: CanvasRenderingContext2D, w: World) {
    const blink = Math.floor(w.t * 2) % 2 === 0 ? '#ffffff' : '#ff6b6b';
    drawPixels(ctx, SATELLITE, this.x, this.y + Math.sin(w.t * 0.5) * 3, 2, { b: '#5b7cff', c: '#c8cbe0', d: blink });
  }
}

class Moon implements Actor {
  update() {}
  draw(ctx: CanvasRenderingContext2D, w: World) {
    drawPixels(ctx, MOON, w.w - 64, Math.round(w.h * 0.17), 4, { m: '#f3eed2' });
  }
}

export function night(): Scene {
  let nextShooting = 5;
  return {
    alpha: 0.9,
    backdrop(ctx, w) {
      linear(ctx, w, [
        [0, '#090e22'],
        [0.6, '#121638'],
        [1, '#1d1d48'],
      ]);
    },
    populate(w) {
      const actors: Actor[] = [];
      for (let i = 0; i < Math.round((w.w * w.h) / 2600); i++) {
        actors.push(
          new Star(
            Math.round(between(w.rand, 0, w.w)),
            Math.round(between(w.rand, 0, w.h)),
            pick(w.rand, [1, 1, 1, 2]),
            pick(w.rand, ['#ffffff', '#cfe8ff', '#b9a7ff']),
            between(w.rand, 0.6, 2.4),
            w.rand() * 6.28,
          ),
        );
      }
      actors.push(new Moon(), new Satellite(w));
      return actors;
    },
    spawn(w, actors) {
      if (w.t > nextShooting) {
        nextShooting = w.t + between(w.rand, 9, 16);
        return [...actors, new ShootingStar(w)];
      }
      return actors;
    },
  };
}
