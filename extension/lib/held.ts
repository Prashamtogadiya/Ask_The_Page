// A question sent before the page can answer it (still being read, or waiting for the user's choice). The box is never
// locked: the question shows in the chat with a reply saying what to do, and is asked by itself once the page is
// ready. Nothing is sent before that.
import type { Estimate } from '@/lib/api';
import type { LittleText } from '@/lib/little-text';

/** What the reply depends on (the panel's PageState has all of these). */
export type Waiting =
  | { kind: 'idle' | 'loading' | 'ready' | 'restricted' | 'needs_permission' | 'needs_file_access' }
  | { kind: 'error'; keyProvider?: unknown }
  | {
      kind: 'needs_index';
      estimate: Pick<Estimate, 'chunks_to_embed' | 'planned_model'>;
      reindex: boolean;
      extra?: { little?: LittleText };
    }
  | { kind: 'chat'; hint: { site: string } };

const THEN = "I'll answer your question right away.";
const GO_ON = "I'll carry on with your question."; // more may be needed after it (the page still has to be read)

/** The reply under a held question (Markdown). The buttons it names are in the card right below it. */
export function heldReply(page: Waiting, run?: { reading?: boolean; selection?: 'loading' | 'error' }): string {
  if (run?.selection === 'loading') return "I'm preparing the text. I'll answer as soon as it's ready.";
  if (run?.selection === 'error')
    return "I couldn't prepare that text. Press **Try again** next to it, or remove it to ask about the whole page.";
  switch (page.kind) {
    case 'needs_index': {
      if (page.reindex) return `This page is waiting for your choice. Pick one below and ${THEN}`;
      if (page.extra?.little && page.estimate.chunks_to_embed === 0)
        return `I found almost no text on this page, so I probably can't answer from it. Press **Read again** below once you can see its content, or **Use this page** to ask anyway.`;
      const why = "I haven't read this page yet, so I can't answer.";
      if (page.estimate.chunks_to_embed === 0) return `${why} Press **Use this page** below and ${THEN}`;
      if (!page.estimate.planned_model) return `${why} Press **Keyword search only** below and ${THEN}`;
      return `${why} Press **Index with embeddings** (best answers) or **Keyword search only** (instant) below, and ${THEN}`;
    }
    case 'chat': {
      if (run?.reading) return "I'm reading the conversation. I'll answer as soon as it's ready.";
      const thread = page.hint.site === 'gmail';
      return `This is a private ${thread ? 'email thread' : 'chat'}, so I haven't read it. Press **Read this ${thread ? 'thread' : 'chat'}** below and ${THEN}`;
    }
    case 'needs_permission':
      return `I need Chrome's permission to read pages first. Press **Allow reading pages** below and ${GO_ON}`;
    case 'needs_file_access':
      return `Chrome needs one setting before I can read files on your computer. Follow the steps below, press **Try again**, and ${GO_ON}`;
    case 'restricted':
      return "I can't read this page: Chrome doesn't let extensions read its own pages or the Web Store. Open another page, and your question will be back in the box.";
    case 'error':
      return page.keyProvider === undefined
        ? `I couldn't read this page, so I can't answer yet. Press **Try again** below and ${GO_ON}`
        : "I can't use this page until the key problem below is fixed. Press **Fix in Settings**.";
    default:
      return "I'm getting this page ready. I'll answer as soon as it's done.";
  }
}

/** The empty box's text while the page can't answer yet. */
export function waitingPlaceholder(page: Waiting): string {
  switch (page.kind) {
    case 'loading':
      return 'Reading the page… you can already type';
    case 'needs_index':
    case 'needs_permission':
    case 'needs_file_access':
      return 'Choose above, or type your question…';
    case 'chat':
      return 'Read the chat first, or type your question…';
    case 'idle': // a moment, until the panel knows the tab
      return 'Ask about this page…';
    default:
      return 'Type your question…';
  }
}
