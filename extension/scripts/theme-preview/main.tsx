import './preview.css';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { applyTheme, revealTheme, THEMES, type ThemeId } from '@/lib/theme';
import { AssistantMessage, EmptyState, Header, PageChip, UserMessage } from '@/entrypoints/sidepanel/components';
import { Composer } from '@/entrypoints/sidepanel/composer';
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { cn, glass } from '@/lib/utils';
import { SceneCanvas } from '@/entrypoints/sidepanel/scene-canvas';
import { starters } from '@/lib/starters';
import { jelly, jellyfish as jellyScene, SHARK_KINDS, shark, sharks as sharkScene } from '@/lib/scenes/mosaic';
import { seeded } from '@/lib/scenes/engine';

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
  SHARK_KINDS.forEach((kind, i) => {
    shark(world, 0.8, { x: 40, y: 110 + i * (innerHeight / 4.2), angle: Math.PI }, kind, i).draw(ctx, world);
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
  // frames of the theme's scene side by side (30 fps, stepped exactly): consecutive ones to judge how steady the animals look as they
  // move, or every few seconds for a time-lapse. &at=<first frame>&n=<frames>&every=<frames apart, default 1>
  // &pw=<panel width>&ph=<panel height>&dpr=<scale>&seed=<n>&calm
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
  const world = { w: pw, h: ph, t: 0, rand: seeded(Number(params.get('seed') ?? 7)), dpr, calm: params.has('calm') ? 1 : 0 };
  const actors = scene.populate(world);
  for (let f = 0; f < at + (count - 1) * every + 1; f++) {
    world.t += 1 / 30;
    for (const a of actors) a.update(1 / 30, world);
    if (f < at || (f - at) % every) continue;
    const i = (f - at) / every;
    // each frame in its own panel-sized slot: whole tiles from the slot's corner, as in the panel
    const slot = document.createElement('canvas');
    slot.width = pw * dpr;
    slot.height = ph * dpr;
    const sctx = slot.getContext('2d')!;
    sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    scene.backdrop(sctx, world);
    for (const a of actors) a.draw(sctx, world);
    ctx.drawImage(slot, i * pw * dpr, 0);
    ctx.fillStyle = '#c33';
    ctx.fillRect((i + 1) * pw * dpr - 1, 0, 1, ph * dpr);
  }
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
      <SceneCanvas theme={theme} calm={!empty} />
      <Header backendOk canReset onNewChat={() => {}} theme={theme} onTheme={choose} />
      <PageChip title="Large language model" status={<span><span className="font-medium text-success">Ready</span> · 12,046 tokens · semantic search</span>} onRefresh={() => {}} />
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
      <Composer value={params.has('slash') ? '/' : ''} onChange={() => {}} onSubmit={() => {}} onStop={() => {}} busy={false} disabled={false}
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
