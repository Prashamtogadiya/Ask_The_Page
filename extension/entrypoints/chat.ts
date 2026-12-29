// Injected on demand (lib/chat/capture.ts) when the user asks to read a chat. Defines
// window.__askthepageChat(options), which reads the conversation in this tab, loading older messages first:
// chat apps keep only the messages near the screen in the page, so it scrolls up step by step and collects as it
// goes (de-duplicated by message id), until the start of the chat, a message cap, a time limit, or "Cancel".
// Then it scrolls back to where the user was. Nothing leaves the page here: the panel gets the result.
import { participantsOf, readerFor } from '@/lib/chat/readers';
import type { ChatCapture, ChatMessage } from '@/lib/chat/types';

export interface CaptureOptions {
  maxMessages: number;
  maxMs: number;
}

export type CaptureResult = ChatCapture | { error: 'no_chat' | 'cancelled'; message: string };

type Win = Window & { __askthepageChat?: typeof capture; __askthepageChatStop?: boolean };

/** Resolves once the page has stopped changing for `quietMs` (older messages render after a scroll). */
function settle(quietMs: number, maxMs: number): Promise<void> {
  return new Promise((resolve) => {
    let timer = window.setTimeout(done, quietMs);
    const hard = window.setTimeout(done, maxMs);
    const obs = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(done, quietMs);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    function done() {
      obs.disconnect();
      window.clearTimeout(timer);
      window.clearTimeout(hard);
      resolve();
    }
  });
}

function progress(count: number) {
  // the panel shows "Read 340 messages…" (it may be closed: nobody listening is fine)
  browser.runtime.sendMessage({ type: 'askthepage:chat-progress', count }).catch(() => undefined);
}

async function capture(opts: CaptureOptions): Promise<CaptureResult> {
  const w = window as Win;
  w.__askthepageChatStop = false;
  const reader = readerFor(document, location.href);
  if (!reader) return { error: 'no_chat', message: 'No conversation found on this page.' };
  await reader.prepare?.(document);

  // first seen in which round, at which position: messages found in a later round are older (we scroll up)
  const seen = new Map<string, { m: ChatMessage; round: number; pos: number }>();
  let round = 0;
  const collect = () =>
    reader.read(document).forEach((m, pos) => {
      if (!seen.has(m.id)) seen.set(m.id, { m, round, pos });
    });

  const box = reader.scroller?.(document) ?? null;
  let oldestReached = !box; // nothing scrolls: everything is in the page already
  let stoppedEarly = false;
  if (box) {
    const fromBottom = box.scrollHeight - box.scrollTop; // where the user was, measured from the end
    box.scrollTop = box.scrollHeight; // start from the newest
    await settle(300, 1500);
    collect();
    const start = performance.now();
    let unchanged = 0;
    for (;;) {
      if (w.__askthepageChatStop) return { error: 'cancelled', message: 'Stopped.' };
      if (seen.size >= opts.maxMessages || performance.now() - start > opts.maxMs) {
        stoppedEarly = true;
        break;
      }
      round += 1;
      const count = seen.size;
      const height = box.scrollHeight;
      box.scrollTop = 0;
      box.dispatchEvent(new Event('scroll'));
      await settle(700, 4000);
      collect();
      progress(seen.size);
      // three rounds without a new message or a taller list: the start of the chat
      unchanged = seen.size === count && box.scrollHeight === height ? unchanged + 1 : 0;
      if (unchanged >= 3) {
        oldestReached = true;
        break;
      }
    }
    box.scrollTop = Math.max(0, box.scrollHeight - fromBottom);
  } else {
    collect();
  }

  let messages = [...seen.values()].sort((a, b) => b.round - a.round || a.pos - b.pos).map((x) => x.m);
  const truncated = stoppedEarly || messages.length > opts.maxMessages;
  if (messages.length > opts.maxMessages) messages = messages.slice(-opts.maxMessages); // the newest ones
  return {
    site: reader.site,
    url: location.href,
    title: reader.title(document),
    messages,
    participants: participantsOf(messages),
    oldest_reached: oldestReached && !truncated,
    truncated,
  };
}

export default defineUnlistedScript(() => {
  (window as Win).__askthepageChat = capture;
});
