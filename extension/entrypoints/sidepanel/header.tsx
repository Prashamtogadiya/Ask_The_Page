// The top bar: the page you're asking about, themes, where data goes, a new chat and Settings.
import { ChevronDown, KeyRound, RotateCw, SquarePen } from 'lucide-react';
import { Logo } from '@/components/logo';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { ThemeId } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { DataPopover } from './data-flows';
import { ThemePicker } from './theme-picker';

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
  let host: string;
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
            {host && (
              <div className="truncate text-xs text-muted-foreground" title={props.url}>
                {host}
              </div>
            )}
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
