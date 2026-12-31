// The choice before a long page is sent: index it with embeddings, or keyword search only.
import { KeyRound, RotateCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { MODEL_NAMES } from '@/lib/answer-labels';
import type { Estimate, ModelUsage, PageBody } from '@/lib/api';
import { LITTLE_TEXT, type LittleText } from '@/lib/little-text';
import { cn, glass } from '@/lib/utils';
import { fmtDuration } from './countdown';

export function IndexCard(props: {
  body: PageBody;
  estimate: Estimate;
  usage: ModelUsage[] | null;
  reindex?: boolean;
  onIndex: (embed: boolean) => void;
  onSettings?: () => void;
  little?: LittleText; // the page could hardly be read: say so before anything else
  onReadAgain?: () => void;
}) {
  const e = props.estimate;
  if (props.little && e.chunks_to_embed === 0) {
    const { title, hint } = LITTLE_TEXT[props.little];
    return (
      <Card className={cn(glass, 'gap-4 py-5')}>
        <CardHeader className="px-5">
          <CardTitle className="text-[15px]">{title}</CardTitle>
          <CardDescription>{hint}</CardDescription>
        </CardHeader>
        <CardContent className="px-5">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={props.onReadAgain}>
              <RotateCw />
              Read again
            </Button>
            <Button size="sm" variant="outline" onClick={() => props.onIndex(true)}>
              Use this page
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Nothing has been sent yet.</p>
        </CardContent>
      </Card>
    );
  }
  if (e.chunks_to_embed === 0) {
    return (
      <Card className={cn(glass, 'gap-4 py-5')}>
        <CardHeader className="px-5">
          <CardTitle className="text-[15px]">Use this page?</CardTitle>
          <CardDescription>Small page ({e.n_tokens.toLocaleString()} tokens). Nothing has been sent yet.</CardDescription>
        </CardHeader>
        <CardContent className="px-5">
          <Button size="sm" onClick={() => props.onIndex(true)}>
            Use this page
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">Free: no embedding quota needed.</p>
        </CardContent>
      </Card>
    );
  }
  const model = e.planned_model;
  const u = props.usage?.find((x) => x.model === model);
  return (
    <Card className={cn(glass, 'gap-4 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className="text-[15px]">{props.reindex ? 'Re-index this page?' : 'Index this page?'}</CardTitle>
        <CardDescription>
          Long page: {e.n_tokens.toLocaleString()} tokens → {e.n_chunks} chunks.{' '}
          {props.reindex ? 'The current version stays until you choose.' : 'Nothing has been sent yet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-5">
        <div>
          <Button size="sm" disabled={!model} onClick={() => props.onIndex(true)}>
            Index with embeddings
          </Button>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {model
              ? `Best answers · ~${fmtDuration(e.est_seconds)} · ${e.chunks_to_embed} chunks on ${MODEL_NAMES[model] ?? model}` +
                (u?.remaining != null ? ` (${u.remaining.toLocaleString()} left today)` : ' (no daily cap)')
              : e.no_embed_key
                ? 'Needs an embedding key (Gemini, Jina or OpenAI), or turn embeddings on in Settings.'
                : 'All free embedding quotas are used up today (reset: midnight Pacific ≈ 1:30 PM IST).'}
            {e.partial ? ` Only the first ${e.chunks_to_embed} chunks get embeddings.` : ''}
          </p>
          {e.no_embed_key && props.onSettings && (
            <Button size="xs" variant="link" className="h-auto px-0" onClick={props.onSettings}>
              <KeyRound />
              Add an embedding key
            </Button>
          )}
        </div>
        <div>
          <Button size="sm" variant="outline" onClick={() => props.onIndex(false)}>
            Keyword search only
          </Button>
          <p className="mt-1.5 text-xs text-muted-foreground">Free and instant · weaker when your words differ from the page's.</p>
        </div>
        {props.usage && (
          <div className="flex flex-wrap items-center gap-1.5 border-t pt-3">
            <span className="text-xs text-muted-foreground">Today</span>
            {props.usage.map((x) => {
              const n = MODEL_NAMES[x.model] ?? x.model;
              const text = x.exhausted
                ? `${n}: used up`
                : x.remaining != null
                  ? `${n}: ${x.remaining.toLocaleString()} left`
                  : `${n}: no daily cap`;
              return (
                <Badge key={x.model} variant={x.exhausted ? 'outline' : 'secondary'} className={cn(x.exhausted && 'text-muted-foreground')}>
                  {text}
                </Badge>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
