// The messages of a conversation: your question, and an answer with its citations, sources and actions.
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  ImageIcon,
  KeyRound,
  LocateFixed,
  RotateCw,
  ShieldAlert,
  Sparkles,
  SquarePen,
  ThumbsDown,
  ThumbsUp,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { Badge } from '@/components/ui/badge';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import { Message, MessageContent, MessageFooter } from '@/components/ui/message';
import { useMessageScroller } from '@/components/ui/message-scroller';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { modelLabel, strategyLabel, verdictLabel, webLabel } from '@/lib/answer-labels';
import type { Citation } from '@/lib/api';
import { linkCitations, plainAnswer, sourcesOf, tidyPartial } from '@/lib/citations';
import type { Msg } from '@/lib/message';
import type { ProviderId } from '@/lib/providers';
import { faviconUrl, hostOf, isAllowedLink } from '@/lib/safe-links';
import { cn } from '@/lib/utils';
import { ApprovalCard } from './approval-card';
import { StatusLine } from './countdown';
import { ErrorAlert, SwitchButton, type SwitchOffer } from './error-alert';
import { AMBER, RED, SKY } from './tones';

const section = (c: Citation) => c.heading_path.split(' > ').slice(-1)[0] || 'Page';

// Chat parts follow shadcn AI Elements (Message, Bubble, Inline Citation, Sources, Prompt Input), Radix variant.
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
  if (!url || failed || typeof browser === 'undefined' || !browser.runtime?.id)
    return <Globe className={cn('size-3.5 shrink-0 text-brand', className)} />;
  return <img src={faviconUrl(url)} alt="" className={cn('size-3.5 shrink-0 rounded-[3px]', className)} onError={() => setFailed(true)} />;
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
  const allowedHosts = [hostOf(props.pageUrl), ...(msg.citations ?? []).map((c) => hostOf(c.url))];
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
              <div
                key={w.type + w.message}
                className={cn('mt-2 flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs', style.className)}
              >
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
            <span className="flex-1">
              Tip: a free Jina key ranks the page's excerpts before answering, for sharper answers on long pages.
            </span>
            <Button
              size="xs"
              variant="outline"
              className="-my-0.5 shrink-0 bg-background/70 text-foreground"
              onClick={props.rerankTip.onAdd}
            >
              <KeyRound />
              Add a Jina key
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              className="-my-0.5 -mr-1 shrink-0"
              aria-label="Dismiss this tip"
              onClick={props.rerankTip.onDismiss}
            >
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
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground"
                      aria-label="Regenerate"
                      onClick={props.onRegenerate}
                    >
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
