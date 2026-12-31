// Small pieces around the conversation: a banner, a notice, and the empty state with its suggestions.
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, glass } from '@/lib/utils';
import { AMBER } from './tones';

export function Banner({ children }: { children: React.ReactNode }) {
  return (
    <div
      className={cn('reading-column mt-3 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs backdrop-blur-xl', AMBER)}
    >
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
          <Button
            key={s}
            variant="outline"
            size="sm"
            className="rounded-full font-normal"
            disabled={props.disabled}
            onClick={() => props.onPick(s)}
          >
            {s}
          </Button>
        ))}
      </div>
    </div>
  );
}
