import './preview.css';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { applyTheme, type ThemeId } from '@/lib/theme';
import { AssistantMessage, EmptyState, Header, PageChip, UserMessage } from '@/entrypoints/sidepanel/components';
import { Composer } from '@/entrypoints/sidepanel/composer';
import { SceneCanvas } from '@/entrypoints/sidepanel/scene-canvas';
import { starters } from '@/lib/starters';
import { SHARK_KINDS, shark, sharks as sharkScene } from '@/lib/scenes/mosaic';
import { seeded } from '@/lib/scenes/engine';

const theme = (new URLSearchParams(location.search).get('theme') ?? 'sharks') as ThemeId;
applyTheme(theme);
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
} else if (bare) {
  createRoot(document.getElementById('root')!).render(<SceneCanvas theme={theme} calm={params.has('calm')} />);
} else createRoot(document.getElementById('root')!).render(
  <TooltipProvider>
    <main className="flex h-screen flex-col">
      <SceneCanvas theme={theme} calm={!empty} />
      <Header backendOk canReset onNewChat={() => {}} theme={theme} onTheme={() => {}} />
      <PageChip title="Large language model" status={<span><span className="font-medium text-success">Ready</span> · 12,046 tokens · semantic search</span>} onRefresh={() => {}} />
      <section className="scene-text flex flex-1 flex-col gap-5 overflow-hidden px-4 py-4">
        {empty ? (
          theme === 'plain' && <EmptyState suggestions={starters('page', ['History', 'Training cost'])} disabled={false} onPick={() => {}} />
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
    </main>
  </TooltipProvider>,
);
