// Presentational components for the side panel, built on shadcn/ui (Tailwind + Radix).
// State and data flow live in App.tsx.
import { AlertCircle, AlertTriangle, ArrowUp, Check, Shield, ShieldAlert, Trash2, ChevronDown, ChevronRight, Clock, Copy, ExternalLink, Globe, LocateFixed, Search, TextSelect, X, RotateCw, Sparkles, Square, SquarePen, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupTextarea } from '@/components/ui/input-group';
import { Message, MessageContent, MessageFooter } from '@/components/ui/message';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useMessageScroller } from '@/components/ui/message-scroller';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { Citation, DoneInfo, Estimate, ModelUsage, PageBody } from '@/lib/api';
import { hostOf as linkHost, isAllowedLink } from '@/lib/safe-links';
import { type PendingSelection, wordCount } from '@/lib/selection';
import { cn } from '@/lib/utils';

export const MODEL_NAMES: Record<string, string> = {
  'gemini-embedding-001': 'Gemini 001',
  'gemini-embedding-2': 'Gemini 2',
  'jina-embeddings-v5-text-nano': 'Jina',
};

export function fmtDuration(s: number): string {
  return s < 90 ? `${Math.max(1, Math.round(s))}s` : `${Math.round(s / 60)} min`;
}

// ---------------------------------------------------------------- header
export function Header(props: {
  backendOk: boolean | null;
  canReset: boolean;
  onNewChat: () => void;
  onForget?: () => void; // set when the open page (or selection) is stored on the server
}) {
  const { backendOk } = props;
  const label = backendOk ? 'Backend connected' : backendOk === false ? 'Backend offline' : 'Checking backend…';
  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b px-4">
      <div className="flex items-center gap-2">
        <span className="grid size-6 place-items-center rounded-md bg-foreground text-background">
          <Sparkles className="size-3.5" />
        </span>
        <span className="text-[15px] font-semibold tracking-tight">AskThePage</span>
      </div>
      <div className="flex items-center gap-1">
        <DataPopover onForget={props.onForget} />
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className={cn(
                'mr-1 size-2 rounded-full',
                backendOk ? 'bg-success' : backendOk === false ? 'bg-destructive' : 'bg-muted-foreground/40',
              )}
              aria-label={label}
            />
          </TooltipTrigger>
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm" disabled={!props.canReset} onClick={props.onNewChat} aria-label="New chat">
              <SquarePen />
            </Button>
          </TooltipTrigger>
          <TooltipContent>New chat on this page</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}

const DATA_FLOWS: [string, string][] = [
  ['Groq', 'Answers: up to ~3,000 tokens of excerpts, your question and recent chat.'],
  ['Google Gemini', 'Embeddings when you index with embeddings; backup answers when Groq is busy.'],
  ['Jina', 'Reranks excerpts of long pages against your question.'],
  ['Tavily', 'Only a web-search query you approved.'],
  ['Linked sites', 'Only links you approved; never private or local addresses.'],
  ['Langfuse', 'Quality traces. Emails, card and phone numbers and keys are masked first.'],
  ['Database (Neon)', 'Pages you indexed and conversation memory, until you forget them.'],
];

/** Where data goes, in plain words, plus a way to delete what's stored for the open page. */
function DataPopover(props: { onForget?: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <Popover onOpenChange={() => setConfirm(false)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Where your data goes">
              <Shield />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Where your data goes</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="border-b px-4 py-3">
          <div className="text-sm font-semibold">Where your data goes</div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Nothing is sent until you choose to use a page, a selection, a search or a link.
          </p>
        </div>
        <ul className="flex flex-col gap-2 px-4 py-3">
          {DATA_FLOWS.map(([who, what]) => (
            <li key={who} className="text-xs leading-snug">
              <span className="font-medium">{who}</span>
              <span className="text-muted-foreground"> · {what}</span>
            </li>
          ))}
        </ul>
        {props.onForget && (
          <div className="border-t px-4 py-3">
            {confirm ? (
              <div className="flex items-center gap-2">
                <span className="flex-1 text-xs">Delete this page and its conversation from the server?</span>
                <Button size="xs" variant="destructive" onClick={props.onForget}>
                  Delete
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setConfirm(false)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button size="sm" variant="outline" className="w-full" onClick={() => setConfirm(true)}>
                <Trash2 />
                Forget this page
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------- page context
export function PageChip(props: { title: string; favicon?: string; status: React.ReactNode; onRefresh?: () => void }) {
  return (
    <div className="mx-3 mt-3 flex items-center gap-3 rounded-lg border bg-card px-3 py-2.5 shadow-xs">
      {props.favicon ? (
        <img className="size-[18px] shrink-0 rounded-sm" src={props.favicon} alt="" />
      ) : (
        <span className="size-[18px] shrink-0 rounded-sm bg-muted" />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium" title={props.title}>
          {props.title || 'Untitled page'}
        </div>
        <div className="truncate text-xs text-muted-foreground">{props.status}</div>
      </div>
      {props.onRefresh && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm" onClick={props.onRefresh} aria-label="Re-read this page">
              <RotateCw />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Re-read this page</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

export function Elapsed(props: { label: string; startedAt?: number; estSeconds?: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const secs = props.startedAt ? Math.round((now - props.startedAt) / 1000) : null;
  return (
    <span className="shimmer">
      {props.label}
      {secs !== null ? ` ${secs}s` : ''}
      {props.estSeconds ? ` / ~${fmtDuration(props.estSeconds)}` : ''}
    </span>
  );
}

// ---------------------------------------------------------------- human-in-the-loop indexing card
export function IndexCard(props: {
  body: PageBody;
  estimate: Estimate;
  usage: ModelUsage[] | null;
  reindex?: boolean;
  onIndex: (embed: boolean) => void;
}) {
  const e = props.estimate;
  if (e.chunks_to_embed === 0) {
    return (
      <Card className="gap-4 py-5">
        <CardHeader className="px-5">
          <CardTitle className="text-[15px]">Use this page?</CardTitle>
          <CardDescription>Small page ({e.n_tokens.toLocaleString()} tokens). Nothing has been sent yet.</CardDescription>
        </CardHeader>
        <CardContent className="px-5">
          <Button className="w-full" onClick={() => props.onIndex(true)}>
            Use this page
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">Free: no embedding quota needed.</p>
        </CardContent>
      </Card>
    );
  }
  const model = e.planned_model;
  const u = props.usage?.find((x) => x.model === model);
  return (
    <Card className="gap-4 py-5">
      <CardHeader className="px-5">
        <CardTitle className="text-[15px]">{props.reindex ? 'Re-index this page?' : 'Index this page?'}</CardTitle>
        <CardDescription>
          Long page: {e.n_tokens.toLocaleString()} tokens → {e.n_chunks} chunks.{' '}
          {props.reindex ? 'The current version stays until you choose.' : 'Nothing has been sent yet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-5">
        <div>
          <Button className="w-full" disabled={!model} onClick={() => props.onIndex(true)}>
            Index with embeddings
          </Button>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {model
              ? `Best answers · ~${fmtDuration(e.est_seconds)} · ${e.chunks_to_embed} chunks on ${MODEL_NAMES[model] ?? model}` +
                (u?.remaining != null ? ` (${u.remaining.toLocaleString()} left today)` : ' (prepaid tokens)')
              : 'All free embedding quotas are used up today (reset: midnight Pacific ≈ 1:30 PM IST).'}
            {e.partial ? ` Only the first ${e.chunks_to_embed} chunks get embeddings.` : ''}
          </p>
        </div>
        <div>
          <Button variant="outline" className="w-full" onClick={() => props.onIndex(false)}>
            Keyword search only
          </Button>
          <p className="mt-1.5 text-xs text-muted-foreground">Free and instant · weaker when your words differ from the page's.</p>
        </div>
        {props.usage && (
          <div className="flex flex-wrap items-center gap-1.5 border-t pt-3">
            <span className="text-xs text-muted-foreground">Today</span>
            {props.usage.map((x) => {
              const n = MODEL_NAMES[x.model] ?? x.model;
              const text = x.exhausted ? `${n}: used up` : x.remaining != null ? `${n}: ${x.remaining.toLocaleString()} left` : `${n}: prepaid`;
              return (
                <Badge key={x.model} variant={x.exhausted ? 'outline' : 'secondary'} className={cn(x.exhausted && 'text-muted-foreground')}>
                  {text}
                </Badge>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------- messages
export interface Msg {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  status?: string;
  statusUntil?: number; // epoch ms: show a live countdown after the status (rate-limit waits)
  streaming?: boolean;
  done?: DoneInfo;
  error?: string;
  errorCode?: string; // e.g. 'rate_limited'
  retryAfterS?: number;
  retryAt?: number; // epoch ms
  citations?: Citation[];
  note?: string;
  warnings?: { type: string; message: string }[];
  feedback?: 0 | 1;
  /** The agent proposed a web search and is waiting (or was waiting) for the user's decision. */
  approval?: {
    kind: 'web_search' | 'fetch_link';
    query: string;
    url?: string;
    reason: 'asked' | 'page_doesnt_say';
    threadId: string;
    status: 'pending' | 'sending' | 'approved' | 'rejected' | 'expired';
    searchedFor?: string;
  };
  web?: boolean; // this answer comes from a web search
}

/** Normalize citation markers into links. Handles [c3], [c3, c5], 【c3】, 【c3†L1-L4】, ［c3］ and \[c3\],
 *  after removing invisible characters (the model really emitted "[\u200bc54]"). */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
const CITE = /\\?[[\u3010\uff3b]\s*([cw]\d+(?:\u2020[^\]\u3011\uff3d]*)?(?:\s*[,;]\s*[cw]\d+(?:\u2020[^\]\u3011\uff3d]*)?)*)\s*\\?[\]\u3011\uff3d]/gi; // models also write [C5]

export function linkCitations(text: string): string {
  return text
    .replace(INVISIBLE, '')
    .replace(CITE, (_m, inner: string) =>
      [...inner.matchAll(/([cw])(\d+)/gi)]
        .map((x) => (x[1]?.toLowerCase() === 'w' ? `[w${x[2]}](#web-${x[2]})` : `[c${x[2]}](#cite-${x[2]})`))
        .join(''),
    );
}

function plainAnswer(text: string): string {
  return text.replace(INVISIBLE, '').replace(CITE, '').replace(/[ \t]+\n/g, '\n').trim();
}

function strategyLabel(d: DoneInfo): string {
  const n = d.context.chunks.length;
  const kind: Record<string, string> = { rag: 'semantic search', hybrid: 'hybrid search', keyword: 'keyword search', summary: 'whole-page overview' };
  if (d.context.strategy === 'web') return d.route === 'link' ? 'linked page' : 'web search';
  if (d.context.strategy === 'stuff') return 'whole page';
  if (d.context.strategy === 'none') return 'no page lookup';
  const [base, reranked] = d.context.strategy.split('+');
  return `${n} excerpt${n === 1 ? '' : 's'} · ${kind[base ?? ''] ?? base}${reranked ? ' + rerank' : ''}`;
}

function verdictLabel(d: DoneInfo): string | null {
  if (d.verdict === 'supported') return d.attempts > 0 ? 'checked ✓ (after a wider search)' : 'checked ✓';
  return null;
}

const section = (c: Citation) => c.heading_path.split(' > ').slice(-1)[0] || 'Page';

/** Seconds left until `until` (epoch ms), re-rendering every second; null without a deadline. */
function useSecondsLeft(until?: number): number | null {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!until) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [until]);
  return until ? Math.max(0, Math.ceil((until - now) / 1000)) : null;
}

const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);

function StatusLine({ text, until }: { text: string; until?: number }) {
  const left = useSecondsLeft(until);
  return (
    <div className="shimmer text-sm">
      {text}
      {left !== null ? (left > 0 ? ` in ${clock(left)}…` : '…') : ''}
    </div>
  );
}

/** Errors as a shadcn Alert. Rate limits say what happened in plain words, count down, and offer a retry. */
function ErrorAlert({ msg, onRetry }: { msg: Msg; onRetry?: () => void }) {
  const left = useSecondsLeft(msg.retryAt);
  if (msg.errorCode === 'rate_limited') {
    const daily = (msg.retryAfterS ?? 0) > 120;
    return (
      <Alert className="mt-1">
        <Clock />
        <AlertTitle>{daily ? "Groq's free daily limit is used up for now" : "Groq's per-minute limit reached"}</AlertTitle>
        <AlertDescription>
          <p>
            {daily ? 'It refills gradually, a little every few minutes. ' : ''}
            {left ? (
              <>
                You can try again in <span className="font-medium text-foreground tabular-nums">{clock(left)}</span>.
              </>
            ) : (
              'You can try again now.'
            )}
          </p>
          {onRetry && (
            <Button variant="outline" size="sm" className="mt-2" disabled={!!left} onClick={onRetry}>
              <RotateCw />
              Try again
            </Button>
          )}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="destructive" className="mt-1">
      <AlertCircle />
      <AlertTitle>Couldn't answer</AlertTitle>
      <AlertDescription>
        <p>{msg.error}</p>
        {onRetry && (
          <Button variant="outline" size="sm" className="mt-2 text-foreground" onClick={onRetry}>
            <RotateCw />
            Try again
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

// Chat parts follow shadcn AI Elements (Message, Bubble, Inline Citation, Sources, Prompt Input), Radix variant.
/** Warnings shown under an answer (others, like invalid_citations, are for logs only). */
const WARNING_STYLE: Record<string, { icon: typeof AlertTriangle; className: string }> = {
  low_confidence: { icon: AlertTriangle, className: 'border-amber-200 bg-amber-50 text-amber-900' },
  injection_removed: { icon: ShieldAlert, className: 'border-sky-200 bg-sky-50 text-sky-900' },
  output_guard: { icon: ShieldAlert, className: 'border-sky-200 bg-sky-50 text-sky-900' },
  suspicious_request: { icon: ShieldAlert, className: 'border-red-200 bg-red-50 text-red-900' },
  web_unavailable: { icon: AlertTriangle, className: 'border-amber-200 bg-amber-50 text-amber-900' },
};

const hostOf = (url?: string) => {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
};

/** Human in the loop: the agent proposes a web search; nothing is sent until the user clicks Search. */
function ApprovalCard(props: {
  approval: NonNullable<Msg['approval']>;
  onDecide?: (action: 'approve' | 'reject', query: string) => void;
}) {
  const a = props.approval;
  const [query, setQuery] = useState(a.query);
  const q = query.trim();
  const isLink = a.kind === 'fetch_link';
  if (a.status !== 'pending' && a.status !== 'sending') {
    const text =
      a.status === 'approved'
        ? isLink
          ? `Read ${hostOf(a.url)}.`
          : `Searched the web for “${a.searchedFor ?? a.query}”.`
        : a.status === 'rejected'
          ? isLink
            ? 'Link not read.'
            : 'Web search skipped.'
          : 'This offer expired (a newer question was asked).';
    return (
      <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Globe className="size-3.5" />
        {text}
      </div>
    );
  }
  const busy = a.status === 'sending' || !props.onDecide;
  if (isLink) {
    return (
      <div className="mt-3 rounded-lg border bg-card p-3 shadow-xs">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Globe className="size-4 text-brand" />
          Read this link?
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          The page is downloaded by your local backend and answered from. Links to private or local addresses are never read.
        </p>
        <div className="mt-2 rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs break-all">{a.url}</div>
        <div className="mt-2.5 flex gap-2">
          <Button size="sm" disabled={busy} className="flex-1" onClick={() => props.onDecide?.('approve', '')}>
            <ExternalLink />
            {a.status === 'sending' ? 'Reading…' : 'Read link'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => props.onDecide?.('reject', '')}>
            Not now
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-3 rounded-lg border bg-card p-3 shadow-xs">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Globe className="size-4 text-brand" />
        {a.reason === 'asked' ? 'Search the web?' : 'Search the web instead?'}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Only this query is sent to the web search service. Results come from third-party sites.
      </p>
      <form
        className="mt-2.5 flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (q && !busy) props.onDecide?.('approve', q);
        }}
      >
        <Input
          value={query}
          maxLength={300}
          disabled={busy}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search query"
          className="h-8 text-sm"
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={busy || !q} className="flex-1">
            <Search />
            {a.status === 'sending' ? 'Searching…' : 'Search'}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => props.onDecide?.('reject', q)}>
            Not now
          </Button>
        </div>
      </form>
    </div>
  );
}

export function UserMessage({ text }: { text: string }) {
  return (
    <Message align="end">
      <MessageContent>
        <Bubble variant="muted" align="end" className="max-w-[85%]">
          <BubbleContent className="rounded-2xl rounded-br-md px-3.5 text-[15px] whitespace-pre-wrap">{text}</BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}

/** Inline Citation pattern: a numbered chip that opens a hover card with the quoted passage.
 *  Unlike the web-link version, our sources are passages of the current page: clicking highlights it there. */
function CiteChip(props: { num: number; cite?: Citation; onClick: () => void }) {
  // shadcn Inline Citation: the trigger is a small secondary Button, tinted with our brand colour.
  const chip = (
    <Button
      variant="secondary"
      size="xs"
      onClick={props.onClick}
      className="mx-0.5 h-[18px] min-w-[18px] translate-y-[-1px] rounded-full bg-brand-soft px-1.5 align-middle text-[10.5px] font-semibold text-brand no-underline shadow-none hover:bg-brand hover:text-white data-[state=open]:bg-brand data-[state=open]:text-white"
      aria-label={`Source ${props.num || ''}: show on page`}
    >
      {props.num || '·'}
    </Button>
  );
  if (!props.cite) return chip;
  if (props.cite.kind === 'web') {
    return (
      <HoverCard openDelay={150} closeDelay={100}>
        <HoverCardTrigger asChild>{chip}</HoverCardTrigger>
        <HoverCardContent side="top" className="w-72 p-3">
          <div className="flex items-center gap-2">
            <Globe className="size-3.5 shrink-0 text-brand" />
            <span className="truncate text-xs font-semibold">{props.cite.title}</span>
          </div>
          <div className="mt-0.5 truncate pl-5.5 text-[11px] text-muted-foreground">{hostOf(props.cite.url)}</div>
          <blockquote className="mt-2 border-l-2 border-brand/40 pl-2.5 text-xs leading-relaxed text-muted-foreground">
            {props.cite.quote}
          </blockquote>
          <Button variant="secondary" size="xs" className="mt-2.5" onClick={props.onClick}>
            <ExternalLink />
            Open source
          </Button>
        </HoverCardContent>
      </HoverCard>
    );
  }
  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>{chip}</HoverCardTrigger>
      <HoverCardContent side="top" className="w-72 p-3">
        <div className="flex items-center gap-2">
          <span className="grid size-[18px] shrink-0 place-items-center rounded-full bg-brand-soft text-[10.5px] font-semibold text-brand">
            {props.num}
          </span>
          <span className="truncate text-xs font-semibold">{section(props.cite)}</span>
        </div>
        <blockquote className="mt-2 border-l-2 border-brand/40 pl-2.5 text-xs leading-relaxed text-muted-foreground">
          {props.cite.quote}
        </blockquote>
        <Button variant="secondary" size="xs" className="mt-2.5" onClick={props.onClick}>
          <LocateFixed />
          Show on page
        </Button>
      </HoverCardContent>
    </HoverCard>
  );
}

export function AssistantMessage(props: {
  msg: Msg;
  onCite: (chunkNo: number) => void;
  onFeedback: (value: 0 | 1) => void;
  onRetry?: () => void;
  onFresh?: () => void; // ask again without the answer cache
  onDecide?: (action: 'approve' | 'reject', query: string) => void;
  pageUrl?: string; // links to this site (and to cited sources) stay clickable
}) {
  const { msg } = props;
  const allowedHosts = [linkHost(props.pageUrl), ...(msg.citations ?? []).map((c) => linkHost(c.url))];
  const [copied, setCopied] = useState(false);
  const cites = msg.citations ?? [];
  const numberOf = (chunkNo: number) => cites.findIndex((c) => c.chunk_no === chunkNo) + 1;

  return (
    <Message align="start">
      <MessageContent className="gap-0">
      {msg.web && (
        <Badge variant="secondary" className="mb-2 gap-1 font-normal text-muted-foreground">
          <Globe className="size-3" />
          From the web
        </Badge>
      )}
      {msg.text && (
        <div
          className={cn(
            'prose prose-neutral max-w-none text-[15px] leading-relaxed text-foreground',
            'prose-p:my-2 prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-headings:mt-4 prose-headings:mb-2 prose-headings:text-[15.5px] prose-headings:font-semibold',
            'prose-strong:font-semibold prose-a:text-brand prose-a:no-underline hover:prose-a:underline',
            'prose-code:rounded prose-code:bg-muted prose-code:px-1 prose-code:py-0.5 prose-code:text-[0.85em] prose-code:font-normal prose-code:before:content-none prose-code:after:content-none',
            'prose-pre:bg-muted prose-pre:text-foreground prose-pre:text-[13px]',
            'prose-table:my-0 prose-table:text-[13.5px] prose-th:bg-muted/60 prose-th:px-3 prose-th:py-2 prose-td:px-3 prose-td:py-2',
            '[&>:first-child]:mt-0 [&>:last-child]:mb-0',
          )}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeSanitize]}
            components={{
              a: ({ href, children }) => {
                const m = href?.match(/^#(cite|web)-(\d+)$/);
                if (m) {
                  const chunkNo = Number(m[2]);
                  const web = m[1] === 'web';
                  const cite = cites.find((c) => c.chunk_no === chunkNo && (c.kind === 'web') === web);
                  return <CiteChip num={cite ? cites.indexOf(cite) + 1 : 0} cite={cite} onClick={() => props.onCite(chunkNo)} />;
                }
                if (!isAllowedLink(href, allowedHosts)) {
                  // not this site or a cited source: show the text, never a clickable destination
                  return (
                    <span className="underline decoration-dotted decoration-muted-foreground/60" title={`Link not opened: ${href ?? ''}`}>
                      {children}
                    </span>
                  );
                }
                return (
                  <a href={href} target="_blank" rel="noreferrer noopener">
                    {children}
                  </a>
                );
              },
              img: () => null, // answers never show images (an image URL can leak data when it loads)
              table: ({ children }) => (
                <div className="not-prose my-3 overflow-x-auto rounded-lg border">
                  <table className="w-full border-collapse text-[13.5px] [&_td]:border-t [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_th]:bg-muted/60 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-semibold">
                    {children}
                  </table>
                </div>
              ),
            }}
          >
            {linkCitations(msg.text)}
          </ReactMarkdown>
        </div>
      )}
      {msg.status && <StatusLine text={msg.status} until={msg.statusUntil} />}
      {msg.warnings
        ?.filter((w) => w.type in WARNING_STYLE)
        .map((w) => {
          const style = WARNING_STYLE[w.type]!;
          const Icon = style.icon;
          return (
            <div key={w.type + w.message} className={cn('mt-2 flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs', style.className)}>
              <Icon className="mt-px size-3.5 shrink-0" />
              {w.message}
            </div>
          );
        })}
      {msg.approval && <ApprovalCard approval={msg.approval} onDecide={props.onDecide} />}
      {msg.error && <ErrorAlert msg={msg} onRetry={props.onRetry} />}
      {msg.note && <div className="mt-1 text-xs text-muted-foreground">{msg.note}</div>}

      {!msg.streaming && msg.text && (
        <Collapsible>
          <MessageFooter className="mt-2 gap-1 px-0 font-normal">
            {cites.length > 0 && (
              <CollapsibleTrigger asChild>
                <Button variant="ghost" size="xs" className="group -ml-2 text-muted-foreground">
                  Used {cites.length} source{cites.length === 1 ? '' : 's'}
                  <ChevronRight className="transition-transform group-data-[state=open]:rotate-90" />
                </Button>
              </CollapsibleTrigger>
            )}
            <span className="flex-1" />
            {msg.done?.cached && props.onFresh && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Fresh answer" onClick={props.onFresh}>
                    <RotateCw />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Answered from cache · get a fresh answer</TooltipContent>
              </Tooltip>
            )}
            {msg.done?.trace_id && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className={cn('text-muted-foreground', msg.feedback === 1 && 'text-foreground')}
                      aria-label="Good answer"
                      disabled={msg.feedback !== undefined}
                      onClick={() => props.onFeedback(1)}
                    >
                      <ThumbsUp className={cn(msg.feedback === 1 && 'fill-current')} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Good answer</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className={cn('text-muted-foreground', msg.feedback === 0 && 'text-foreground')}
                      aria-label="Bad answer"
                      disabled={msg.feedback !== undefined}
                      onClick={() => props.onFeedback(0)}
                    >
                      <ThumbsDown className={cn(msg.feedback === 0 && 'fill-current')} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Bad answer</TooltipContent>
                </Tooltip>
              </>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label="Copy answer"
                  onClick={() =>
                    void navigator.clipboard.writeText(plainAnswer(msg.text)).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    })
                  }
                >
                  {copied ? <Check /> : <Copy />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{copied ? 'Copied' : 'Copy answer'}</TooltipContent>
            </Tooltip>
          </MessageFooter>
          <CollapsibleContent>
            <ol className="mt-1 ml-1 flex flex-col gap-1 border-l pl-3">
              {cites.map((c, i) => (
                <li key={c.id}>
                  <button
                    onClick={() => props.onCite(c.chunk_no)}
                    className="flex w-full gap-2.5 rounded-md p-2 text-left transition-colors hover:bg-accent"
                  >
                    <span className="mt-px grid size-[18px] shrink-0 place-items-center rounded-full bg-brand-soft text-[10.5px] font-semibold text-brand">
                      {i + 1}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-medium">
                        {c.kind === 'web' ? `${c.title} · ${hostOf(c.url)}` : section(c)}
                      </span>
                      <span className="line-clamp-3 text-xs text-muted-foreground">“{c.quote}”</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </CollapsibleContent>
        </Collapsible>
      )}
      {msg.done && msg.text && (
        <div className="mt-1.5 text-[11.5px] text-muted-foreground/80">
          {msg.done.cached
            ? `from cache · ${(msg.done.latency_ms / 1000).toFixed(1)}s · ${strategyLabel(msg.done)} · no model call`
            : msg.done.tokens.in == null
            ? `${(msg.done.latency_ms / 1000).toFixed(1)}s` // no model ran (e.g. a refused link)
            : `${((msg.done.ttft_ms ?? 0) / 1000).toFixed(1)}s to first word · ${(msg.done.latency_ms / 1000).toFixed(1)}s total · ${strategyLabel(msg.done)} · ${msg.done.tokens.in.toLocaleString()}→${msg.done.tokens.out ?? '?'} tokens`}
          {verdictLabel(msg.done) ? ` · ${verdictLabel(msg.done)}` : ''}
          {msg.done.model?.startsWith('gemini') ? ' · answered by Gemini (Groq limit reached)' : ''}
        </div>
      )}
      </MessageContent>
    </Message>
  );
}

// ---------------------------------------------------------------- composer
export function Composer(props: {
  value: string;
  disabled: boolean;
  busy: boolean;
  placeholder: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onStop: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [props.value]);
  const canSend = !props.disabled && !!props.value.trim();
  return (
    <form
      className="m-3 shrink-0"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSend && !props.busy) props.onSend();
      }}
    >
      <InputGroup className={cn('rounded-xl bg-background shadow-xs', props.disabled && 'opacity-60')}>
        <InputGroupTextarea
          ref={ref}
          rows={1}
          value={props.value}
          placeholder={props.placeholder}
          disabled={props.disabled}
          onChange={(e) => props.onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (canSend && !props.busy) props.onSend();
            }
          }}
          className="max-h-[168px] min-h-0 px-3 pt-3 pb-1 text-[15px]"
        />
        <InputGroupAddon align="block-end" className="gap-1 px-2 pb-2">
          <InputGroupText className="pl-1 text-[11.5px] font-normal text-muted-foreground/80">
            {props.busy ? 'Answering…' : 'Enter to send · Shift+Enter for a new line'}
          </InputGroupText>
          {props.busy ? (
            <InputGroupButton type="button" variant="default" size="icon-sm" className="ml-auto rounded-full" onClick={props.onStop} aria-label="Stop">
              <Square className="fill-current" />
            </InputGroupButton>
          ) : (
            <InputGroupButton type="submit" variant="default" size="icon-sm" className="ml-auto rounded-full" disabled={!canSend} aria-label="Send">
              <ArrowUp />
            </InputGroupButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}

// ---------------------------------------------------------------- ask about selection
export type SelectionView = PendingSelection & { status: 'loading' | 'ready' | 'error'; pageId?: string; error?: string };

/** Collapsible (shadcn): a 2-line preview of the selection; expand to read all of it. */
export function SelectionChip(props: { selection: SelectionView; onClear: () => void; onRetry: () => void; defaultOpen?: boolean }) {
  const s = props.selection;
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const words = wordCount(s.text);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mx-3 mt-2 rounded-lg border border-brand/25 bg-brand-soft/50">
      <div className="flex items-center gap-1 py-1 pr-1 pl-3">
        <TextSelect className="size-3.5 shrink-0 text-brand" />
        <CollapsibleTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            className="group min-w-0 flex-1 justify-start gap-1.5 px-1.5 font-normal hover:bg-brand-soft"
            aria-label={open ? 'Hide the selected text' : 'Show the selected text'}
          >
            <span className={cn('font-medium text-brand', s.status === 'loading' && 'shimmer')}>
              {s.status === 'loading' ? 'Preparing your selection…' : s.status === 'error' ? "Couldn't use the selection" : 'Asking about your selection'}
            </span>
            <span className="truncate text-muted-foreground">
              · {words.toLocaleString()} word{words === 1 ? '' : 's'}
              {s.truncated ? ' (trimmed)' : ''}
            </span>
            <ChevronDown className="ml-auto text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          </Button>
        </CollapsibleTrigger>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm" className="size-6 shrink-0 text-muted-foreground" onClick={props.onClear} aria-label="Back to the whole page">
              <X />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Back to the whole page</TooltipContent>
        </Tooltip>
      </div>
      {!open && (
        <p className="mx-3 mb-2 line-clamp-2 border-l-2 border-brand/40 pl-2 text-xs leading-relaxed text-muted-foreground">{s.text}</p>
      )}
      <CollapsibleContent>
        <ScrollArea className="mx-3 mb-2 border-l-2 border-brand/40 [&_[data-slot=scroll-area-viewport]]:max-h-60">
          <p className="pr-3 pl-2 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">{s.text}</p>
          {s.truncated && (
            <p className="mt-1.5 pl-2 text-[11px] text-muted-foreground/80">Trimmed to the first 100,000 characters.</p>
          )}
        </ScrollArea>
      </CollapsibleContent>
      {s.status === 'error' && (
        <div className="mx-3 mb-2 flex items-center gap-2 text-xs text-destructive">
          <span className="min-w-0 flex-1 truncate" title={s.error}>
            {s.error}
          </span>
          <Button variant="outline" size="xs" className="text-foreground" onClick={props.onRetry}>
            Try again
          </Button>
        </div>
      )}
    </Collapsible>
  );
}

// ---------------------------------------------------------------- small pieces used by App
export function Banner({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-3 mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      {children}
    </div>
  );
}

export function Notice(props: { title: string; description?: string; action?: React.ReactNode; destructive?: boolean }) {
  return (
    <Card className="gap-3 py-5">
      <CardHeader className="px-5">
        <CardTitle className={cn('text-[15px]', props.destructive && 'text-destructive')}>{props.title}</CardTitle>
        {props.description && <CardDescription>{props.description}</CardDescription>}
      </CardHeader>
      {props.action && <CardContent className="px-5">{props.action}</CardContent>}
    </Card>
  );
}

export function EmptyState(props: { suggestions: string[]; title?: string; disabled: boolean; onPick: (s: string) => void }) {
  return (
    <div className="mt-8 flex flex-col items-center gap-3 text-center">
      <div className="grid size-10 place-items-center rounded-xl border bg-card shadow-xs">
        <Sparkles className="size-5 text-brand" />
      </div>
      <div>
        <div className="text-[15px] font-semibold">{props.title ?? 'Ask anything about this page'}</div>
        <div className="text-sm text-muted-foreground">Answers cite the page, and you can click a citation to see it.</div>
      </div>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        {props.suggestions.map((s) => (
          <Button key={s} variant="outline" size="sm" className="rounded-full font-normal" disabled={props.disabled} onClick={() => props.onPick(s)}>
            {s}
          </Button>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- token setup
export function TokenSetup({ onSave }: { onSave: (token: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <main className="flex h-screen flex-col justify-center p-5">
      <Card className="gap-4 py-6">
        <CardHeader className="px-6">
          <CardTitle>Connect AskThePage</CardTitle>
          <CardDescription>
            Paste the <code className="rounded bg-muted px-1 py-0.5 text-[0.85em]">API_TOKEN</code> value from{' '}
            <code className="rounded bg-muted px-1 py-0.5 text-[0.85em]">backend\.env</code>. It lets this extension, and
            only this extension, use your local backend.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 px-6">
          <input
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="API_TOKEN"
            className="h-9 w-full rounded-md border bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
          <Button disabled={value.trim().length < 16} onClick={() => onSave(value)}>
            Save
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}

/** Sending a question jumps to it wherever you were scrolled; after that the scroller follows the answer
 *  until you scroll up. Must render inside MessageScrollerProvider. */
export function JumpToNewQuestion({ id }: { id?: number }) {
  const { scrollToEnd } = useMessageScroller();
  const scrollRef = useRef(scrollToEnd);
  scrollRef.current = scrollToEnd;
  useEffect(() => {
    if (id !== undefined) scrollRef.current({ behavior: 'instant' });
  }, [id]);
  return null;
}
