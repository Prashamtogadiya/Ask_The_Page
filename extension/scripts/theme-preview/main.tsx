import './preview.css';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { applyTheme, revealTheme, type ThemeId } from '@/lib/theme';
import { AssistantMessage, EmptyState, Header, PageChip, UserMessage } from '@/entrypoints/sidepanel/components';
import { Composer } from '@/entrypoints/sidepanel/composer';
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
      <section className="scene-text flex flex-1 basis-0 flex-col gap-5 overflow-hidden px-4 py-4">
        {empty ? (
          theme === 'plain' && <EmptyState className="mt-auto mb-1" suggestions={starters('page', ['History', 'Training cost'])} disabled={false} onPick={() => {}} />
        ) : (
          <>
            <UserMessage text="What does the page say about scaling laws?" />
            <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: 1, role: 'assistant', citations: cites,
              text: 'Larger models trained on **more data** keep improving in a predictable way [c54].\n\n- **Compute** and **data** should grow together.\n- Returns diminish but don\'t stop.' }} />
          </>
        )}
      </section>
      <Composer value="" onChange={() => {}} onSubmit={() => {}} onStop={() => {}} busy={false} disabled={false}
        placeholder="Ask about “Large language model”…" inputRef={{ current: null }}
        context={{ kind: 'page', title: 'Large language model', detail: 'semantic search' }}
        hints={empty ? starters('page', ['History', 'Training cost']) : undefined} />
      <div aria-hidden className="basis-0" style={{ flexGrow: empty ? (theme === 'plain' ? 1 : 1.6) : 0 }} />
    </main>
  </TooltipProvider>
  );
}
