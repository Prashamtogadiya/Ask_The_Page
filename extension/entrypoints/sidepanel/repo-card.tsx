// The card on a repository's page: ask about its code.
import { Code2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, glass } from '@/lib/utils';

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
          {props.refName ? ` @ ${props.refName}` : ''} on {props.host}. Read with your browser's own access (private repositories too);
          dependencies, build output and secrets are left out.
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
