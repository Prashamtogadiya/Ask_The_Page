// Collecting a conversation while scrolling up: what the page shows now, joined to what was read so far.
import type { ChatMessage } from './types';

/** `now` (the messages in the page, in page order) joined to `all` (oldest first), each message once.
 *  A new message goes right before the next one already known, so it lands in its place even when the page renders
 *  it late; new ones after the last known message go after it; a view with nothing known in it is older (we scroll up). */
export function mergeMessages(all: ChatMessage[], now: ChatMessage[]): ChatMessage[] {
  const at = new Map(all.map((m, i) => [m.id, i]));
  const before = new Map<number, ChatMessage[]>(); // new messages, by the index they go in front of
  const taken = new Set<string>();
  let waiting: ChatMessage[] = [];
  let last = -1; // the last known message passed
  for (const m of now) {
    const i = at.get(m.id);
    if (i === undefined) {
      if (!taken.has(m.id)) waiting.push(m);
      taken.add(m.id);
      continue;
    }
    if (waiting.length) before.set(i, [...(before.get(i) ?? []), ...waiting]);
    waiting = [];
    last = i;
  }
  if (waiting.length) before.set(last + 1, [...waiting, ...(before.get(last + 1) ?? [])]);
  if (!before.size) return all;
  const out: ChatMessage[] = [];
  for (let i = 0; i <= all.length; i++) {
    out.push(...(before.get(i) ?? []));
    if (i < all.length) out.push(all[i]!);
  }
  return out;
}
