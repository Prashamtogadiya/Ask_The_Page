// The composer (shadcn AI Elements "Prompt Input" anatomy: Input Group + textarea + block-start/block-end addons).
// Patterns from Shape of AI: the scope is visible at the input ("Set a clear default scope"), context shows as a
// removable chip (Attachments), quick actions scaffold the input (Initial CTA), stop stays in one place (Controls).
import { ArrowUp, ClipboardPaste, FileText, Globe, Lightbulb, ListChecks, Newspaper, Square, SquarePlay, Table2, TextSelect, X } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type Command, COMMANDS, matchCommands, resolveInput } from '@/lib/commands';
import { cn, glass } from '@/lib/utils';

export const MAX_QUESTION_CHARS = 2000; // the backend's limit
const LONG_PASTE_CHARS = 1200; // longer pastes become a "Pasted text" chip (Claude's pattern)
const COUNTER_FROM = 1600;

export interface ComposerContext {
  kind: 'page' | 'pdf' | 'video' | 'selection' | 'pasted';
  title: string;
  detail?: string;
  text?: string; // selection / pasted text, previewed from the chip
  status?: 'loading' | 'ready' | 'error';
  error?: string;
  onRemove?: () => void;
  onRetry?: () => void;
}

const COMMAND_ICON: Record<Command['id'], typeof FileText> = {
  summarize: Newspaper,
  keypoints: ListChecks,
  simple: Lightbulb,
  table: Table2,
  web: Globe,
};

const CONTEXT_ICON: Record<ComposerContext['kind'], typeof FileText> = {
  page: FileText,
  pdf: FileText,
  video: SquarePlay,
  selection: TextSelect,
  pasted: ClipboardPaste,
};

function ContextChip({ ctx }: { ctx: ComposerContext }) {
  const Icon = CONTEXT_ICON[ctx.kind];
  const attached = ctx.kind === 'selection' || ctx.kind === 'pasted';
  const body: ReactNode = (
    <>
      <Icon className={cn('size-3.5 shrink-0', attached ? 'text-brand' : 'text-muted-foreground')} />
      <span className={cn('truncate font-medium', ctx.status === 'loading' && 'shimmer', ctx.status === 'error' && 'text-destructive')}>
        {ctx.status === 'loading' ? 'Preparing…' : ctx.title}
      </span>
      {ctx.detail && ctx.status !== 'loading' && <span className="shrink-0 text-muted-foreground">· {ctx.detail}</span>}
    </>
  );
  const pill = cn(
    'flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-full border px-2 text-[11.5px]',
    attached ? 'border-brand/25 bg-brand-soft/60' : 'bg-muted/60',
  );
  return (
    <div className="flex min-w-0 items-center gap-1">
      {attached && ctx.text ? (
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className={cn(pill, 'transition-colors hover:bg-brand-soft')} aria-label="Show the attached text">
              {body}
            </button>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className="w-80 p-0">
            <ScrollArea className="[&_[data-slot=scroll-area-viewport]]:max-h-64">
              <p className="p-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">{ctx.text}</p>
            </ScrollArea>
          </PopoverContent>
        </Popover>
      ) : (
        <div className={pill} title={ctx.title}>
          {body}
        </div>
      )}
      {ctx.status === 'error' && ctx.onRetry && (
        <Button type="button" variant="outline" size="xs" onClick={ctx.onRetry}>
          Try again
        </Button>
      )}
      {ctx.onRemove && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" className="size-6 shrink-0 text-muted-foreground" onClick={ctx.onRemove} aria-label="Back to the whole page">
              <X />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Back to the whole page</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

export function Composer(props: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (question: string) => void;
  onStop: () => void;
  busy: boolean;
  disabled: boolean;
  placeholder: string;
  context: ComposerContext | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  lastQuestion?: string;
  onPasteLong?: (text: string) => void;
}) {
  const ref = props.inputRef;
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const scope = props.context?.kind === 'selection' || props.context?.kind === 'pasted' ? 'selection' : 'page';
  const menu = menuDismissed ? [] : matchCommands(props.value);
  const resolved = resolveInput(props.value, scope);
  const tooLong = props.value.length > MAX_QUESTION_CHARS;
  const typingCommand = /^\/\w*$/.test(props.value); // the menu handles Enter until a command is chosen
  const canSend = !props.disabled && !props.busy && !!resolved && !tooLong && !typingCommand;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [props.value, ref]);
  useEffect(() => setMenuIndex(0), [menu.length]);
  useEffect(() => setMenuDismissed(false), [props.value === '']);

  const submit = (text: string, clearInput = false) => {
    if (props.disabled || props.busy) return;
    props.onSubmit(text);
    if (clearInput) props.onChange(''); // only typed text is cleared; quick actions leave a draft alone
  };
  const runCommand = (c: Command) => {
    if (c.takesText) {
      // "Search the web": use what's already typed, or wait for a query
      const typed = props.value.startsWith('/') ? '' : props.value.trim();
      if (typed) return submit(c.toQuestion(typed, scope), true);
      props.onChange(`/${c.id} `);
      setTimeout(() => ref.current?.focus(), 0);
      return;
    }
    submit(c.toQuestion('', scope), props.value.startsWith('/'));
  };

  return (
    <form
      className="relative m-3 shrink-0"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSend && resolved) submit(resolved, true);
      }}
    >
      {menu.length > 0 && (
        <div role="listbox" aria-label="Commands" className="absolute bottom-full left-0 z-20 mb-2 w-full overflow-hidden rounded-xl border bg-popover p-1 shadow-lg backdrop-blur-xl">
          {menu.map((c, i) => {
            const Icon = COMMAND_ICON[c.id];
            return (
              <button
                key={c.id}
                type="button"
                role="option"
                aria-selected={i === menuIndex}
                onMouseEnter={() => setMenuIndex(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => runCommand(c)}
                className={cn('flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm', i === menuIndex && 'bg-accent')}
              >
                <Icon className="size-4 text-muted-foreground" />
                <span className="font-medium">/{c.id}</span>
                <span className="truncate text-xs text-muted-foreground">{c.hint}</span>
              </button>
            );
          })}
        </div>
      )}
      <InputGroup
        className={cn(
          glass,
          'rounded-2xl transition-[box-shadow,border-color]',
          'has-[[data-slot=input-group-control]:focus-visible]:border-brand/50 has-[[data-slot=input-group-control]:focus-visible]:ring-4 has-[[data-slot=input-group-control]:focus-visible]:ring-brand/10',
          props.disabled && 'opacity-60',
        )}
      >
        {props.context && (
          <InputGroupAddon align="block-start" className="min-w-0 cursor-default px-2 pt-2 pb-0">
            <ContextChip ctx={props.context} />
          </InputGroupAddon>
        )}
        <InputGroupTextarea
          ref={ref}
          rows={1}
          value={props.value}
          placeholder={props.placeholder}
          disabled={props.disabled}
          aria-label="Ask a question"
          onChange={(e) => props.onChange(e.target.value)}
          onPaste={(e) => {
            const text = e.clipboardData.getData('text/plain');
            if (props.onPasteLong && text.length > LONG_PASTE_CHARS) {
              e.preventDefault();
              props.onPasteLong(text);
            }
          }}
          onKeyDown={(e) => {
            if (menu.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setMenuIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                const c = menu[menuIndex];
                if (c) runCommand(c);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setMenuDismissed(true);
                return;
              }
            }
            if (e.key === 'Escape' && props.busy) {
              e.preventDefault();
              props.onStop();
              return;
            }
            if (e.key === 'ArrowUp' && !props.value && props.lastQuestion) {
              e.preventDefault(); // edit the last question, like a terminal
              props.onChange(props.lastQuestion);
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSend && resolved) submit(resolved, true);
            }
          }}
          className="max-h-[180px] min-h-9 px-3 pt-2 pb-0.5 text-[15px] leading-relaxed"
        />
        <InputGroupAddon align="block-end" className="gap-0 px-1.5 pt-0.5 pb-1.5">
          {COMMANDS.map((c) => {
            const Icon = COMMAND_ICON[c.id];
            return (
              <Tooltip key={c.id}>
                <TooltipTrigger asChild>
                  <InputGroupButton
                    type="button"
                    size="icon-sm"
                    className="rounded-full text-muted-foreground hover:text-foreground"
                    disabled={props.disabled || props.busy}
                    onClick={() => runCommand(c)}
                    aria-label={c.label}
                  >
                    <Icon />
                  </InputGroupButton>
                </TooltipTrigger>
                <TooltipContent>
                  {c.label} <span className="opacity-60">/{c.id}</span>
                </TooltipContent>
              </Tooltip>
            );
          })}
          {props.value.length >= COUNTER_FROM && (
            <span className={cn('ml-auto pr-1 text-[11px] tabular-nums', tooLong ? 'text-destructive' : 'text-muted-foreground')}>
              {props.value.length.toLocaleString()} / {MAX_QUESTION_CHARS.toLocaleString()}
            </span>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              {props.busy ? (
                <InputGroupButton type="button" variant="default" size="icon-sm" className={cn('rounded-full', props.value.length < COUNTER_FROM && 'ml-auto')} onClick={props.onStop} aria-label="Stop">
                  <Square className="fill-current" />
                </InputGroupButton>
              ) : (
                <InputGroupButton type="submit" variant="default" size="icon-sm" className={cn('rounded-full', props.value.length < COUNTER_FROM && 'ml-auto')} disabled={!canSend} aria-label="Send">
                  <ArrowUp />
                </InputGroupButton>
              )}
            </TooltipTrigger>
            <TooltipContent>
              {props.busy ? 'Stop (Esc)' : 'Send (Enter) · new line: Shift+Enter · commands: /'}
            </TooltipContent>
          </Tooltip>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}
