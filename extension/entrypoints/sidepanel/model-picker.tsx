// The model picker in the chat box: which model answers this conversation (lib/models.ts has the logic).
// Always shown; its list ends with "Add a provider" (a key in Settings) and a way to the model settings.
import { Check, ChevronDown, Cpu, KeyRound, Plus, Settings2, Shuffle, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type AnswerChoices, type AnswerOption, type ConversationModel, findOption, shortModel } from '@/lib/models';
import type { ProviderId } from '@/lib/providers';
import { cn } from '@/lib/utils';

function Tag({ children, tone }: { children: React.ReactNode; tone?: 'brand' }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded-full border px-1.5 text-[10px] leading-4 font-medium',
        tone === 'brand' ? 'border-brand/30 bg-brand-soft text-brand' : 'border-border text-muted-foreground',
      )}
    >
      {children}
    </span>
  );
}

function OptionRow({ o, selected, answered }: { o: AnswerOption; selected: boolean; answered?: boolean }) {
  return (
    <>
      <Check className={cn('size-3.5', selected ? 'opacity-100' : 'opacity-0')} aria-hidden />
      <span className="min-w-0 flex-1 truncate" title={o.model}>
        {o.model}
      </span>
      {answered && <Tag>this answer</Tag>}
      {o.isDefault && <Tag tone="brand">default</Tag>}
      {o.recommended && !o.isDefault && <Tag>recommended</Tag>}
      {o.free && <Tag>free</Tag>}
    </>
  );
}

/** The searchable list of models (shared by the picker and "Try with another model"). */
function ModelList(props: {
  choices: AnswerChoices;
  selected: string | null; // the conversation's model (checked)
  answeredWith?: string; // a model id: "this answer" (Try with another model)
  note?: React.ReactNode; // above the list
  placeholder: string; // says what the list is for ("Search models…", "Answer again with…")
  onPick: (value: string) => void;
  onSettings: (focus: ProviderId | null) => void;
}) {
  const { choices } = props;
  const item = (o: AnswerOption, keywords: string[]) => (
    <CommandItem key={o.value} value={o.value} keywords={keywords} onSelect={props.onPick}>
      <OptionRow o={o} selected={props.selected === o.value} answered={!!props.answeredWith && o.model === props.answeredWith} />
    </CommandItem>
  );
  return (
    <Command
      className="min-h-0"
      // match on the model and its provider ("gemini flash", "groq")
      filter={(value, search, keywords) => {
        const hay = `${value} ${(keywords ?? []).join(' ')}`.toLowerCase();
        return search
          .toLowerCase()
          .split(/\s+/)
          .every((w) => hay.includes(w))
          ? 1
          : 0;
      }}
    >
      <CommandInput placeholder={props.placeholder} aria-label={props.placeholder.replace(/…$/, '')} />
      {props.note}
      {/* shadcn's ScrollArea, not the browser's scrollbar: thin, rounded, the theme's ink */}
      <ScrollArea
        type="auto" // the bar shows whenever the list is longer than the room (not only on hover)
        className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]]:max-h-[min(20rem,calc(var(--radix-popover-content-available-height)-3.5rem))]"
        scrollbarClassName="w-2 py-1 pr-0.5"
        thumbClassName="bg-foreground/20 transition-colors hover:bg-foreground/35"
      >
        <CommandList className="max-h-none overflow-visible">
          <CommandEmpty>No model matches.</CommandEmpty>
          {choices.auto && (
            <CommandGroup>
              <CommandItem
                value={choices.auto.value}
                keywords={['auto', 'smart', 'fast']}
                onSelect={props.onPick}
                title="A fast model for simple lookups, your default model for the rest"
              >
                <Check className={cn('size-3.5', props.selected === choices.auto.value ? 'opacity-100' : 'opacity-0')} aria-hidden />
                <Sparkles className="size-3.5 text-brand" aria-hidden />
                <span className="flex-1">Auto</span>
              </CommandItem>
            </CommandGroup>
          )}
          {choices.builtin && (
            <CommandGroup heading={choices.builtin.providerName}>
              {item(choices.builtin, [choices.builtin.model, choices.builtin.providerName, 'built in'])}
            </CommandGroup>
          )}
          {choices.groups.map((g) => (
            <CommandGroup key={g.provider.id} heading={g.provider.name}>
              {g.options.map((o) => item(o, [o.model, g.provider.name, g.provider.id]))}
            </CommandGroup>
          ))}
          <CommandSeparator />
          <CommandGroup>
            {/* one way to more models: Settings, where every provider is listed with how to get its key */}
            <CommandItem
              value="settings"
              keywords={['add', 'provider', 'key', 'settings', 'default']}
              onSelect={() => props.onSettings(null)}
            >
              {choices.addable.length ? <Plus className="size-3.5" /> : <Settings2 className="size-3.5" />}
              <span className="flex-1">{choices.addable.length ? 'Add a provider' : 'Models and keys'}</span>
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </ScrollArea>
    </Command>
  );
}

const POPOVER_CLASS = 'flex max-h-(--radix-popover-content-available-height) w-[min(20rem,calc(100vw-1rem))] flex-col overflow-hidden p-0';

export function ModelPicker(props: {
  choices: AnswerChoices;
  current: ConversationModel;
  onPick: (value: string) => void;
  onSettings: (focus: ProviderId | null) => void; // "Add a … key" opens Settings at that provider
  disabled?: boolean; // while an answer is being written, or before there's a page to ask about
  /** Where the list opens: below the box when it sits mid-screen (no chat yet), above it once the chat fills in. */
  side?: 'top' | 'bottom';
}) {
  const { choices, current } = props;
  const [open, setOpen] = useState(false);
  const option = current.option;
  // The list hangs from the whole chat-box toolbar, right-aligned: it always fits inside the panel, however narrow
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () =>
          (trigger.current?.closest('[data-composer-toolbar]') ?? trigger.current)?.getBoundingClientRect() ?? new DOMRect(),
      },
    }),
    [],
  );
  const replaced = current.unavailable ? findOption(choices, current.unavailable) : null;

  // Ctrl+/ (⌘/ on a Mac) opens the list, from anywhere in the panel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === '/' && !props.disabled) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.disabled]);

  const label = option ? (option.provider ? shortModel(option.model) : option.model) : 'Add a model';

  return (
    <Popover open={open} onOpenChange={(o) => !props.disabled && setOpen(o)}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverTrigger asChild>
        <button
          ref={trigger}
          type="button"
          disabled={props.disabled}
          aria-label={
            option
              ? `Model: ${option.model} (${option.providerName}). Change the model for this conversation`
              : 'No model can answer yet: add a key'
          }
          title={option ? `${option.model} · ${option.providerName}  (Ctrl+/)` : 'Add a key to choose a model'}
          className={cn(
            'flex h-8 max-w-[11rem] min-w-0 shrink items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors hover:bg-accent',
            'hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50',
            option ? 'text-muted-foreground' : 'text-brand',
            current.unavailable && 'border-amber-400/60',
          )}
        >
          {!option ? (
            <KeyRound className="size-3.5 shrink-0" />
          ) : option.value === 'auto' ? (
            <Sparkles className="size-3.5 shrink-0" />
          ) : (
            <Cpu className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      {/* never over the question being typed: above the box, or below it while it sits mid-screen; it shrinks to the
          room there and scrolls */}
      <PopoverContent
        side={props.side ?? 'top'}
        align="end"
        sideOffset={6}
        collisionPadding={8}
        avoidCollisions={false}
        className={POPOVER_CLASS}
      >
        <ModelList
          choices={choices}
          selected={option?.value ?? null}
          note={
            current.unavailable && (
              <p className="border-b px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                {replaced?.model ?? current.unavailable.split(':').slice(1).join(':')} can't be used now (its key was removed or is locked),
                so this conversation uses {option ? option.model : 'no model'}.
              </p>
            )
          }
          placeholder="Search models…"
          onPick={(v) => {
            setOpen(false);
            props.onPick(v);
          }}
          onSettings={(f) => {
            setOpen(false);
            props.onSettings(f);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** On an answer: re-ask the same question with another model (it then answers the rest of the conversation). */
export function TryAnotherModel(props: {
  choices: AnswerChoices;
  current: string | null; // the conversation's model
  answeredWith?: string; // the model id that wrote this answer
  onPick: (value: string) => void;
  onSettings: (focus: ProviderId | null) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Try with another model">
              <Shuffle />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Try with another model</TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="end" sideOffset={6} collisionPadding={8} className={POPOVER_CLASS}>
        <ModelList
          choices={props.choices}
          selected={props.current}
          answeredWith={props.answeredWith}
          placeholder="Answer again with…"
          onPick={(v) => {
            setOpen(false);
            props.onPick(v);
          }}
          onSettings={(f) => {
            setOpen(false);
            props.onSettings(f);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
