// Dev tool: render the side-panel components with sample data to static HTML for a visual check.
// Run: pnpm dlx tsx scripts/preview-ui.tsx <out.html> [dark]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { TooltipProvider } from '../components/ui/tooltip';
import { AssistantMessage, EmptyState, Header, IndexCard, PageButton, UserMessage } from '../entrypoints/sidepanel/components';
import { Composer, type ComposerContext } from '../entrypoints/sidepanel/composer';
import { starters } from '../lib/starters';

const cites = [
  { id: 'c54', chunk_no: 54, heading_path: 'War > Surrender', quote: 'The Instrument of Surrender was signed on 16 December 1971 at the Ramna Race Course in Dhaka.' },
  { id: 'c52', chunk_no: 52, heading_path: 'War > Ceasefire', quote: 'Hostilities officially ended at 14:30 GMT on 17 December.' },
];
const answer = `The war ended with a ceasefire on **17 December 1971** [\u200bc52], one day after the surrender [c54].

| Event | Date | Place |
|---|---|---|
| Instrument of Surrender | 16 Dec 1971 | Dhaka [c54] |
| Ceasefire | 17 Dec 1971 | Western front [c52] |

- Signed by **Lt Gen Jagjit Singh Aurora** and **Lt Gen A. A. K. Niazi** [c54].`;
const html = renderToStaticMarkup(
  <TooltipProvider><main className="flex flex-col">
    <Header backendOk={true} canReset={true} onNewChat={() => {}} theme="sharks" onTheme={() => {}}
      page={<PageButton favicon="https://en.wikipedia.org/static/favicon/wikipedia.ico" title="India–Pakistan war of 1971 - Wikipedia" url="https://en.wikipedia.org/wiki/India%E2%80%93Pakistan_war_of_1971" status={<span><span className="ok-text">Ready</span> · 71,730 tokens · semantic search · Gemini 2</span>} statusText="Ready, 71,730 tokens" tone="ready" onRefresh={() => {}} />} />
    <section className="flex flex-col gap-5 px-4 py-4">
      <EmptyState suggestions={starters('page', ['History', 'Training cost'])} disabled={false} onPick={() => {}} />
      <UserMessage text="When did the war end and who signed the surrender? Put it in a table." />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: 1, role: 'assistant', text: answer, citations: cites,
        feedback: 1,
        warnings: [{ type: 'low_confidence', message: 'Parts of this answer may not be supported by the page.' }],
        done: { thread_id: 't', trace_id: 'abc', route: 'page_qa', verdict: 'partial', attempts: 0, latency_ms: 4300, retrieve_ms: 900, ttft_ms: 2400, tokens: { in: 3378, out: 184 }, model: 'x',
                context: { strategy: 'rag', chunks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], tokens: 2900 } } }} />
      <UserMessage text="What is the current price of an Nvidia H100?" />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} onDecide={() => {}} msg={{ id: 10, role: 'assistant', text: "This page doesn't say. The excerpts cover model architecture and training costs.",
        approval: { kind: 'web_search', query: 'What is the current price of an Nvidia H100?', reason: 'page_doesnt_say', threadId: 't', status: 'pending' } }} />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: 11, role: 'assistant', text: "This page doesn't say.",
        approval: { kind: 'web_search', query: 'x', reason: 'page_doesnt_say', threadId: 't', status: 'approved', searchedFor: 'Nvidia H100 GPU price' } }} />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: 12, role: 'assistant', web: true,
        text: 'A new H100 typically costs **$25,000–$40,000** [w2, w5].\n\n* **Used units:** $15,000–$28,000 [w5].\n* **Cloud rental:** about $2–$3 per GPU-hour [w3].',
        citations: [
          { id: 'w2', kind: 'web', chunk_no: 2, heading_path: 'H100 price guide', title: 'H100 price guide', url: 'https://www.example-hardware.com/h100', quote: 'The H100 sells for $25,000 to $40,000.' },
          { id: 'w5', kind: 'web', chunk_no: 5, heading_path: 'GPU market 2026', title: 'GPU market 2026', url: 'https://enzu.com/nvidia-h100.php', quote: 'Used cards sell for $15,000 to $28,000.' },
          { id: 'w3', kind: 'web', chunk_no: 3, heading_path: 'Cloud GPU pricing', title: 'Cloud GPU pricing', url: 'https://cyfuture.ai/kb/gpu', quote: 'On-demand H100 rental costs about $2 to $3 per hour.' },
        ],
        done: { thread_id: 't', trace_id: 'abc', route: 'page_qa', verdict: 'supported', attempts: 0, latency_ms: 7300, retrieve_ms: 0, ttft_ms: 2100, tokens: { in: 2400, out: 160 }, model: 'gemini-3.5-flash-lite',
                context: { strategy: 'web', chunks: [], tokens: 0 } } }} />
      <UserMessage text="What does https://fastapi.tiangolo.com/tutorial/server-sent-events/ say about keep-alive?" />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} onDecide={() => {}} msg={{ id: 13, role: 'assistant', text: '',
        approval: { kind: 'fetch_link', query: '', url: 'https://fastapi.tiangolo.com/tutorial/server-sent-events/', reason: 'asked', threadId: 't', status: 'pending' } }} />
      <UserMessage text="give me time line of this war" />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} msg={{ id: 2, role: 'assistant', text: '', status: "Groq's free per-minute limit reached. Retrying automatically", statusUntil: Date.now() + 37000 }} />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} onRetry={() => {}} msg={{ id: 3, role: 'assistant', text: '', error: "Groq's free usage limit is reached.", errorCode: 'rate_limited', retryAfterS: 1565, retryAt: Date.now() + 1565000 }} />
      <AssistantMessage onCite={() => {}} onFeedback={() => {}} onRetry={() => {}} msg={{ id: 4, role: 'assistant', text: '', error: 'Answering failed (AdminShutdown).', errorCode: 'llm_error' }} />
      <IndexCard body={{ url: '', title: 'x', markdown: '', content_hash: '', source_type: 'html', metadata: {} }}
        estimate={{ n_tokens: 46868, n_chunks: 165, strategy: 'rag', chunks_to_embed: 165, planned_model: 'gemini-embedding-2', est_seconds: 160, partial: false }}
        usage={[{ model: 'gemini-embedding-001', used: 0, limit: 1000, remaining: 0, exhausted: true },
                { model: 'gemini-embedding-2', used: 250, limit: 1000, remaining: 750, exhausted: false },
                { model: 'jina-embeddings-v5-text-nano', used: 0, limit: null, remaining: null, exhausted: false }]}
        onIndex={() => {}} />
    </section>
    {([
      [{ kind: 'page', title: 'Large language model', detail: 'semantic search' }, '', 'Ask about “Large language model”…', false],
      [{ kind: 'selection', title: 'Selection', detail: '165 words', text: 'Similarly to other sequence transduction models…', status: 'ready', onRemove: () => {} }, 'Explain the embedding sharing', '', false],
      [{ kind: 'video', title: 'But what is a neural network? | Deep learning chapter 1', detail: '18:25' }, '', 'Ask about “But what is a neural network?…”…', true],
      [{ kind: 'pasted', title: 'Pasted text', detail: '2,310 words', text: 'x', status: 'ready', onRemove: () => {} }, '/', '', false],
      [{ kind: 'pdf', title: '1706.03762', detail: '15 pages' }, 'x'.repeat(1820), '', false],
    ] as [ComposerContext, string, string, boolean][]).map(([ctx, value, ph, busy], i) => (
      <Composer key={i} value={value} onChange={() => {}} onSubmit={() => {}} onStop={() => {}} busy={busy} disabled={false}
        placeholder={ph} context={ctx} inputRef={{ current: null }} />
    ))}
  </main></TooltipProvider>,
);
// use the compiled Tailwind CSS from the real build (run `pnpm build` first)
// `composer` as a second argument renders only the composer variants (easier to inspect).
const onlyComposer = process.argv.includes('composer');
const dark = process.argv.includes('dark');
// `backdrop=<image>`: simulate the live page snapshot behind the glass (the real one comes from captureVisibleTab)
const backdropArg = process.argv.find((a) => a.startsWith('backdrop='))?.slice(9);
const backdropHtml = backdropArg
  ? `<div style="position:fixed;inset:0;z-index:-20;overflow:hidden;pointer-events:none"><img src="data:image/png;base64,${readFileSync(backdropArg).toString('base64')}" style="position:absolute;inset:-12%;width:124%;height:124%;max-width:none;object-fit:cover;object-position:right;filter:blur(40px) saturate(1.8)"><div style="position:absolute;inset:0;background:var(--veil)"></div></div>`
  : '';
const composerHtml = renderToStaticMarkup(
  <TooltipProvider><main className="flex flex-col gap-1 py-2">
    {([
      [{ kind: 'page', title: 'Large language model', detail: 'semantic search' }, '', 'Ask about “Large language model”…', false],
      [{ kind: 'selection', title: 'Selection', detail: '165 words', text: 'Similarly to other sequence transduction models…', status: 'ready', onRemove: () => {} }, 'Explain the embedding sharing', '', false],
      [{ kind: 'video', title: 'But what is a neural network? | Deep learning chapter 1', detail: '18:25' }, '', 'Ask about “But what is a neural network?…”…', true],
      [{ kind: 'pasted', title: 'Pasted text', detail: '2,310 words', text: 'x', status: 'ready', onRemove: () => {} }, '/', '', false],
      [{ kind: 'pdf', title: '1706.03762', detail: '15 pages' }, 'x'.repeat(1820), '', false],
    ] as [ComposerContext, string, string, boolean][]).map(([ctx, value, ph, busy], i) => (
      <Composer key={i} value={value} onChange={() => {}} onSubmit={() => {}} onStop={() => {}} busy={busy} disabled={false}
        placeholder={ph} context={ctx} inputRef={{ current: null }} />
    ))}
  </main></TooltipProvider>,
);
const assetsDir = '.output/chrome-mv3/assets';
const cssFile = readdirSync(assetsDir).find((f) => f.startsWith('sidepanel') && f.endsWith('.css'));
const css = readFileSync(`${assetsDir}/${cssFile}`, 'utf8');
const out = process.argv[2] ?? 'preview.html';
writeFileSync(out, `<!doctype html><html${dark ? ' class="dark"' : ''}><head><meta charset="utf-8"><style>${css}
body{width:400px;border-right:1px solid #ddd}</style></head><body>${backdropHtml}${onlyComposer ? composerHtml : html}</body></html>`);
console.log('wrote', out);
