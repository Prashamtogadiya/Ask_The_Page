// The composer: one card (what the answer reads, the question, a toolbar with "+" and the web chip on the left,
// model and Send on the right), its border flowing with the theme's colours. Patterns (Shape of AI): scope visible at the input, context as a removable chip,
// quick actions as scaffolding, stop always in the send button's place. Icons: Radix Icons (15px grid: crisp
// at small sizes; shadcn's original "new-york" set).
import {
  ArrowUpIcon,
  ClipboardIcon,
  Cross2Icon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  ListBulletIcon,
  PlusIcon,
  MagicWandIcon,
  ReaderIcon,
  TableIcon,
  TextIcon,
  VideoIcon,
} from '@radix-ui/react-icons';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { RippleButton } from '@/components/ui/ripple-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type Command, COMMANDS, matchCommands, resolveInput } from '@/lib/commands';
import { ACCEPT, MAX_IMAGES } from '@/lib/images';
import { cn, glass } from '@/lib/utils';

const MAX_QUESTION_CHARS = 2000; // the backend's limit
const LONG_PASTE_CHARS = 1200; // longer pastes become a "Pasted text" chip (Claude's pattern)
const COUNTER_FROM = 1600;

export interface ComposerContext {
  kind: 'page' | 'pdf' | 'video' | 'selection' | 'pasted';
  title: string;
  detail?: string;
  about?: string; // how it's read ("semantic search"): a tooltip, not jargon in the chip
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
      <span
        className={cn(
          'max-w-full shrink-0 truncate font-medium',
          ctx.status === 'loading' && 'shimmer',
          ctx.status === 'error' && 'text-destructive',
        )}
      >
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
        <div className={pill} title={ctx.about ? `${ctx.title} · ${ctx.about}` : ctx.title}>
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

export interface AttachedImage {
  id: number;
  url: string | null; // null while it's being prepared (lib/images.ts)
}

/** The question sent when the user attaches images and types nothing. */
export const imageQuestion = (n: number) => (n > 1 ? 'What do these images show?' : 'What does this image show?');

function Attachments(props: { items: AttachedImage[]; note?: string | null; onRemove: (id: number) => void }) {
  if (!props.items.length && !props.note) return null;
  return (
    <div className="flex flex-col gap-1">
      {props.items.length > 0 && (
        <div className="flex flex-wrap gap-2" role="list" aria-label="Images to send">
          {props.items.map((img, i) => (
            <div key={img.id} role="listitem" className="relative">
              {img.url ? (
                <img
                  src={img.url}
                  alt={`Image ${i + 1} to send`}
                  className="size-14 rounded-lg border border-[var(--glass-edge)] bg-background object-cover shadow-sm"
                />
              ) : (
                <div
                  className="shimmer size-14 rounded-lg border border-[var(--glass-edge)] bg-muted"
                  aria-label={`Preparing image ${i + 1}…`}
                />
              )}
              <button
                type="button"
                onClick={() => props.onRemove(img.id)}
                aria-label={`Remove image ${i + 1}`}
                className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border bg-background text-muted-foreground shadow-sm transition-colors hover:text-foreground"
              >
                <Cross2Icon className="size-3" aria-hidden />
              </button>
            </div>
          ))}
        </div>
      )}
      {props.note && (
        <p role="status" className="w-fit rounded-md bg-background/85 px-1.5 py-0.5 text-[11.5px] text-destructive backdrop-blur-sm">
          {props.note}
        </p>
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
  /** Suggested questions: they rotate in the empty input's placeholder, and Tab fills the one shown in. */
  hints?: string[];
  /** The model picker (model-picker.tsx), shown in the toolbar. */
  modelPicker?: ReactNode;
  /** The web-search chip: Auto or Page only for this conversation. */
  web?: WebMode;
  /** Images attached to the next question (pasted, dropped or uploaded): url is null while one is being prepared. */
  images?: {
    items: AttachedImage[];
    note?: string | null; // why an image wasn't attached
    onAdd: (files: File[]) => void;
    onRemove: (id: number) => void;
  };
}) {
  const ref = props.inputRef;
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const scope = props.context?.kind === 'selection' || props.context?.kind === 'pasted' ? 'selection' : 'page';
  const menu = menuDismissed ? [] : matchCommands(props.value);
  const images = props.images?.items ?? [];
  const imagesReady = images.length > 0 && images.every((i) => i.url);
  // attached images and nothing typed: ask what they show
  // ('' from resolveInput is "nothing typed"; null is a command still waiting for its text)
  const typed = resolveInput(props.value, scope);
  const resolved = typed || (typed === '' && imagesReady ? imageQuestion(images.length) : typed);
  const fileInput = useRef<HTMLInputElement>(null);
  const tooLong = props.value.length > MAX_QUESTION_CHARS;
  const typingCommand = /^\/\w*$/.test(props.value); // the menu handles Enter until a command is chosen
  const preparing = images.some((i) => !i.url); // wait until every image is ready
  const canSend = !props.disabled && !props.busy && !!resolved && !tooLong && !typingCommand && !preparing;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`; // grows to ~6 lines, then scrolls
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
  const empty = props.value === '';
  useEffect(() => setMenuDismissed(false), [empty]);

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
        <div
          role="listbox"
          aria-label="Commands"
          className="absolute bottom-full left-0 z-20 mb-2 w-full overflow-hidden rounded-xl border bg-popover p-1 shadow-lg backdrop-blur-xl"
        >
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

      {/* One card (the pattern of Claude, ChatGPT and AI SDK's prompt input): what the answer reads and any
          attachments, then the question, then a toolbar: tools on the left, model and Send on the right. */}
      <div
        data-composer-toolbar
        className={cn(
          glass,
          'shine-border flex flex-col gap-0.5 rounded-[22px] px-2 pt-2 pb-1.5 transition-[box-shadow,border-color]',
          'focus-within:border-brand/40 focus-within:ring-4 focus-within:ring-brand/10',
          props.disabled && 'opacity-60',
        )}
      >
        {(props.context || images.length > 0 || props.images?.note) && (
          <div className="flex min-w-0 flex-col gap-1.5 px-1 pb-0.5">
            {props.context && <ContextChip ctx={props.context} />}
            {props.images && <Attachments items={images} note={props.images.note} onRemove={props.images.onRemove} />}
          </div>
        )}
        <div className="flex items-end gap-1">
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
            className="max-h-[160px] min-h-10 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 text-[15px] leading-6 outline-none placeholder:truncate placeholder:text-muted-foreground disabled:cursor-not-allowed"
          />
          {hint && (
            <kbd
              className="mr-1 mb-2.5 self-end font-mono text-[10px] leading-4 tracking-tight text-muted-foreground"
              title="Press Tab to use this suggestion"
            >
              ⇥ tab
            </kbd>
          )}
        </div>

        <div className="flex min-w-0 items-center gap-1">
          {props.images && (
            <input
              ref={fileInput}
              type="file"
              accept={ACCEPT}
              multiple
              hidden
              aria-label="Choose images to attach"
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = ''; // choosing the same file again still counts
                if (files.length) props.images?.onAdd(files);
              }}
            />
          )}
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <button type="button" disabled={props.disabled} aria-label="Add images and quick actions" className={TOOL}>
                    <PlusIcon className="size-4" />
                  </button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>Images and quick actions · type / for them too</TooltipContent>
            </Tooltip>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-60">
              {props.images && (
                <>
                  <DropdownMenuItem disabled={images.length >= MAX_IMAGES} onSelect={() => fileInput.current?.click()}>
                    <ImageIcon className="size-4" />
                    <span className="flex-1">{images.length >= MAX_IMAGES ? `Up to ${MAX_IMAGES} images` : 'Attach images'}</span>
                    <span className="text-xs text-muted-foreground">or paste</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Quick actions</DropdownMenuLabel>
              {COMMANDS.map((c) => {
                const Icon = COMMAND_ICON[c.id];
                return (
                  <DropdownMenuItem key={c.id} disabled={props.busy} onSelect={() => runCommand(c)}>
                    <Icon className="size-4" />
                    <span className="flex-1">{c.label}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">/{c.id}</span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
          {props.web && <WebChip web={props.web} disabled={props.disabled} />}
          <span className="flex-1" />
          {props.value.length >= COUNTER_FROM && (
            <span className={cn('px-1 text-[11px] tabular-nums', tooLong ? 'text-destructive' : 'text-muted-foreground')}>
              {props.value.length.toLocaleString()}/{MAX_QUESTION_CHARS.toLocaleString()}
            </span>
          )}
          {props.modelPicker}
          <Tooltip>
            <TooltipTrigger asChild>
              {/* one button that is Send or Stop (one shader surface, not a new one each time it changes) */}
              <RippleButton
                type={props.busy ? 'button' : 'submit'}
                onClick={props.busy ? props.onStop : undefined}
                disabled={!props.busy && !canSend}
                aria-label={props.busy ? 'Stop' : 'Send'}
                className={SEND}
              >
                {props.busy ? <span className="size-2.5 rounded-[2px] bg-current" /> : <ArrowUpIcon className="size-4" />}
              </RippleButton>
            </TooltipTrigger>
            <TooltipContent>{props.busy ? 'Stop (Esc)' : 'Send (Enter) · new line: Shift+Enter · commands: /'}</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </form>
  );
}

// a crisp 32px circle in the theme's colour (Koi orange, Jellyfish amber…): solid when it can send, faint when not
const SEND =
  'grid size-8 shrink-0 place-items-center rounded-full bg-brand text-brand-foreground shadow-[inset_0_1px_0_oklch(1_0_0/0.2),0_1px_2px_oklch(0_0_0/0.25)] transition-[filter,transform,opacity] motion-safe:hover:-translate-y-px hover:brightness-110 motion-safe:active:scale-95 disabled:pointer-events-none disabled:opacity-30 disabled:shadow-none';
const TOOL =
  'grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40';

export interface WebMode {
  mode: 'auto' | 'page'; // this conversation: search when needed, or the page only
  available: boolean; // web search is set up (a Tavily key, not off in Settings)
  ifAsked?: boolean; // a private conversation: the web only when the question asks for it
  onToggle: () => void;
  onSetup: () => void; // not set up: Settings, at Tavily
}

/** "Web: auto" ("Web: if asked" on a private chat) ⇄ "Page only" for this conversation; "Web: off" (to Settings) when web search isn't set up. */
function WebChip({ web, disabled }: { web: WebMode; disabled?: boolean }) {
  const on = web.available && web.mode === 'auto';
  const label = !web.available ? 'Web: off' : on ? (web.ifAsked ? 'Web: if asked' : 'Web: auto') : 'Page only';
  const tip = !web.available
    ? 'Web search needs a Tavily key (or is off in Settings): set it up'
    : on
      ? web.ifAsked
        ? 'A private chat: it searches the web only when your question asks for it. Click for page only'
        : 'Searches the web when the page doesn’t have the answer. Click for page only'
      : 'Answers from the page only, never the web. Click to allow web search';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          onClick={web.available ? web.onToggle : web.onSetup}
          aria-label={`${label}. ${tip}`}
          aria-pressed={web.available ? on : undefined}
          className={cn(
            'flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors',
            'focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40',
            on ? 'border-brand/30 bg-brand-soft text-brand' : 'border-border text-muted-foreground hover:text-foreground',
          )}
        >
          {on || !web.available ? <GlobeIcon className="size-3.5" /> : <FileTextIcon className="size-3.5" />}
          {label}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}
