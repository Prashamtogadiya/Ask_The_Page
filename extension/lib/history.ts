// Conversations outlive the panel: closing it, or the browser, doesn't lose them. Each is kept in this browser's
// extension storage under its page's id, so opening the same page again shows it (the backend keeps the memory the
// answers build on, under the thread). Never kept: attached images. Gone with "Forget this page", "New chat" (that
// conversation), and signing out (all of them).
import type { Msg } from '@/entrypoints/sidepanel/components';

const PREFIX = 'conversation:';
export const MAX_CONVERSATIONS = 50; // the ones used last; extension storage holds 10 MB
const MAX_MESSAGES = 60;

export interface Conversation {
  messages: Msg[];
  thread?: string;
  model?: string; // the model picked for it
  pageOnly?: boolean;
}
type Saved = Conversation & { at: number };

/** A message as it should be found later. One that was still being written when the panel closed was stopped. */
function settled(m: Msg): Msg {
  const { images: _images, status: _s, statusUntil: _u, statusWaitingFor: _w, retryAt: _r, streaming, ...rest } = m;
  if (rest.approval?.status === 'sending') rest.approval = { ...rest.approval, status: 'pending' };
  return streaming ? { ...rest, stopped: true } : rest;
}

export async function saveConversation(id: string, c: Conversation): Promise<void> {
  if (!c.messages.length) return removeConversation(id);
  const saved: Saved = { ...c, messages: c.messages.slice(-MAX_MESSAGES).map(settled), at: Date.now() };
  await browser.storage.local.set({ [PREFIX + id]: saved });
}

export async function loadConversation(id: string): Promise<Conversation | null> {
  const saved = (await browser.storage.local.get(PREFIX + id))[PREFIX + id] as Saved | undefined;
  return Array.isArray(saved?.messages) ? saved : null;
}

export const removeConversation = (id: string): Promise<void> => browser.storage.local.remove(PREFIX + id);

/** Keeps the `keep` conversations used last (0: none). */
export async function pruneConversations(keep = MAX_CONVERSATIONS): Promise<void> {
  const all = Object.entries(await browser.storage.local.get(null)).filter(([k]) => k.startsWith(PREFIX));
  const old = all.sort(([, a], [, b]) => ((b as Saved).at ?? 0) - ((a as Saved).at ?? 0)).slice(keep);
  if (old.length) await browser.storage.local.remove(old.map(([k]) => k));
}
