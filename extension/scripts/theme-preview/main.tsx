import './preview.css';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { applyTheme, revealTheme, THEMES, type ThemeId } from '@/lib/theme';
import { AssistantMessage, EmptyState, Header, PageButton, UserMessage } from '@/entrypoints/sidepanel/components';
import { Composer } from '@/entrypoints/sidepanel/composer';
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { cn, glass } from '@/lib/utils';
import { SceneCanvas } from '@/entrypoints/sidepanel/scene-canvas';
import { starters } from '@/lib/starters';
import { jelly, jellyfish as jellyScene, manta, SHARK_KINDS, shark, sharks as sharkScene, turtle } from '@/lib/scenes/mosaic';
import { paint, seeded, step, type World } from '@/lib/scenes/engine';
import { messageArea, textLayout } from '@/lib/scenes/signals';

// for the bench and the contrast probe (a dev tool: nothing like this in the panel)
(window as unknown as Record<string, unknown>).__textLayout = textLayout;

const initial = (new URLSearchParams(location.search).get('theme') ?? 'sharks') as ThemeId;
const theme = initial;
applyTheme(initial);
const cites = [{ id: 'c54', chunk_no: 54, heading_path: 'War > Surrender', quote: 'The Instrument of Surrender was signed on 16 December 1971.' }];

const params = new URLSearchParams(location.search);
const empty = params.has('empty'); // the panel before the first question
const bare = params.has('bare'); // the scene alone (to judge the art)
if (params.has('pose')) {
  // still sharks, straight, no tail wave: judge the silhouette itself
  const canvas = document.createElement('canvas');
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  const world = { w: innerWidth, h: innerHeight, t: 0, rand: seeded(3), dpr: 1, calm: 0 };
  sharkScene().backdrop(ctx, world);
  // each kind of shark in a different colouring, pointing left so the whole body is in view
  // &scale=<n>: their real size in the panel is 0.42-0.64; &dpr=<n> for the screen's density
  const scale = Number(params.get('scale') ?? 0.8);
  world.dpr = Number(params.get('dpr') ?? 1);
  canvas.width = innerWidth * world.dpr;
  canvas.height = innerHeight * world.dpr;
  canvas.style.width = `${innerWidth}px`;
  canvas.style.height = `${innerHeight}px`;
  ctx.setTransform(world.dpr, 0, 0, world.dpr, 0, 0);
  sharkScene().backdrop(ctx, world);
  SHARK_KINDS.forEach((kind, i) => {
    shark(world, scale, { x: 40, y: 110 + i * (innerHeight / 4.2), angle: Math.PI }, kind, i).draw(ctx, world);
    // and the same kind pointing up and to the right (tiles at an angle)
    shark(world, scale, { x: innerWidth - 60, y: 60 + i * (innerHeight / 4.2), angle: -0.8 }, kind, i).draw(ctx, world);
  });
} else if (params.has('bench')) {
  // frame cost: each animated theme stepped and painted as in the panel (layer, veil, glows) for 300 frames;
  // &dpr=<scale>&pw&ph&calm&mood. Prints the time per frame (p50 / p95 / max) for each theme.
  const pw = Number(params.get('pw') ?? 420);
  const ph = Number(params.get('ph') ?? 860);
  const dpr = Number(params.get('dpr') ?? 2);
  const out = document.createElement('pre');
  out.style.cssText = 'font: 15px monospace; padding: 12px; background: #fff; color: #000; margin: 0';
  document.body.appendChild(out);
  const gl = document.createElement('canvas').getContext('webgl');
  const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
  const renderer = gl && dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : 'no webgl';
  const lines: string[] = [`${pw}×${ph} @${dpr}x, 300 frames each (ms per frame: step + paint)`, `renderer: ${renderer.slice(0, 60)}`];
  for (const t of THEMES.filter((x) => x.scene)) {
    const scene = t.scene!();
    const canvas = document.createElement('canvas');
    canvas.width = pw * dpr;
    canvas.height = ph * dpr;
    const c = canvas.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const layer = document.createElement('canvas');
    layer.width = pw * dpr;
    layer.height = ph * dpr;
    const lc = layer.getContext('2d')!;
    const calm = params.has('calm') ? 1 : 0;
    const world: World = { w: pw, h: ph, t: 0, rand: seeded(7), dpr, calm, mood: 0, events: [], text: calm ? { x: 16, y: 120, w: pw - 32, h: 260 } : null };
    let actors = scene.populate(world);
    const times: number[] = [];
    for (let f = 0; f < 330; f++) {
      if (f === 100) world.events = [{ kind: 'done', x: pw / 2, y: ph - 70, t: world.t }];
      const t0 = performance.now();
      step(world, actors, 1 / 30, { calm, mood: Number(params.get('mood') ?? 0) });
      if (scene.spawn) actors = scene.spawn(world, actors);
      paint(c, lc, scene, world, actors);
      // main-thread time only, as in the panel (no read-back: that would stall on the GPU every frame)
      if (f >= 30) times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const q = (p: number) => times[Math.min(times.length - 1, Math.floor(p * times.length))]!.toFixed(1);
    lines.push(`${t.id.padEnd(10)} p50 ${q(0.5)}  p95 ${q(0.95)}  max ${q(1)}`);
  }
  if (params.has('prof')) {
    // where a theme's time goes: each actor kind's draw, summed over the frames (and the backdrop, the composite)
    const t = THEMES.find((x) => x.id === (params.get('prof') || 'sharks'))!;
    const scene = t.scene!();
    const canvas = document.createElement('canvas');
    canvas.width = pw * dpr;
    canvas.height = ph * dpr;
    const c = canvas.getContext('2d')!;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const layer = document.createElement('canvas');
    layer.width = pw * dpr;
    layer.height = ph * dpr;
    const lc = layer.getContext('2d')!;
    lc.setTransform(dpr, 0, 0, dpr, 0, 0);
    const world: World = { w: pw, h: ph, t: 0, rand: seeded(7), dpr, calm: 0, mood: 0, events: [] };
    const actors = scene.populate(world);
    const cost = new Map<string, number>();
    const add = (k: string, ms: number) => cost.set(k, (cost.get(k) ?? 0) + ms);
    for (let f = 0; f < 200; f++) {
      let t0 = performance.now();
      step(world, actors, 1 / 30, { calm: 0, mood: 0 });
      add('update (all)', performance.now() - t0);
      t0 = performance.now();
      scene.backdrop(c, world);
      add('backdrop', performance.now() - t0);
      for (const a of actors) {
        t0 = performance.now();
        a.draw(lc, world);
        add(a.constructor.name, performance.now() - t0);
      }
      t0 = performance.now();
      c.drawImage(layer, 0, 0);
      add('composite', performance.now() - t0);
    }
    lines.push('', `${t.id}: ms per frame by part`);
    for (const [k, v] of [...cost].sort((a, b) => b[1] - a[1])) lines.push(`  ${k.padEnd(14)} ${(v / 200).toFixed(2)}`);
  }
  out.textContent = lines.join('\n');
} else if (params.has('hammer')) {
  // a hammerhead turning (straight, a gentle curve, a tight turn): does the hammer stay a hammer?
  const canvas = document.createElement('canvas');
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  const world = { w: innerWidth, h: innerHeight, t: 0, rand: seeded(3), dpr: 1, calm: 0 };
  sharkScene().backdrop(ctx, world);
  const big = params.has('big');
  const cases: [number, number, number][] = big ? [[200, 300, 0.9], [200, 700, -1.6]] : [[110, 130, 0], [330, 130, 0.9], [110, 420, 2], [330, 420, -1.6], [220, 680, 3]];
  for (const [x, y, turn] of cases) {
    const s = shark(world, big ? 1 : 0.5, { x, y, angle: -0.9 }, 'hammerhead', 1) as unknown as {
      update: (d: number, w: unknown) => void; draw: (c: CanvasRenderingContext2D, w: unknown) => void;
      target: { x: number; y: number }; retarget: number; still: boolean;
    };
    (s as { still: boolean }).still = false;
    // swim a little while turning toward a target off to one side, then draw
    for (let f = 0; f < 40; f++) {
      s.target = { x: x + Math.cos(-0.9 + turn) * 400, y: y + Math.sin(-0.9 + turn) * 400 };
      s.retarget = 99;
      world.t += 1 / 30;
      s.update(1 / 30, world);
    }
    s.draw(ctx, world);
    // debug: the path (blue), the body as drawn (red), the head (green)
    const dbg = s as unknown as { frames(): { px: number; py: number }[]; drawn(): { px: number; py: number }[]; head: { x: number; y: number } };
    ctx.fillStyle = 'rgba(0,0,255,0.7)';
    for (const f of dbg.frames()) ctx.fillRect(f.px - 1, f.py - 1, 2, 2);
    ctx.fillStyle = 'rgba(255,0,0,0.8)';
    for (const f of dbg.drawn()) ctx.fillRect(f.px - 1, f.py - 1, 2, 2);
    ctx.fillStyle = '#0a0';
    ctx.fillRect(dbg.head.x - 3, dbg.head.y - 3, 6, 6);
    // where the hammer should be: across the body at its front, ±1.7 × the body's half-width
    const d = dbg.drawn();
    const f0 = d[0]!;
    const f3 = d[Math.min(d.length - 1, 3)]!;
    const L = (s as unknown as { length: number }).length;
    const W = L * 0.11 * 1.7;
    const nx = (f3.py - f0.py) / Math.hypot(f3.px - f0.px, f3.py - f0.py);
    const ny = -(f3.px - f0.px) / Math.hypot(f3.px - f0.px, f3.py - f0.py);
    ctx.strokeStyle = '#0a0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(f0.px + nx * W, f0.py + ny * W);
    ctx.lineTo(f0.px - nx * W, f0.py - ny * W);
    ctx.stroke();
  }
} else if (params.has('vpose')) {
  // still visitors (manta, turtle) and each jelly kind, big enough to judge their shapes
  const canvas = document.createElement('canvas');
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  const world = { w: innerWidth, h: innerHeight, t: 0, rand: seeded(3), dpr: 1, calm: 0 };
  sharkScene().backdrop(ctx, world);
  manta(world, { x: 330, y: 190, angle: 0 }).draw(ctx, world);
  turtle(world, { x: 300, y: 470, angle: 0 }).draw(ctx, world);
  turtle(world, { x: 330, y: 700, angle: -0.6 }).draw(ctx, world);
} else if (params.has('jkinds')) {
  const canvas = document.createElement('canvas');
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  const world = { w: innerWidth, h: innerHeight, t: 0, rand: seeded(3), dpr: 1, calm: 0 };
  jellyScene().backdrop(ctx, world);
  (['nettle', 'moon', 'atolla', 'comb'] as const).forEach((k, i) => {
    jelly(world, { x: 70 + (i % 2) * 200, y: 120 + Math.floor(i / 2) * 330, heading: -Math.PI / 2 }, k).draw(ctx, world);
  });
} else if (params.has('jpose')) {
  // still jellies: a row per heading, a column per sub-tile offset. The dome should look the same across a row
  // (moving) and keep its shape down the column (turning).
  const canvas = document.createElement('canvas');
  const dpr = Number(params.get('dpr') ?? 1);
  canvas.width = innerWidth * dpr;
  canvas.height = innerHeight * dpr;
  canvas.style.width = `${innerWidth}px`;
  canvas.style.height = `${innerHeight}px`;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const world = { w: innerWidth, h: innerHeight, t: 0, rand: seeded(3), dpr, calm: 0 };
  jellyScene().backdrop(ctx, world);
  const headings = [-90, -45, 0, 60, 135, 200];
  headings.forEach((deg, r) => {
    [0, 3.7, 7.3].forEach((dx, c) => {
      const x = 70 + c * 140 + dx;
      const y = 60 + r * (innerHeight - 60) / headings.length + dx * 0.6;
      jelly(world, { x, y, heading: (deg * Math.PI) / 180, size: 46 }).draw(ctx, world);
    });
  });
} else if (params.has('at')) {
  // frames of the theme's scene side by side (30 fps, stepped exactly, drawn as the panel draws them): consecutive
  // ones to judge how steady the animals look as they move, or every few seconds for a time-lapse.
  // &at=<first frame>&n=<frames>&every=<frames apart, default 1>&pw=<panel width>&ph=<panel height>&dpr=<scale>
  // &seed=<n>&calm  &mood=<0..1> (the assistant thinking)  &text=x,y,w,h (where the messages are, while calm)
  // &send=<frame>,&done=<frame> (a ripple from the message box)  &pointer=x,y (the mouse, from the first frame)
  const at = Number(params.get('at'));
  const count = Number(params.get('n') ?? 4);
  const every = Number(params.get('every') ?? 1);
  const pw = Number(params.get('pw') ?? 400);
  const ph = Number(params.get('ph') ?? 760);
  const dpr = Number(params.get('dpr') ?? 1);
  const canvas = document.createElement('canvas');
  canvas.width = pw * count * dpr;
  canvas.height = ph * dpr;
  canvas.style.width = `${pw * count}px`;
  canvas.style.height = `${ph}px`;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;
  const scene = THEMES.find((t) => t.id === initial)?.scene?.() ?? sharkScene();
  const calm = params.has('calm') ? 1 : 0;
  const text = params.get('text')?.split(',').map(Number);
  const pointer = params.get('pointer')?.split(',').map(Number);
  const world: World = {
    w: pw, h: ph, t: 0, rand: seeded(Number(params.get('seed') ?? 7)), dpr, calm, mood: 0, events: [],
    text: text?.length === 4 ? { x: text[0]!, y: text[1]!, w: text[2]!, h: text[3]! } : null,
    pointer: pointer?.length === 2 ? { x: pointer[0]!, y: pointer[1]! } : null,
  };
  const targets = { calm, mood: Number(params.get('mood') ?? 0) };
  const eventAt = (kind: 'send' | 'done') => (params.has(kind) ? Number(params.get(kind)) : -1);
  let actors = scene.populate(world);
  const slot = document.createElement('canvas');
  slot.width = pw * dpr;
  slot.height = ph * dpr;
  const sctx = slot.getContext('2d')!;
  const layer = document.createElement('canvas');
  layer.width = pw * dpr;
  layer.height = ph * dpr;
  const lctx = layer.getContext('2d')!;
  for (let f = 0; f < at + (count - 1) * every + 1; f++) {
    for (const kind of ['send', 'done'] as const)
      if (eventAt(kind) === f) world.events = [...(world.events ?? []), { kind, x: pw / 2, y: ph - 70, t: world.t }];
    // &touch=<frame>: a click in the middle of the panel
    if (params.has('touch') && Number(params.get('touch')) === f) world.events = [...(world.events ?? []), { kind: 'touch', x: pw / 2, y: ph * 0.45, t: world.t }];
    step(world, actors, 1 / 30, targets);
    if (scene.spawn) actors = scene.spawn(world, actors);
    actors = actors.filter((a) => !a.dead);
    if (f < at || (f - at) % every) continue;
    const i = (f - at) / every;
    // each frame in its own panel-sized slot: whole tiles from the slot's corner, as in the panel
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paint(sctx, lctx, scene, world, actors);
    ctx.drawImage(slot, i * pw * dpr, 0);
    if (world.text) {
      ctx.strokeStyle = 'rgba(255,0,140,0.5)';
      ctx.strokeRect(i * pw * dpr + world.text.x * dpr, world.text.y * dpr, world.text.w * dpr, world.text.h * dpr);
    }
    ctx.fillStyle = '#c33';
    ctx.fillRect((i + 1) * pw * dpr - 1, 0, 1, ph * dpr);
  }
} else if (params.has('contrast')) {
  // worst-case text contrast while reading: the real panel over the real scene; every 250 ms for 15 s, the scene's
  // pixels behind the messages are read and the text colours' WCAG contrast against the worst of them is kept
  createRoot(document.getElementById('root')!).render(<Panel />);
  const lum = (r: number, g: number, b: number) => {
    const f = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  const parse = (css: string) => {
    const c = document.createElement('canvas').getContext('2d')!;
    c.fillStyle = css;
    c.fillRect(0, 0, 1, 1);
    const d = c.getImageData(0, 0, 1, 1).data;
    return lum(d[0]!, d[1]!, d[2]!);
  };
  const worst = { fg: Infinity, muted: Infinity, samples: 0, pixels: 0 };
  let worstAt = '';
  setTimeout(() => {
    const cs = getComputedStyle(document.documentElement);
    const fg = parse(cs.getPropertyValue('--foreground'));
    const muted = parse(cs.getPropertyValue('--muted-foreground'));
    const bg = parse(cs.getPropertyValue('--background'));
    const id = setInterval(() => {
      const canvas = document.querySelector('canvas');
      const area = messageArea();
      const layout = textLayout();
      if (!canvas || !area) return;
      // only the pixels behind text count (the art shows between paragraphs and in the margins by design)
      const inText = (x: number, y: number) => !layout?.lines || layout.lines.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
      const k = canvas.width / canvas.getBoundingClientRect().width;
      const d = canvas.getContext('2d')!.getImageData(Math.round(area.x * k), Math.round(area.y * k), Math.round(area.w * k), Math.round(area.h * k)).data;
      for (let i = 0; i < d.length; i += 4) {
        // the canvas is see-through where nothing is drawn: there the page background shows (counted as is)
        const px0 = (i / 4) % Math.round(area.w * k);
        const py0 = Math.floor(i / 4 / Math.round(area.w * k));
        if (!inText(area.x + px0 / k, area.y + py0 / k)) continue;
        const a = d[i + 3]! / 255;
        const l = a ? lum(d[i]!, d[i + 1]!, d[i + 2]!) * a + bg * (1 - a) : bg;
        if (ratio(muted, l) < worst.muted) {
          const px = (i / 4) % Math.round(area.w * k);
          const py = Math.floor(i / 4 / Math.round(area.w * k));
          worstAt = `at (${(area.x + px / k).toFixed(0)}, ${(area.y + py / k).toFixed(0)}) rgba(${d[i]},${d[i + 1]},${d[i + 2]},${d[i + 3]}) sample ${worst.samples} area ${JSON.stringify(area)}`;
        }
        worst.fg = Math.min(worst.fg, ratio(fg, l));
        worst.muted = Math.min(worst.muted, ratio(muted, l));
        worst.pixels++;
      }
      if (++worst.samples >= 60) {
        clearInterval(id);
        const out = document.createElement('pre');
        out.id = 'contrast';
        out.style.cssText = 'position:fixed;top:0;left:0;z-index:99;font:16px monospace;background:#fff;color:#000;padding:10px;margin:0';
        out.textContent = `${initial}: worst text contrast over ${worst.samples} samples (${(worst.pixels / 1e6).toFixed(1)}M px)\n  foreground ${worst.fg.toFixed(2)}:1\n  muted      ${worst.muted.toFixed(2)}:1\n${worstAt.replace(' area', '\n area')}`;
        document.body.appendChild(out);
      }
    }, 250);
  }, 5000); // after the fade into reading has settled (it eases in over a second or so)
} else if (bare) {
  createRoot(document.getElementById('root')!).render(<SceneCanvas theme={theme} calm={params.has('calm')} />);
} else createRoot(document.getElementById('root')!).render(<Panel />);

function Panel() {
  const [theme, setTheme] = useState(initial);
  const choose = (id: ThemeId, from?: { x: number; y: number }) =>
    revealTheme(() => {
      applyTheme(id);
      flushSync(() => setTheme(id));
    }, from);
  return (
  <TooltipProvider>
    <main className="flex h-screen flex-col">
      <SceneCanvas theme={theme} calm={!empty} mode={params.has('pagecanvas') ? 'page' : 'auto'} />
      <Header backendOk canReset onNewChat={() => {}} theme={theme} onTheme={choose}
        page={<PageButton title="Large language model - Wikipedia" url="https://en.wikipedia.org/wiki/Large_language_model"
          status={<span><span className="font-medium text-success">Ready</span> · 12,046 tokens · semantic search</span>}
          statusText="Ready, 12,046 tokens" tone="ready" onRefresh={() => {}} />} />
      {/* the conversation, laid out as in App.tsx (&long: several turns; &scrolltop: scrolled up, so the jump button shows) */}
      <MessageScrollerProvider autoScroll>
        <MessageScroller className="flex-1">
          <MessageScrollerViewport aria-label="Conversation">
            <MessageScrollerContent className="scene-text reading-column-padded gap-5 px-4 py-4">
              {empty
                ? theme === 'plain' && <EmptyState className="mt-auto mb-1" suggestions={starters('page', ['History', 'Training cost'])} disabled={false} onPick={() => {}} />
                : Array.from({ length: params.has('long') ? 4 : 1 }, (_, i) => (
                    <MessageScrollerItem key={i} messageId={String(i)} className="flex flex-col gap-5">
                      <UserMessage text="What does the page say about scaling laws?" />
                      <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: i, role: 'assistant', citations: cites,
                        text: 'Larger models trained on **more data** keep improving in a predictable way [c54].\n\n- **Compute** and **data** should grow together.\n- Returns diminish but don\'t stop.' }} />
                    </MessageScrollerItem>
                  ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton className={cn(glass, 'rounded-full hover:bg-muted')} />
        </MessageScroller>
      </MessageScrollerProvider>
      <ScrollUp />
      <Composer value={params.has('slash') ? '/' : ''} onChange={() => {}} onSubmit={() => {}} onStop={() => {}} busy={params.has('busy')} disabled={false}
        placeholder="Ask about “Large language model”…" inputRef={{ current: null }}
        context={{ kind: 'page', title: 'Large language model', detail: 'semantic search' }}
        hints={empty ? starters('page', ['History', 'Training cost']) : undefined} />
      <div aria-hidden className="basis-0" style={{ flexGrow: empty ? (theme === 'plain' ? 1 : 1.6) : 0 }} />
    </main>
  </TooltipProvider>
  );
}

/** &scrolltop: scroll the conversation to the top once it has settled (the jump-to-latest button then shows). */
function ScrollUp() {
  useEffect(() => {
    if (!params.has('scrolltop')) return;
    const id = setTimeout(() => {
      const v = document.querySelector<HTMLElement>('[data-slot=message-scroller-viewport]');
      v?.scrollTo({ top: 0 });
    }, 600);
    return () => clearTimeout(id);
  }, []);
  return null;
}
