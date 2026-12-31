// The small print under an answer, in plain words: how the page was searched, which model wrote it, where it came from.
import type { DoneInfo } from './api';
import type { Msg } from './message';

export const MODEL_NAMES: Record<string, string> = {
  'gemini-embedding-001': 'Gemini 001',
  'gemini-embedding-2': 'Gemini 2',
  'jina-embeddings-v5-text-nano': 'Jina',
  'text-embedding-3-small': 'OpenAI',
};

export const PROVIDER_NAMES: Record<string, string> = {
  groq: 'Groq',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  jina: 'Jina',
  tavily: 'Tavily',
};

export function strategyLabel(d: DoneInfo): string {
  const n = d.context.chunks.length;
  const kind: Record<string, string> = {
    rag: 'semantic search',
    hybrid: 'hybrid search',
    keyword: 'keyword search',
    summary: 'whole-page overview',
  };
  if (d.context.strategy === 'web') return d.route === 'link' ? 'linked page' : 'web search';
  if (d.context.strategy === 'stuff') return 'whole page';
  if (d.context.strategy === 'none') return 'no page lookup';
  // e.g. "hybrid+symbols+rerank+explore": the search, then what was added to it, in order
  const [base, ...extras] = d.context.strategy.split('+');
  const extraLabel: Record<string, string> = {
    symbols: 'symbol match',
    rerank: 'rerank',
    explore: 'looked up code',
    records: 'conversation records',
  };
  const added = extras
    .map((x) => extraLabel[x] ?? x)
    .map((x) => ` + ${x}`)
    .join('');
  return `${n} excerpt${n === 1 ? '' : 's'} · ${kind[base ?? ''] ?? base}${added}`;
}

/** The excerpts were found by searching the page (where a reranker would have helped), not the whole page or the web. */
export function searched(strategy?: string): boolean {
  return ['rag', 'hybrid', 'keyword'].includes((strategy ?? '').split('+')[0] ?? '');
}

/** " · gpt-oss-20b (Auto: a simple lookup)", " · gemini-3.5-flash-lite (backup: …)": which model wrote it. */
export function modelLabel(d: DoneInfo): string {
  if (!d.model) return '';
  const name = d.model.split('/').pop() ?? d.model;
  if (d.backup) return ` · ${name} (backup: your model hit its limit or was down)`;
  if (d.auto) return ` · ${name} (Auto: ${d.auto.reason})`;
  return ` · ${name}`;
}

export function verdictLabel(d: DoneInfo): string | null {
  if (d.verdict === 'supported') return d.attempts > 0 ? 'checked ✓ (after a wider search)' : 'checked ✓';
  return null;
}

/** Where an answer that isn't from the page comes from, said above it (null: from the page). Read from its sources, so
 *  it's there however the search came about. */
export function webLabel(msg: Pick<Msg, 'web' | 'citations' | 'done'>): string | null {
  const kinds = (msg.citations ?? []).map((c) => c.kind === 'web');
  if (!msg.web && !kinds.includes(true)) return null;
  if (msg.done?.route === 'link') return 'From the page you linked';
  if (kinds.includes(false)) return 'From the web and this page';
  // the question was about the page, which didn't answer it
  return msg.done && msg.done.route !== 'web' ? 'Not on this page: from the web' : 'From the web';
}
