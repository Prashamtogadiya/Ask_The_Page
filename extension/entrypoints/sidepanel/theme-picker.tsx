// The background: which theme, how much of it shows while you read, and its animation switch.
import { Check, Palette } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { ReadingLevel } from '@/lib/scenes/engine';
import { type ThemeId, themeMeta, THEMES, useBackgroundMotion, useReadingLevel } from '@/lib/theme';
import { cn } from '@/lib/utils';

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
export function ThemePicker(props: { theme: ThemeId; onTheme: (id: ThemeId, from?: { x: number; y: number }) => void }) {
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
            <span
              className="relative grid size-8 shrink-0 place-items-center overflow-hidden rounded-md border"
              style={{ background: t.swatch[0] }}
            >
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
