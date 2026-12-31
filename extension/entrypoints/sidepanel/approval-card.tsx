// The approval before a web search or a link read, when the user wants to be asked.
import { ExternalLink, Globe, Search } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { Msg } from '@/lib/message';
import { hostOf } from '@/lib/safe-links';
import { cn, glass } from '@/lib/utils';

/** Human in the loop: the agent proposes a web search; nothing is sent until the user clicks Search. */
export function ApprovalCard(props: {
  approval: NonNullable<Msg['approval']>;
  onDecide?: (action: 'approve' | 'reject', query: string) => void;
}) {
  const a = props.approval;
  const [query, setQuery] = useState(a.query);
  const q = query.trim();
  const isLink = a.kind === 'fetch_link';
  if (a.status !== 'pending' && a.status !== 'sending') {
    const text =
      a.status === 'approved'
        ? isLink
          ? `Read ${hostOf(a.url)}.`
          : `Searched the web for “${a.searchedFor ?? a.query}”.`
        : a.status === 'rejected'
          ? isLink
            ? 'Link not read.'
            : 'Web search skipped.'
          : 'This offer expired (a newer question was asked).';
    return (
      <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Globe className="size-3.5" />
        {text}
      </div>
    );
  }
  const busy = a.status === 'sending' || !props.onDecide;
  if (isLink) {
    return (
      <div className={cn(glass, 'mt-3 rounded-xl p-3')}>
        <div className="flex items-center gap-2 text-sm font-medium">
          <Globe className="size-4 text-brand" />
          Read this link?
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          The page is downloaded by your local backend and answered from. Links to private or local addresses are never read.
        </p>
        <div className="mt-2 rounded-md border bg-muted/50 px-2.5 py-1.5 font-mono text-xs break-all">{a.url}</div>
        <div className="mt-2.5 flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => props.onDecide?.('approve', '')}>
            <ExternalLink />
            {a.status === 'sending' ? 'Reading…' : 'Read link'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => props.onDecide?.('reject', '')}>
            Not now
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className={cn(glass, 'mt-3 rounded-xl p-3')}>
      <div className="flex items-center gap-2 text-sm font-medium">
        <Globe className="size-4 text-brand" />
        {a.reason === 'asked' ? 'Search the web?' : 'Search the web instead?'}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Only this query is sent to the web search service. Results come from third-party sites.
      </p>
      <form
        className="mt-2.5 flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (q && !busy) props.onDecide?.('approve', q);
        }}
      >
        <Input
          value={query}
          maxLength={300}
          disabled={busy}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search query"
          className="h-8 text-sm"
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={busy || !q}>
            <Search />
            {a.status === 'sending' ? 'Searching…' : 'Search'}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => props.onDecide?.('reject', q)}>
            Not now
          </Button>
        </div>
      </form>
    </div>
  );
}
