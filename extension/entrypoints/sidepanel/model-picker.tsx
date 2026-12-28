// The model picker in the chat box: which model answers this conversation (lib/models.ts has the logic).
// Always shown; its list ends with "Add a provider" (a key in Settings) and a way to the model settings.
import { Check, ChevronDown, Cpu, KeyRound, Plus, Settings2, Shuffle, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type AnswerChoices, type AnswerOption, type ConversationModel, findOption, shortModel } from '@/lib/models';
import type { ProviderId } from '@/lib/providers';
import { cn, glass } from '@/lib/utils';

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

/** "Add a Groq key", "Add an OpenAI key": the article goes by how the name sounds (vowel letters only, which is
 *  right for every provider here). */
export const addLabel = (name: string) => `Add ${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name} key`;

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
  footer: string;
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
      <CommandInput placeholder="Search models…" aria-label="Search models" />
      {props.note}
      <CommandList className="max-h-[22rem] min-h-0 flex-1">
        <CommandEmpty>No model matches.</CommandEmpty>
        {choices.auto && (
          <CommandGroup>
            <CommandItem value={choices.auto.value} keywords={['auto', 'smart', 'fast']} onSelect={props.onPick} className="items-start">
              <Check className={cn('mt-0.5 size-3.5', props.selected === choices.auto.value ? 'opacity-100' : 'opacity-0')} aria-hidden />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-1.5">
                  <Sparkles className="size-3.5 text-brand" aria-hidden />
                  Auto
                </span>
                <span className="text-xs text-muted-foreground">A fast model for simple lookups, your default for the rest</span>
              </span>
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
        {choices.addable.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Add a provider">
              {choices.addable.map((p) => (
                <CommandItem key={p.id} value={`add:${p.id}`} keywords={[p.name, 'add key']} onSelect={() => props.onSettings(p.id)} className="items-start">
                  <Plus className="mt-0.5 size-3.5" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{addLabel(p.name)}</span>
                    {p.tagline && <span className="truncate text-xs text-muted-foreground">{p.tagline}</span>}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
        <CommandSeparator />
        <CommandGroup>
          <CommandItem value="settings" keywords={['settings', 'default', 'manage']} onSelect={() => props.onSettings(null)}>
            <Settings2 className="size-3.5" />
            <span className="flex-1">Default model and keys…</span>
          </CommandItem>
        </CommandGroup>
      </CommandList>
      <p className="border-t px-3 py-1.5 text-xs text-muted-foreground">{props.footer}</p>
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
          aria-label={option ? `Model: ${option.model} (${option.providerName}). Change the model for this conversation` : 'No model can answer yet: add a key'}
          title={option ? `${option.model} · ${option.providerName}  (Ctrl+/)` : 'Add a key to choose a model'}
          className={cn(
            glass,
            'flex h-7 max-w-[11rem] min-w-0 shrink items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors',
            'hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50',
            option ? 'text-muted-foreground' : 'text-brand',
            current.unavailable && 'border-amber-400/60',
          )}
        >
          {!option ? <KeyRound className="size-3.5 shrink-0" /> : option.value === 'auto' ? <Sparkles className="size-3.5 shrink-0" /> : <Cpu className="size-3.5 shrink-0" />}
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      {/* upward, always: the list never covers the question being typed; it shrinks to the room above and scrolls */}
      <PopoverContent side="top" align="end" sideOffset={6} collisionPadding={8} avoidCollisions={false} className={POPOVER_CLASS}>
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
          footer="For this conversation only. New ones start with your default."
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
          footer="Asks this question again with the model you pick; it then answers the rest of this conversation."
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
