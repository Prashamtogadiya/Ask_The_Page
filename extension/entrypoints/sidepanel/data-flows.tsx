// "Where your data goes": what each job sends to which provider.
import { Shield, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { PROVIDER_NAMES } from '@/lib/answer-labels';

/** What each job sends to its provider, in plain words. */
const JOB_FLOWS: Record<string, string> = {
  answer: 'Answers: up to ~3,000 tokens of excerpts, your question and recent chat.',
  helper: 'Short jobs: follow-up rewording, answer checks, scanning pages for hidden instructions.',
  vision: 'Images you attach, with a few excerpts.',
  fallback: 'Backup answers when your answer model is at its limit.',
  embed: 'Page chunks when you index with embeddings, and your questions about them.',
  rerank: 'Excerpts of long pages, with your question, to put the best first.',
  web: 'Web-search queries (written from your question), when you ask or the page has no answer.',
};

/** "Where your data goes", from the model each job uses ("groq:openai/gpt-oss-120b"); jobs whose provider is
 *  unknown (the backend's own defaults) are listed as such. */
export function dataFlows(models: Record<string, string | undefined>, mode: 'self' | 'cloud' = 'self'): [string, string][] {
  const byProvider = new Map<string, string[]>();
  for (const [job, text] of Object.entries(JOB_FLOWS)) {
    const value = models[job];
    if (value === 'off') continue;
    const who = value
      ? (PROVIDER_NAMES[value.split(':')[0] ?? ''] ?? value.split(':')[0]!)
      : mode === 'cloud'
        ? "AskThePage Cloud's providers (free questions)"
        : 'Your backend’s own keys';
    byProvider.set(who, [...(byProvider.get(who) ?? []), text]);
  }
  return [
    ...[...byProvider.entries()].map(([who, texts]) => [who, texts.join(' ')] as [string, string]),
    ['Linked sites', 'Links you ask about; never private or local addresses.'],
    ['Langfuse', 'Quality traces, if your backend has Langfuse keys. Emails, card and phone numbers and keys are masked first.'],
    mode === 'cloud'
      ? [
          'AskThePage Cloud',
          'Pages you used and conversation memory, until you forget them or delete your data. Your own keys pass through for each request and are never stored.',
        ]
      : ['Your database', 'Pages you indexed and conversation memory, until you forget them.'],
    ['This browser', 'Your last 50 conversations (without attached images), so they are here when you open the panel again.'],
  ];
}

const DATA_FLOWS = dataFlows({});

/** Where data goes, in plain words, plus a way to delete what's stored for the open page. */
export function DataPopover(props: { onForget?: () => void; flows?: [string, string][] }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <Popover onOpenChange={() => setConfirm(false)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Where your data goes">
              <Shield />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Where your data goes</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="border-b px-4 py-3">
          <div className="text-sm font-semibold">Where your data goes</div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Nothing is sent until you choose to use a page, a selection, a search or a link. Your keys go only to your own backend, which
            passes each to its provider.
          </p>
        </div>
        <ul className="flex flex-col gap-2 px-4 py-3">
          {(props.flows ?? DATA_FLOWS).map(([who, what]) => (
            <li key={who} className="text-xs leading-snug">
              <span className="font-medium">{who}</span>
              <span className="text-muted-foreground"> · {what}</span>
            </li>
          ))}
        </ul>
        {props.onForget && (
          <div className="border-t px-4 py-3">
            {confirm ? (
              <div className="flex items-center gap-2">
                <span className="flex-1 text-xs">Delete this page and its conversation from the server?</span>
                <Button size="xs" variant="destructive" onClick={props.onForget}>
                  Delete
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setConfirm(false)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button size="sm" variant="outline" onClick={() => setConfirm(true)}>
                <Trash2 />
                Forget this page
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
