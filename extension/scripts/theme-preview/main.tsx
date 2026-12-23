import './preview.css';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { applyTheme, type ThemeId } from '@/lib/theme';
import { AssistantMessage, EmptyState, Header, PageChip, UserMessage } from '@/entrypoints/sidepanel/components';
import { Composer } from '@/entrypoints/sidepanel/composer';
import { SceneCanvas } from '@/entrypoints/sidepanel/scene-canvas';
import { starters } from '@/lib/starters';

const theme = (new URLSearchParams(location.search).get('theme') ?? 'lagoon') as ThemeId;
applyTheme(theme);
const cites = [{ id: 'c54', chunk_no: 54, heading_path: 'War > Surrender', quote: 'The Instrument of Surrender was signed on 16 December 1971.' }];

createRoot(document.getElementById('root')!).render(
  <TooltipProvider>
    <main className="flex h-screen flex-col">
      <SceneCanvas theme={theme} />
      <Header backendOk canReset onNewChat={() => {}} theme={theme} onTheme={() => {}} />
      <PageChip title="Large language model" status={<span><span className="font-medium text-success">Ready</span> · 12,046 tokens · semantic search</span>} onRefresh={() => {}} />
      <section className="flex flex-1 flex-col gap-5 overflow-hidden px-4 py-4">
        <EmptyState suggestions={starters('page', ['History', 'Training cost'])} disabled={false} onPick={() => {}} />
        <UserMessage text="What does the page say about scaling laws?" />
        <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: 1, role: 'assistant', citations: cites,
          text: 'Larger models trained on **more data** keep improving in a predictable way [c54].\n\n- **Compute** and **data** should grow together.\n- Returns diminish but don\'t stop.' }} />
      </section>
      <Composer value="" onChange={() => {}} onSubmit={() => {}} onStop={() => {}} busy={false} disabled={false}
        placeholder="Ask about “Large language model”…" inputRef={{ current: null }}
        context={{ kind: 'page', title: 'Large language model', detail: 'semantic search' }} />
    </main>
  </TooltipProvider>,
);
