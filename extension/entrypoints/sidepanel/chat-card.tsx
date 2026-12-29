// "Read this chat" (Phase C): shown on a conversation instead of reading the page straight away. A chat is
// private, so nothing is read or sent until the user asks; then the capture scrolls up for older messages.
import { Loader2, Mail, MessagesSquare, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { CHAT_LIMITS } from '@/lib/chat/capture';
import type { ChatCapture, ChatHint, ChatSite } from '@/lib/chat/types';
import { cn, glass } from '@/lib/utils';

export const SITE_NAMES: Record<ChatSite, string> = {
  whatsapp: 'WhatsApp chat',
  slack: 'Slack conversation',
  telegram: 'Telegram chat',
  gmail: 'Email thread',
  generic: 'Conversation',
};

export interface ChatRun {
  busy: boolean;
  count: number; // messages read so far
  capture?: ChatCapture;
  step?: string; // after reading: "Sending it to your backend…"
  error?: string;
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** "Dec 1, 2026 – Dec 29, 2026", from the messages that have a time. */
export function dateRange(c: ChatCapture): string | null {
  const times = c.messages.flatMap((m) => (m.time ? [m.time] : [])).sort();
  if (!times.length) return null;
  const [a, b] = [day(times[0]!), day(times[times.length - 1]!)];
  return a === b ? a : `${a} – ${b}`;
}

export function ChatCard(props: { hint: ChatHint; run: ChatRun | null; onRead: () => void; onCancel?: () => void }) {
  const { hint, run } = props;
  const c = run?.capture;
  const Icon = hint.site === 'gmail' ? Mail : MessagesSquare;
  return (
    <Card className={cn(glass, 'gap-3 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className="flex items-center gap-2 text-[15px]">
          <Icon className="size-4" />
          {SITE_NAMES[hint.site]}: <span className="truncate">{hint.title}</span>
        </CardTitle>
        <CardDescription>
          {hint.site === 'gmail'
            ? `${hint.visible} email${hint.visible === 1 ? '' : 's'} in this thread.`
            : `${hint.visible} message${hint.visible === 1 ? '' : 's'} showing; older ones load as it scrolls up.`}{' '}
          This is a private conversation: nothing is read or sent until you ask, and then only to your backend.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-5">
        {run?.busy ? (
          <>
            <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
              <Loader2 className="size-3.5 animate-spin" />
              {run.step ?? (
                <>
                  Reading… {run.count.toLocaleString()} message{run.count === 1 ? '' : 's'} so far
                  {hint.site === 'gmail' ? '' : ' (scrolling up for older ones)'}
                </>
              )}
            </p>
            {props.onCancel && !run.step && (
              <Button size="xs" variant="ghost" className="self-start" onClick={props.onCancel}>
                Cancel
              </Button>
            )}
          </>
        ) : c ? (
          <div className="flex flex-col gap-1.5 text-xs" role="status">
            <p>
              <span className="font-medium">{c.messages.length.toLocaleString()} messages</span> from{' '}
              <span className="font-medium">
                {c.participants.length} {c.participants.length === 1 ? 'person' : 'people'}
              </span>
              {dateRange(c) ? ` · ${dateRange(c)}` : ''}
            </p>
            <p className="flex flex-wrap items-center gap-1 text-muted-foreground">
              <Users className="size-3.5" />
              {c.participants.slice(0, 8).join(', ')}
              {c.participants.length > 8 ? ` and ${c.participants.length - 8} more` : ''}
            </p>
            <p className="text-muted-foreground">
              {c.oldest_reached
                ? 'From the start of the conversation.'
                : c.truncated
                  ? `The newest ${c.messages.length.toLocaleString()} (stopped at the limit of ${CHAT_LIMITS.maxMessages.toLocaleString()} messages or ${CHAT_LIMITS.maxMs / 1000} s).`
                  : 'What the page had loaded.'}
            </p>
          </div>
        ) : (
          <>
            <Button size="sm" className="self-start" onClick={props.onRead}>
              <Icon />
              Read this {hint.site === 'gmail' ? 'thread' : 'chat'}
            </Button>
            <p className="text-xs text-muted-foreground">
              {hint.site === 'gmail'
                ? 'Opens every email in the thread and reads them.'
                : `Scrolls up for older messages: up to ${CHAT_LIMITS.maxMessages.toLocaleString()} messages or ${CHAT_LIMITS.maxMs / 1000} seconds, then back to where you were.`}
            </p>
          </>
        )}
        {run?.error && (
          <p role="alert" className="text-xs text-destructive">
            {run.error}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
