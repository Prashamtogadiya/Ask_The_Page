// Presentational components for the side panel, built on shadcn/ui (Tailwind + Radix).
// State and data flow live in App.tsx.
import { AlertCircle, AlertTriangle, ArrowUp, Check, Code2, ImageIcon, KeyRound, Palette, Shield, ShieldAlert, Trash2, ChevronDown, ChevronRight, Clock, Copy, ExternalLink, Globe, LocateFixed, Search, Shuffle, TextSelect, X, RotateCw, Sparkles, Square, SquarePen, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { Logo } from '@/components/logo';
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
import { LITTLE_TEXT, type LittleText } from '@/lib/little-text';
import type { ProviderId } from '@/lib/providers';
import { faviconUrl, hostOf as linkHost, isAllowedLink } from '@/lib/safe-links';
import { type PendingSelection, wordCount } from '@/lib/selection';
import { THEMES, type ThemeId, themeMeta, useBackgroundMotion, useReadingLevel } from '@/lib/theme';
import type { ReadingLevel } from '@/lib/scenes/engine';
import { cn, glass } from '@/lib/utils';

export const MODEL_NAMES: Record<string, string> = {
  'gemini-embedding-001': 'Gemini 001',
  'gemini-embedding-2': 'Gemini 2',
  'jina-embeddings-v5-text-nano': 'Jina',
  'text-embedding-3-small': 'OpenAI',
};

const PROVIDER_NAMES: Record<string, string> = {
  groq: 'Groq',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  jina: 'Jina',
  tavily: 'Tavily',
};

export function fmtDuration(s: number): string {
  return s < 90 ? `${Math.max(1, Math.round(s))}s` : `${Math.round(s / 60)} min`;
}

// ---------------------------------------------------------------- header
/** The top bar: the app's mark, what you're asking about (the page button: a second row of the panel no longer),
 *  and the panel's few tools. One compact bar, as chat apps do: the context in the bar, details in its popover. */
export function Header(props: {
  backendOk: boolean | null;
  canReset: boolean;
  onNewChat: () => void;
  onForget?: () => void; // set when the open page (or selection) is stored on the server
  theme: ThemeId;
  onTheme: (id: ThemeId, from?: { x: number; y: number }) => void;
  /** the page button (PageButton); without it, the app's name */
  page?: React.ReactNode;
  onSettings?: () => void;
  /** where data goes, by provider: built from the user's providers (DataPopover) */
  flows?: [string, string][];
}) {
  const { backendOk } = props;
  const label = backendOk ? 'Backend connected' : backendOk === false ? 'Backend offline' : 'Checking backend…';
  return (
    <header className="glass-bar flex h-12 shrink-0 items-center gap-2 pr-3 pl-3">
      <span className="-ml-0.5 shrink-0" title="AskThePage">
        <Logo className="size-[27px]" />
      </span>
      {props.page ?? <span className="flex-1 text-[15px] font-semibold tracking-tight">AskThePage</span>}
      <div className="flex shrink-0 items-center gap-1">
        <ThemePicker theme={props.theme} onTheme={props.onTheme} />
        {props.onSettings && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" onClick={props.onSettings} aria-label="AI providers and keys">
                <KeyRound />
              </Button>
            </TooltipTrigger>
            <TooltipContent>AI providers and keys</TooltipContent>
          </Tooltip>
        )}
        <DataPopover onForget={props.onForget} flows={props.flows} />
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

/** What each job sends to its provider, in plain words. */
const JOB_FLOWS: Record<string, string> = {
  answer: 'Answers: up to ~3,000 tokens of excerpts, your question and recent chat.',
  helper: 'Short jobs: follow-up rewording, answer checks, scanning pages for hidden instructions.',
  vision: 'Images you attach, with a few excerpts.',
  fallback: 'Backup answers when your answer model is at its limit.',
  embed: 'Page chunks when you index with embeddings, and your questions about them.',
  rerank: 'Excerpts of long pages, with your question, to put the best first.',
  web: 'Web-search queries (written from your question), when you ask or the page has no answer.',
};

/** "Where your data goes", from the model each job uses ("groq:openai/gpt-oss-120b"); jobs whose provider is
 *  unknown (the backend's own defaults) are listed as such. */
export function dataFlows(models: Record<string, string | undefined>, mode: 'self' | 'cloud' = 'self'): [string, string][] {
  const byProvider = new Map<string, string[]>();
  for (const [job, text] of Object.entries(JOB_FLOWS)) {
    const value = models[job];
    if (value === 'off') continue;
    const who = value
      ? (PROVIDER_NAMES[value.split(':')[0] ?? ''] ?? value.split(':')[0]!)
      : mode === 'cloud'
        ? "AskThePage Cloud's providers (free questions)"
        : 'Your backend’s own keys';
    byProvider.set(who, [...(byProvider.get(who) ?? []), text]);
  }
  return [
    ...[...byProvider.entries()].map(([who, texts]) => [who, texts.join(' ')] as [string, string]),
    ['Linked sites', 'Links you ask about; never private or local addresses.'],
    ['Langfuse', 'Quality traces, if your backend has Langfuse keys. Emails, card and phone numbers and keys are masked first.'],
    mode === 'cloud'
      ? [
          'AskThePage Cloud',
          'Pages you used and conversation memory, until you forget them or delete your data. Your own keys pass through for each request and are never stored.',
        ]
      : ['Your database', 'Pages you indexed and conversation memory, until you forget them.'],
    ['This browser', 'Your last 50 conversations (without attached images), so they are here when you open the panel again.'],
  ];
}

const DATA_FLOWS = dataFlows({});

/** Turn the background's animation off and on (a still frame stays). Under the system's "reduce motion" it's
 *  always still, and the switch says so. */
function MotionSwitch() {
  const { enabled, reduced, setEnabled } = useBackgroundMotion();
  const on = enabled && !reduced;
  return (
    <div className="mt-1 border-t px-2 pt-2 pb-1">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        disabled={reduced}
        onClick={() => setEnabled(!enabled)}
        className="flex w-full items-center justify-between gap-3 rounded-md text-left text-sm font-medium disabled:opacity-60"
      >
        Animate background
        <span
          aria-hidden
          className={cn(
            'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors',
            on ? 'border-transparent bg-brand' : 'bg-muted',
          )}
        >
          <span
            className={cn(
              'absolute size-4 rounded-full bg-background shadow-sm transition-transform motion-reduce:transition-none',
              on ? 'translate-x-4' : 'translate-x-0.5',
            )}
          />
        </span>
      </button>
      <p className="pt-1 text-[11px] text-muted-foreground">
        {reduced
          ? 'Your system asks for reduced motion, so the background stays still.'
          : 'Pauses when the panel is hidden, and slows down while you read.'}
      </p>
    </div>
  );
}

const READING_CHOICES: { id: ReadingLevel; label: string; hint: string }[] = [
  { id: 'subtle', label: 'Subtle', hint: 'Just a hint of the scene while you read.' },
  { id: 'balanced', label: 'Balanced', hint: 'The scene around the text, faint behind it. All text stays easy to read.' },
  { id: 'vivid', label: 'Vivid', hint: 'More of the scene, also behind the text. Grey text can be harder to read.' },
];

/** How much of the scene shows while a conversation is open. */
function ReadingChoice() {
  const [level, setLevel] = useReadingLevel();
  const choose = (id: ReadingLevel) => setLevel(id);
  const index = READING_CHOICES.findIndex((c) => c.id === level);
  return (
    <div className="px-2 pt-2 pb-1">
      <div id="reading-label" className="pb-1.5 text-sm font-medium">
        While reading
      </div>
      <div
        role="radiogroup"
        aria-labelledby="reading-label"
        className="grid grid-cols-3 gap-0.5 rounded-lg bg-muted p-0.5"
        onKeyDown={(e) => {
          // arrow keys move the choice, as in any radio group
          const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          const next = READING_CHOICES[(index + step + READING_CHOICES.length) % READING_CHOICES.length]!;
          choose(next.id);
          (e.currentTarget.querySelector(`[data-level=${next.id}]`) as HTMLElement | null)?.focus();
        }}
      >
        {READING_CHOICES.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            data-level={c.id}
            aria-checked={level === c.id}
            tabIndex={level === c.id ? 0 : -1}
            onClick={() => choose(c.id)}
            className={cn(
              'rounded-md px-2 py-1 text-xs font-medium transition-colors',
              level === c.id ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {c.label}
          </button>
        ))}
      </div>
      <p className="pt-1 text-[11px] text-muted-foreground">{READING_CHOICES[index]?.hint}</p>
    </div>
  );
}

/** Theme picker: palette swatches with a one-line description of each animated scene. */
function ThemePicker(props: { theme: ThemeId; onTheme: (id: ThemeId, from?: { x: number; y: number }) => void }) {
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Theme">
              <Palette />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Theme</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-72 p-1.5">
        <div className="px-2 pt-1 pb-1.5 text-xs font-semibold text-muted-foreground">Theme</div>
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={(e) => {
              // the new theme opens from the swatch you picked (keyboard: its centre too)
              const r = e.currentTarget.querySelector('span')!.getBoundingClientRect();
              props.onTheme(t.id, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
            }}
            className={cn(
              'flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent',
              props.theme === t.id && 'bg-accent',
            )}
          >
            <span className="relative grid size-8 shrink-0 place-items-center overflow-hidden rounded-md border" style={{ background: t.swatch[0] }}>
              <span className="absolute bottom-1 left-1 size-2 rounded-[2px]" style={{ background: t.swatch[1] }} />
              <span className="absolute top-1 right-1 size-1.5 rounded-[2px]" style={{ background: t.swatch[2] }} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{t.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{t.description}</span>
            </span>
            {props.theme === t.id && <Check className="size-4 shrink-0 text-brand" />}
          </button>
        ))}
        {themeMeta(props.theme).scene && (
          <>
            <MotionSwitch />
            <ReadingChoice />
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Where data goes, in plain words, plus a way to delete what's stored for the open page. */
function DataPopover(props: { onForget?: () => void; flows?: [string, string][] }) {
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
            Nothing is sent until you choose to use a page, a selection, a search or a link. Your keys go only to your own
            backend, which passes each to its provider.
          </p>
        </div>
        <ul className="flex flex-col gap-2 px-4 py-3">
          {(props.flows ?? DATA_FLOWS).map(([who, what]) => (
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
              <Button size="sm" variant="outline" onClick={() => setConfirm(true)}>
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
export type PageTone = 'ready' | 'busy' | 'attention' | 'error' | 'none';

const TONE_DOT: Record<PageTone, string> = {
  ready: 'bg-success',
  busy: 'bg-brand motion-safe:animate-pulse',
  attention: 'bg-[oklch(0.78_0.15_75)]',
  error: 'bg-destructive',
  none: 'bg-muted-foreground/40',
};

/** The page you're asking about, in the top bar: its icon (with a status dot), its title, and its status in small
 *  type below. It opens to the full title, the address, the status and Re-read. */
export function PageButton(props: {
  title: string;
  favicon?: string;
  url?: string;
  status: React.ReactNode;
  statusText: string; // the status in words, for screen readers
  tone: PageTone;
  onRefresh?: () => void;
}) {
  const title = props.title || 'Untitled page';
  let host = '';
  try {
    host = props.url ? new URL(props.url).host || props.url : '';
  } catch {
    host = props.url ?? '';
  }
  const icon = (size: string) =>
    props.favicon ? (
      <img className={cn(size, 'shrink-0 rounded-sm')} src={props.favicon} alt="" />
    ) : (
      <span className={cn(size, 'shrink-0 rounded-sm bg-muted')} />
    );
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Page: ${title}. ${props.statusText}`}
          className="group flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent"
        >
          <span className="relative shrink-0">
            {icon('size-4')}
            <span className={cn('absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-background', TONE_DOT[props.tone])} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] leading-4 font-medium">{title}</span>
            <span className="block truncate text-[11px] leading-4 text-muted-foreground">{props.status}</span>
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <div className="flex gap-3 p-3">
          {icon('mt-0.5 size-5')}
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-sm leading-5 font-medium">{title}</div>
            {host && <div className="truncate text-xs text-muted-foreground" title={props.url}>{host}</div>}
          </div>
        </div>
        <div className="flex items-center gap-2 border-t px-3 py-2.5 text-xs">
          <span className={cn('size-2 shrink-0 rounded-full', TONE_DOT[props.tone])} />
          <span className="min-w-0 flex-1">{props.status}</span>
        </div>
        {props.onRefresh && (
          <div className="border-t p-1.5">
            <button
              type="button"
              onClick={props.onRefresh}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
            >
              <RotateCw className="size-4 text-muted-foreground" />
              Re-read this page
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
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
  onSettings?: () => void;
  little?: LittleText; // the page could hardly be read: say so before anything else
  onReadAgain?: () => void;
}) {
  const e = props.estimate;
  if (props.little && e.chunks_to_embed === 0) {
    const { title, hint } = LITTLE_TEXT[props.little];
    return (
      <Card className={cn(glass, 'gap-4 py-5')}>
        <CardHeader className="px-5">
          <CardTitle className="text-[15px]">{title}</CardTitle>
          <CardDescription>{hint}</CardDescription>
        </CardHeader>
        <CardContent className="px-5">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={props.onReadAgain}>
              <RotateCw />
              Read again
            </Button>
            <Button size="sm" variant="outline" onClick={() => props.onIndex(true)}>
              Use this page
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Nothing has been sent yet.</p>
        </CardContent>
      </Card>
    );
  }
  if (e.chunks_to_embed === 0) {
    return (
      <Card className={cn(glass, 'gap-4 py-5')}>
        <CardHeader className="px-5">
          <CardTitle className="text-[15px]">Use this page?</CardTitle>
          <CardDescription>Small page ({e.n_tokens.toLocaleString()} tokens). Nothing has been sent yet.</CardDescription>
        </CardHeader>
        <CardContent className="px-5">
          <Button size="sm" onClick={() => props.onIndex(true)}>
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
    <Card className={cn(glass, 'gap-4 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className="text-[15px]">{props.reindex ? 'Re-index this page?' : 'Index this page?'}</CardTitle>
        <CardDescription>
          Long page: {e.n_tokens.toLocaleString()} tokens → {e.n_chunks} chunks.{' '}
          {props.reindex ? 'The current version stays until you choose.' : 'Nothing has been sent yet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-5">
        <div>
          <Button size="sm" disabled={!model} onClick={() => props.onIndex(true)}>
            Index with embeddings
          </Button>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {model
              ? `Best answers · ~${fmtDuration(e.est_seconds)} · ${e.chunks_to_embed} chunks on ${MODEL_NAMES[model] ?? model}` +
                (u?.remaining != null ? ` (${u.remaining.toLocaleString()} left today)` : ' (no daily cap)')
              : e.no_embed_key
                ? 'Needs an embedding key (Gemini, Jina or OpenAI), or turn embeddings on in Settings.'
                : 'All free embedding quotas are used up today (reset: midnight Pacific ≈ 1:30 PM IST).'}
            {e.partial ? ` Only the first ${e.chunks_to_embed} chunks get embeddings.` : ''}
          </p>
          {e.no_embed_key && props.onSettings && (
            <Button size="xs" variant="link" className="h-auto px-0" onClick={props.onSettings}>
              <KeyRound />
              Add an embedding key
            </Button>
          )}
        </div>
        <div>
          <Button size="sm" variant="outline" onClick={() => props.onIndex(false)}>
            Keyword search only
          </Button>
          <p className="mt-1.5 text-xs text-muted-foreground">Free and instant · weaker when your words differ from the page's.</p>
        </div>
        {props.usage && (
          <div className="flex flex-wrap items-center gap-1.5 border-t pt-3">
            <span className="text-xs text-muted-foreground">Today</span>
            {props.usage.map((x) => {
              const n = MODEL_NAMES[x.model] ?? x.model;
              const text = x.exhausted ? `${n}: used up` : x.remaining != null ? `${n}: ${x.remaining.toLocaleString()} left` : `${n}: no daily cap`;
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

// ---------------------------------------------------------------- repositories (§25.2)
export interface RepoRun {
  step: string;
  done?: number;
  total?: number;
  error?: string;
  busy: boolean;
}

/** On a GitHub or GitLab repository page: ask about its code (indexed along the syntax tree, as a background job). */
export function RepoCard(props: {
  path: string;
  host: string;
  refName: string;
  run: RepoRun | null;
  onIndex: () => void;
  onCancel?: () => void;
}) {
  const r = props.run;
  const pct = r?.total ? Math.round(((r.done ?? 0) / r.total) * 100) : null;
  return (
    <Card className={cn(glass, 'gap-3 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className="flex items-center gap-2 text-[15px]">
          <Code2 className="size-4" />
          Ask about the code
        </CardTitle>
        <CardDescription>
          <span className="font-medium text-foreground">{props.path}</span>
          {props.refName ? ` @ ${props.refName}` : ''} on {props.host}. Read with your browser's own access (private
          repositories too); dependencies, build output and secrets are left out.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-5">
        {r?.busy ? (
          <>
            <p className="text-xs text-muted-foreground" role="status">
              {r.step}
              {pct !== null ? ` ${pct}%` : ''}
            </p>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className={cn('h-full rounded-full bg-brand transition-[width]', pct === null && 'w-1/3 motion-safe:animate-pulse')}
                style={pct !== null ? { width: `${Math.max(4, pct)}%` } : undefined}
              />
            </div>
            {props.onCancel && (
              <Button size="xs" variant="ghost" className="self-start" onClick={props.onCancel}>
                Cancel
              </Button>
            )}
          </>
        ) : (
          <>
            <Button size="sm" className="self-start" onClick={props.onIndex}>
              <Code2 />
              Index the code
            </Button>
            {r?.error && (
              <p role="alert" className="text-xs text-destructive">
                {r.error}
              </p>
            )}
          </>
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
  statusWaitingFor?: { provider: string; role: string | null }; // that wait is a rate limit: whose, for which job
  streaming?: boolean;
  done?: DoneInfo;
  error?: string;
  errorCode?: string; // e.g. 'rate_limited', 'missing_key', 'key_invalid'
  errorProvider?: string; // whose key or limit it was ('groq', 'openai'…)
  errorRole?: string | null; // which job failed ('answer', 'fallback', 'helper'…)
  retryAfterS?: number;
  retryAt?: number; // epoch ms
  citations?: Citation[];
  note?: string;
  stopped?: boolean; // the user stopped this answer (nothing saved; it can be asked again)
  warnings?: { type: string; message: string; reason?: string }[];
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
  /** Images attached to the question (JPEG data URLs), kept in the panel only (never saved anywhere) to show
   *  them with the question and to send them again on retry or regenerate. */
  images?: string[];
}

/** Normalize citation markers into links. Handles [c3], [c3, c5], 【c3】, 【c3†L1-L4】, ［c3］ and \[c3\],
 *  after removing invisible characters (the model really emitted "[\u200bc54]"). */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
const CITE = /\\?[[\u3010\uff3b]\s*([cw]\d+(?:\u2020[^\]\u3011\uff3d]*)?(?:\s*[,;]\s*[cw]\d+(?:\u2020[^\]\u3011\uff3d]*)?)*)\s*\\?[\]\u3011\uff3d]/gi; // models also write [C5]

export function linkCitations(text: string, sourceOf: (id: string) => string = (id) => id): string {
  return text
    .replace(INVISIBLE, '')
    .replace(CITE, (_m, inner: string) =>
      [...inner.matchAll(/([cw])(\d+)/gi)]
        .map((x) => sourceOf(`${x[1]!.toLowerCase()}${x[2]}`))
        .map((id) => `[${id}](#${id[0] === 'w' ? 'web' : 'cite'}-${id.slice(1)})`)
        .join(''),
    )
    .replace(CHIPS, (run) => [...new Set(run.match(CHIP))].join('')); // the same source twice in a row: once
}
const CHIP = /\[[cw]\d+\]\(#(?:cite|web)-\d+\)/g;
const CHIPS = new RegExp(`(?:${CHIP.source}[ \\t]*){2,}(?<![ \\t])`, 'g');

/** The sources as the reader counts them: excerpts that quote the same passage are one (parts of a page can overlap,
 *  and a model then cites them all). → the sources, and for any cited excerpt's id the one that stands for it. */
export function sourcesOf(cites: Citation[]): { sources: Citation[]; sourceOf: (id: string) => string } {
  const first = new Map<string, Citation>();
  const stands = new Map<string, string>();
  for (const c of cites) {
    const quote = c.quote.replace(/\s+/g, ' ').trim().toLowerCase();
    const key = quote ? `${c.kind ?? ''}\n${c.url ?? ''}\n${quote}` : c.id;
    if (!first.has(key)) first.set(key, c);
    stands.set(c.id.toLowerCase(), first.get(key)!.id.toLowerCase());
  }
  return { sources: [...first.values()], sourceOf: (id) => stands.get(id) ?? id };
}

/** An answer that is still being written ends anywhere: "… at 22:40 [ c7", "the **last str". What isn't finished yet
 *  is held back (a source marker) or closed (bold, code), so no raw symbols flash up. Finished answers never come here. */
export function tidyPartial(text: string): string {
  let t = text.replace(INVISIBLE, '').replace(/\s*\\?[[\u3010\uff3b]\s*(?:[cw](?:\d[^\]\u3011\uff3d\n]{0,40})?)?$/i, '');
  if ((t.match(/^\s*```/gm)?.length ?? 0) % 2) return t; // inside a code block: everything is literal
  const start = t.lastIndexOf('\n\n') + 1; // bold and code never reach across paragraphs
  for (const mark of ['`', '**']) {
    const last = t.slice(start);
    if ((last.split(mark).length - 1) % 2 === 0) continue;
    const open = t.lastIndexOf(mark);
    t = t.slice(open + mark.length).trim() ? t.trimEnd() + mark : t.slice(0, open).trimEnd();
  }
  return t.replace(/(^|[^*])\*$/, '$1'); // half of a "**"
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
  // e.g. "hybrid+symbols+rerank+explore": the search, then what was added to it, in order
  const [base, ...extras] = d.context.strategy.split('+');
  const extraLabel: Record<string, string> = { symbols: 'symbol match', rerank: 'rerank', explore: 'looked up code', records: 'conversation records' };
  const added = extras.map((x) => extraLabel[x] ?? x).map((x) => ` + ${x}`).join('');
  return `${n} excerpt${n === 1 ? '' : 's'} · ${kind[base ?? ''] ?? base}${added}`;
}

export { strategyLabel as _strategyLabelForTests };

/** The excerpts were found by searching the page (where a reranker would have helped), not the whole page or the web. */
export function searched(strategy?: string): boolean {
  return ['rag', 'hybrid', 'keyword'].includes((strategy ?? '').split('+')[0] ?? '');
}

/** " · gpt-oss-20b (Auto: a simple lookup)", " · gemini-3.5-flash-lite (backup: …)": which model wrote it. */
function modelLabel(d: DoneInfo): string {
  if (!d.model) return '';
  const name = d.model.split('/').pop() ?? d.model;
  if (d.backup) return ` · ${name} (backup: your model hit its limit or was down)`;
  if (d.auto) return ` · ${name} (Auto: ${d.auto.reason})`;
  return ` · ${name}`;
}

export { modelLabel as _modelLabelForTests };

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
const KEY_ERROR_TITLES: Record<string, string> = {
  missing_key: 'A key is needed',
  key_invalid: 'Your key was rejected',
  no_credit: 'No credit left',
  model_not_found: "That model isn't available",
  bad_credentials: 'A saved key looks broken',
  free_limit: 'Free questions used up for today',
};

/** "Answer with …": another model to use now instead of waiting (lib/models.ts alternativeTo). */
export interface SwitchOffer {
  label: string; // the model
  provider: string;
  onClick: () => void;
}

function SwitchButton({ offer }: { offer?: SwitchOffer }) {
  if (!offer) return null;
  return (
    <Button size="sm" className="text-primary-foreground" onClick={offer.onClick} aria-label={`Answer with ${offer.label} (${offer.provider})`}>
      <Shuffle />
      Answer with {offer.label}
    </Button>
  );
}

function ErrorAlert({ msg, onRetry, onSettings, switchTo }: { msg: Msg; onRetry?: () => void; onSettings?: () => void; switchTo?: SwitchOffer }) {
  const left = useSecondsLeft(msg.retryAt);
  const who = PROVIDER_NAMES[msg.errorProvider ?? 'groq'] ?? msg.errorProvider ?? 'The provider';
  if (msg.errorCode && KEY_ERROR_TITLES[msg.errorCode]) {
    const limit = msg.errorCode === 'free_limit'; // a daily limit, not a fault
    return (
      <Alert variant={limit ? 'default' : 'destructive'} className="mt-1">
        {limit ? <Clock /> : <KeyRound />}
        <AlertTitle>{KEY_ERROR_TITLES[msg.errorCode]}</AlertTitle>
        <AlertDescription>
          <p>{msg.error}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <SwitchButton offer={switchTo} />
            {onSettings && (
              <Button variant="outline" size="sm" className="text-foreground" onClick={onSettings}>
                <KeyRound />
                {msg.errorCode === 'free_limit' ? 'Use your own key' : 'Fix in Settings'}
              </Button>
            )}
            {onRetry && !limit && (
              <Button variant="ghost" size="sm" className="text-foreground" onClick={onRetry}>
                <RotateCw />
                Try again
              </Button>
            )}
          </div>
        </AlertDescription>
      </Alert>
    );
  }
  if (msg.errorCode === 'rate_limited') {
    const daily = (msg.retryAfterS ?? 0) > 120;
    return (
      <Alert className="mt-1">
        <Clock />
        <AlertTitle>{daily ? `${who}'s daily limit is used up for now` : `${who}'s per-minute limit reached`}</AlertTitle>
        <AlertDescription>
          <p>
            {daily ? "It refills gradually. A backup model from another provider (Settings) answers while it's used up. " : ''}
            {left ? (
              <>
                You can try again in <span className="font-medium text-foreground tabular-nums">{clock(left)}</span>.
              </>
            ) : (
              'You can try again now.'
            )}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <SwitchButton offer={switchTo} />
            {onRetry && (
              <Button variant="outline" size="sm" disabled={!!left} onClick={onRetry}>
                <RotateCw />
                Try again
              </Button>
            )}
          </div>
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
        <div className="mt-2 flex flex-wrap gap-2">
          <SwitchButton offer={switchTo} />
          {onRetry && (
            <Button variant="outline" size="sm" className="text-foreground" onClick={onRetry}>
              <RotateCw />
              Try again
            </Button>
          )}
        </div>
      </AlertDescription>
    </Alert>
  );
}

// Chat parts follow shadcn AI Elements (Message, Bubble, Inline Citation, Sources, Prompt Input), Radix variant.
const AMBER = 'border-amber-300/60 bg-amber-50/80 text-amber-900 dark:border-amber-300/25 dark:bg-amber-300/10 dark:text-amber-100';
const SKY = 'border-sky-300/60 bg-sky-50/80 text-sky-900 dark:border-sky-300/25 dark:bg-sky-300/10 dark:text-sky-100';
const RED = 'border-red-300/60 bg-red-50/80 text-red-900 dark:border-red-300/25 dark:bg-red-300/10 dark:text-red-100';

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

/** Warnings shown under an answer (others, like invalid_citations, are for logs only). */
const WARNING_STYLE: Record<string, { icon: typeof AlertTriangle; className: string }> = {
  low_confidence: { icon: AlertTriangle, className: AMBER },
  injection_removed: { icon: ShieldAlert, className: SKY },
  output_guard: { icon: ShieldAlert, className: SKY },
  suspicious_request: { icon: ShieldAlert, className: RED },
  web_unavailable: { icon: AlertTriangle, className: AMBER },
  images_unused: { icon: ImageIcon, className: SKY },
  little_text: { icon: AlertTriangle, className: AMBER },
};

/** Site icon for a web source; a globe when Chrome has no icon cached (or outside the extension). */
function SiteIcon({ url, className }: { url?: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed || typeof browser === 'undefined' || !browser.runtime?.id) return <Globe className={cn('size-3.5 shrink-0 text-brand', className)} />;
  return <img src={faviconUrl(url)} alt="" className={cn('size-3.5 shrink-0 rounded-[3px]', className)} onError={() => setFailed(true)} />;
}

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
      <div className={cn(glass, 'mt-3 rounded-xl p-3')}>
        <div className="flex items-center gap-2 text-sm font-medium">
          <Globe className="size-4 text-brand" />
          Read this link?
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          The page is downloaded by your local backend and answered from. Links to private or local addresses are never read.
        </p>
        <div className="mt-2 rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs break-all">{a.url}</div>
        <div className="mt-2.5 flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => props.onDecide?.('approve', '')}>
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
    <div className={cn(glass, 'mt-3 rounded-xl p-3')}>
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
          <Button type="submit" size="sm" disabled={busy || !q}>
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

export function UserMessage({ text, images }: { text: string; images?: string[] }) {
  return (
    <Message align="end">
      <MessageContent>
        {images && images.length > 0 && (
          <div className="flex justify-end gap-1.5" role="list" aria-label="Attached images">
            {images.map((src, i) => (
              <Popover key={i}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    role="listitem"
                    aria-label={`Attached image ${i + 1}: show larger`}
                    className="overflow-hidden rounded-lg border border-[var(--glass-edge)] transition-opacity hover:opacity-90"
                  >
                    <img src={src} alt="" className="size-16 bg-background object-cover" />
                  </button>
                </PopoverTrigger>
                <PopoverContent side="bottom" align="end" className="w-[min(22rem,90vw)] p-1.5">
                  <img src={src} alt={`Attached image ${i + 1}`} className="max-h-[60vh] w-full rounded-md object-contain" />
                </PopoverContent>
              </Popover>
            ))}
          </div>
        )}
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
      aria-label={`Source ${props.num || ''}: ${props.cite?.kind === 'web' ? 'open the web page' : 'show on page'}`}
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
            <SiteIcon url={props.cite.url} />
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
  onCite: (cite: Citation) => void;
  onFeedback: (value: 0 | 1) => void;
  onRetry?: () => void;
  onRegenerate?: () => void; // a new answer to the same question (replaces this one)
  onEdit?: () => void; // put the question back in the input, to change and send again
  onDecide?: (action: 'approve' | 'reject', query: string) => void;
  pageUrl?: string; // links to this site (and to cited sources) stay clickable
  onSettings?: () => void; // open AI providers & keys (for errors about the user's keys)
  onOpenSettings?: (focus: ProviderId | null) => void; // a note's "Add a … key": Settings, opened at that provider
  rerankTip?: { onAdd: () => void; onDismiss: () => void }; // once: a free Jina key ranks the excerpts better
  tryAnother?: React.ReactNode; // "Try with another model" (model-picker.tsx), on the last answer
  switchTo?: SwitchOffer; // the model failed (a limit, an outage, a retired model): answer with another now
  own?: boolean; // the panel's own words, not an answer: nothing to copy
}) {
  const { msg } = props;
  const allowedHosts = [linkHost(props.pageUrl), ...(msg.citations ?? []).map((c) => linkHost(c.url))];
  const [copied, setCopied] = useState(false);
  const fromWeb = webLabel(msg);
  const { sources: cites, sourceOf } = useMemo(() => sourcesOf(msg.citations ?? []), [msg.citations]);

  return (
    <Message align="start">
      <MessageContent className="gap-0">
      {fromWeb && (
        <Badge variant="secondary" className="mb-2 gap-1 font-normal text-muted-foreground">
          <Globe className="size-3" />
          {fromWeb}
        </Badge>
      )}
      {msg.text && (
        <div
          className={cn(
            'prose prose-neutral dark:prose-invert max-w-none text-[15px] leading-relaxed text-foreground',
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
                  return <CiteChip num={cite ? cites.indexOf(cite) + 1 : 0} cite={cite} onClick={() => cite && props.onCite(cite)} />;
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
            {linkCitations(msg.streaming ? tidyPartial(msg.text) : msg.text, sourceOf)}
          </ReactMarkdown>
        </div>
      )}
      {msg.status && <StatusLine text={msg.status} until={msg.statusUntil} />}
      {msg.streaming && props.switchTo && (
        // waiting out a rate limit: answer with another provider's model now instead
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <SwitchButton offer={props.switchTo} />
          <span>instead of waiting</span>
        </div>
      )}
      {msg.warnings
        ?.filter((w) => w.type in WARNING_STYLE)
        .map((w) => {
          const style = WARNING_STYLE[w.type]!;
          const Icon = style.icon;
          return (
            <div key={w.type + w.message} className={cn('mt-2 flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs', style.className)}>
              <Icon className="mt-px size-3.5 shrink-0" />
              <span className="flex-1">{w.message}</span>
              {w.type === 'web_unavailable' && w.reason !== 'page_only' && props.onOpenSettings && (
                <Button
                  size="xs"
                  variant="outline"
                  className="-my-0.5 shrink-0 bg-background/70 text-foreground"
                  onClick={() => props.onOpenSettings?.(w.reason === 'off' ? null : 'tavily')}
                >
                  <KeyRound />
                  {w.reason === 'off' ? 'Open Settings' : 'Add a Tavily key'}
                </Button>
              )}
            </div>
          );
        })}
      {props.rerankTip && (
        <div className={cn('mt-2 flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs', SKY)} role="note">
          <Sparkles className="mt-px size-3.5 shrink-0" />
          <span className="flex-1">Tip: a free Jina key ranks the page's excerpts before answering, for sharper answers on long pages.</span>
          <Button size="xs" variant="outline" className="-my-0.5 shrink-0 bg-background/70 text-foreground" onClick={props.rerankTip.onAdd}>
            <KeyRound />
            Add a Jina key
          </Button>
          <Button size="icon-xs" variant="ghost" className="-my-0.5 -mr-1 shrink-0" aria-label="Dismiss this tip" onClick={props.rerankTip.onDismiss}>
            <X />
          </Button>
        </div>
      )}
      {msg.approval && <ApprovalCard approval={msg.approval} onDecide={props.onDecide} />}
      {msg.error && <ErrorAlert msg={msg} onRetry={props.onRetry} onSettings={props.onSettings} switchTo={props.switchTo} />}
      {msg.stopped ? (
        // stopped: say so, and offer the way on (ask again, or change the question)
        <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <span className="mr-1">{msg.text ? 'Stopped before the end.' : 'Stopped.'}</span>
          {props.onRetry && (
            <Button variant="outline" size="xs" onClick={props.onRetry}>
              <RotateCw />
              Ask again
            </Button>
          )}
          {props.onEdit && (
            <Button variant="ghost" size="xs" onClick={props.onEdit}>
              <SquarePen />
              Edit question
            </Button>
          )}
        </div>
      ) : (
        msg.note && <div className="mt-1 text-xs text-muted-foreground">{msg.note}</div>
      )}

      {!msg.streaming && msg.text && !props.own && (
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
            {props.tryAnother}
            {props.onRegenerate && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Regenerate" onClick={props.onRegenerate}>
                    <RotateCw />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{msg.done?.cached ? 'Answered from cache · regenerate' : 'Regenerate'}</TooltipContent>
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
                    onClick={() => props.onCite(c)}
                    className="flex w-full gap-2.5 rounded-md p-2 text-left transition-colors hover:bg-accent"
                  >
                    <span className="mt-px grid size-[18px] shrink-0 place-items-center rounded-full bg-brand-soft text-[10.5px] font-semibold text-brand">
                      {i + 1}
                    </span>
                    {c.kind === 'web' && <SiteIcon url={c.url} className="mt-0.5" />}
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
          {modelLabel(msg.done)}
        </div>
      )}
      </MessageContent>
    </Message>
  );
}

// ---------------------------------------------------------------- composer
// ---------------------------------------------------------------- ask about selection
export type SelectionView = PendingSelection & { status: 'loading' | 'ready' | 'error'; pageId?: string; error?: string };

// ---------------------------------------------------------------- small pieces used by App
export function Banner({ children }: { children: React.ReactNode }) {
  return (
    <div className={cn('reading-column mt-3 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs backdrop-blur-xl', AMBER)}>
      {children}
    </div>
  );
}

export function Notice(props: { title: string; description?: string; action?: React.ReactNode; destructive?: boolean }) {
  return (
    <Card className={cn(glass, 'gap-3 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className={cn('text-[15px]', props.destructive && 'text-destructive')}>{props.title}</CardTitle>
        {props.description && <CardDescription>{props.description}</CardDescription>}
      </CardHeader>
      {props.action && <CardContent className="px-5">{props.action}</CardContent>}
    </Card>
  );
}

export function EmptyState(props: {
  suggestions: string[];
  title?: string;
  disabled: boolean;
  onPick: (s: string) => void;
  className?: string;
}) {
  return (
    <div className={cn('mt-8 flex flex-col items-center gap-3 text-center', props.className)}>
      <div className={cn(glass, 'grid size-10 place-items-center rounded-xl')}>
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
