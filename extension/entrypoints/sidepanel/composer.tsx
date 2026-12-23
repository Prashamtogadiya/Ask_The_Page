// The composer. Context chip + quick actions sit in a slim toolbar above a single-line pill input with a
// border that flows with the theme's colours. Patterns (Shape of AI): scope visible at the input, context as a removable chip,
// quick actions as scaffolding, stop always in the send button's place. Icons: Radix Icons (15px grid: crisp
// at small sizes; shadcn's original "new-york" set).
import {
  ArrowUpIcon,
  CameraIcon,
  ClipboardIcon,
  Cross2Icon,
  FileTextIcon,
  GlobeIcon,
  ListBulletIcon,
  MagicWandIcon,
  ReaderIcon,
  TableIcon,
  TextIcon,
  VideoIcon,
} from '@radix-ui/react-icons';
import { type RefObject, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type Command, COMMANDS, matchCommands, resolveInput } from '@/lib/commands';
import { cn, glass } from '@/lib/utils';

export const MAX_QUESTION_CHARS = 2000; // the backend's limit
const LONG_PASTE_CHARS = 1200; // longer pastes become a "Pasted text" chip (Claude's pattern)
const COUNTER_FROM = 1600;
const ONE_LINE_PX = 40;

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

type IconType = typeof ReaderIcon;
const COMMAND_ICON: Record<Command['id'], IconType> = {
  summarize: ReaderIcon,
  keypoints: ListBulletIcon,
  simple: MagicWandIcon,
  table: TableIcon,
  web: GlobeIcon,
};
const CONTEXT_ICON: Record<ComposerContext['kind'], IconType> = {
  page: FileTextIcon,
  pdf: FileTextIcon,
  video: VideoIcon,
  selection: TextIcon,
  pasted: ClipboardIcon,
};

function ContextChip({ ctx }: { ctx: ComposerContext }) {
  const Icon = CONTEXT_ICON[ctx.kind];
  const attached = ctx.kind === 'selection' || ctx.kind === 'pasted';
  const label = (
    <>
      <Icon className={cn('size-3.5 shrink-0', attached ? 'text-brand' : 'text-muted-foreground')} />
      <span className={cn('max-w-full shrink-0 truncate font-medium', ctx.status === 'loading' && 'shimmer', ctx.status === 'error' && 'text-destructive')}>
        {ctx.status === 'loading' ? 'Preparing…' : ctx.title}
      </span>
      {ctx.detail && ctx.status !== 'loading' && <span className="min-w-0 truncate text-muted-foreground">· {ctx.detail}</span>}
    </>
  );
  const pill = cn(
    'flex h-6 max-w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md border px-2 text-[11.5px] backdrop-blur-xl',
    attached ? 'border-brand/25 bg-brand-soft' : 'border-[var(--glass-edge)] bg-[var(--glass-bg)]',
  );
  return (
    <div className="flex min-w-0 items-center gap-1">
      {attached && ctx.text ? (
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className={cn(pill, 'transition-colors hover:border-brand/40')} aria-label="Show the attached text">
              {label}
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
          {label}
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
            <button
              type="button"
              onClick={ctx.onRemove}
              aria-label="Back to the whole page"
              className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Cross2Icon className="size-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent>Back to the whole page</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

const HINT_MS = 4500; // how long each suggestion stays in the placeholder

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
  /** Suggested questions: they rotate in the empty input's placeholder, and Tab fills the one shown in. */
  hints?: string[];
  /** "Include a screenshot": on = the next question goes with a screenshot of what's on screen (one question only). */
  screenshot?: { on: boolean; onToggle: () => void };
}) {
  const ref = props.inputRef;
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [multiline, setMultiline] = useState(false);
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
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
    setMultiline(el.scrollHeight > ONE_LINE_PX); // a long question grows the pill and softens its corners
  }, [props.value, ref]);
  useEffect(() => setMenuIndex(0), [menu.length]);

  // Rotating suggestions: the placeholder first says what the input is for, then cycles the hints.
  const hints = props.hints ?? [];
  const hintKey = hints.join('\n');
  const [hintAt, setHintAt] = useState(-1); // -1 = the plain placeholder
  const idle = !props.value && !props.disabled && !props.busy && hints.length > 0;
  useEffect(() => setHintAt(-1), [hintKey]);
  useEffect(() => {
    if (!idle) return;
    const id = setInterval(() => setHintAt((i) => (i + 1) % hints.length), HINT_MS);
    return () => clearInterval(id);
  }, [idle, hints.length]);
  const hint = idle && hintAt >= 0 ? hints[hintAt % hints.length] : undefined;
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
      className="reading-column relative mt-1.5 mb-3 flex shrink-0 flex-col gap-1.5"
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

      {/* toolbar: what the answer will read, and quick actions */}
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">{props.context && <ContextChip ctx={props.context} />}</div>
        {/* frosted, so the icons stay readable when the theme's art passes behind them */}
        <div className={cn(glass, 'flex shrink-0 items-center rounded-full px-0.5')}>
          {COMMANDS.map((c) => {
            const Icon = COMMAND_ICON[c.id];
            return (
              <Tooltip key={c.id}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    disabled={props.disabled || props.busy}
                    onClick={() => runCommand(c)}
                    aria-label={c.label}
                    className="grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                  >
                    <Icon className="size-[15px]" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  {c.label} <span className="opacity-60">/{c.id}</span>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      </div>

      {/* the input: a single-line pill; its border flows with the theme's colours (Plain: a still rim of light) */}
      <div
        className={cn(
          glass,
          'shine-border flex items-end gap-1.5 py-1 pr-1 pl-4 transition-[border-radius,box-shadow,border-color]',
          multiline ? 'rounded-[20px]' : 'rounded-full',
          'focus-within:border-brand/40 focus-within:ring-4 focus-within:ring-brand/10',
          props.disabled && 'opacity-60',
        )}
      >
        <textarea
          ref={ref}
          rows={1}
          value={props.value}
          placeholder={hint ? `Try: ${hint}` : props.placeholder}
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
            if (e.key === 'Tab' && !e.shiftKey && hint && !props.value) {
              e.preventDefault(); // take the suggestion; the next Tab moves focus on as usual
              props.onChange(hint);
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
          className="max-h-[132px] min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[15px] leading-5 outline-none placeholder:truncate placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        {hint && (
          <kbd className="mb-2 self-end font-mono text-[10px] leading-4 tracking-tight text-muted-foreground" title="Press Tab to use this suggestion">
            ⇥ tab
          </kbd>
        )}
        {props.value.length >= COUNTER_FROM && (
          <span className={cn('self-center text-[11px] tabular-nums', tooLong ? 'text-destructive' : 'text-muted-foreground')}>
            {props.value.length.toLocaleString()}/{MAX_QUESTION_CHARS.toLocaleString()}
          </span>
        )}
        {props.screenshot && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={props.screenshot.onToggle}
                disabled={props.disabled || props.busy}
                aria-pressed={props.screenshot.on}
                aria-label="Include a screenshot"
                className={cn(
                  'grid size-8 shrink-0 place-items-center rounded-full transition-colors disabled:pointer-events-none disabled:opacity-40',
                  props.screenshot.on
                    ? 'bg-brand-soft text-brand ring-1 ring-brand/30'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <CameraIcon className="size-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>
              {props.screenshot.on ? 'Sending a screenshot with this question · click to cancel' : 'Include a screenshot (charts, images)'}
            </TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            {props.busy ? (
              <button type="button" onClick={props.onStop} aria-label="Stop" className={SEND}>
                <span className="size-2.5 rounded-[2px] bg-current" />
              </button>
            ) : (
              <button type="submit" disabled={!canSend} aria-label="Send" className={SEND}>
                <ArrowUpIcon className="size-4" />
              </button>
            )}
          </TooltipTrigger>
          <TooltipContent>{props.busy ? 'Stop (Esc)' : 'Send (Enter) · new line: Shift+Enter · commands: /'}</TooltipContent>
        </Tooltip>
      </div>
    </form>
  );
}

// a crisp 32px circle: solid fill, hairline top highlight, small shadow; dims (not greys out) when idle
const SEND =
  'grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground shadow-[inset_0_1px_0_oklch(1_0_0/0.18),0_1px_2px_oklch(0_0_0/0.25)] transition-[opacity,transform] hover:opacity-90 active:scale-95 disabled:pointer-events-none disabled:opacity-35';
