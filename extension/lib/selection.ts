// "Ask about selection": shared by the background worker (context menu) and the side panel.
//
// Flow: right-click selected text → "Ask AskThePage about …" → the background opens the side panel and
// stores the selection in storage.session → the panel sends it as a small page of its own
// (source_type "selection", no embeddings) and scopes the conversation to it until the user clears it.

export const MENU_ID = 'askthepage-ask-selection';
export const PENDING_KEY = 'pendingSelection';
export const MAX_SELECTION_CHARS = 100_000;
/** A pending selection older than this is ignored (e.g. the panel was opened much later). */
export const PENDING_TTL_MS = 2 * 60_000;

export interface PendingSelection {
  tabId: number;
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  at: number; // Date.now() when captured; also identifies the selection
  pasted?: boolean; // a long paste into the composer, handled like a selection
}

/** Tidy a raw selection: normalise line endings and spaces, drop blank-line runs, cap the length.
 *  Returns null when nothing readable is left. */
export function normalizeSelection(raw: string): { text: string; truncated: boolean } | null {
  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return null;
  let truncated = false;
  if (text.length > MAX_SELECTION_CHARS) {
    truncated = true;
    const cut = text.slice(0, MAX_SELECTION_CHARS);
    // end on a paragraph or sentence boundary when one is reasonably close
    const boundary = Math.max(cut.lastIndexOf('\n\n'), cut.lastIndexOf('. '));
    text = (boundary > MAX_SELECTION_CHARS * 0.9 ? cut.slice(0, boundary + 1) : cut).trim();
  }
  return { text, truncated };
}

/** Runs IN THE PAGE (serialised by chrome.scripting): no closures, no imports.
 *  window.getSelection() misses text selected inside <input>/<textarea> in Chrome, so read those directly.
 *  Password fields are never read. */
export function readSelectionInPage(): string {
  const el = document.activeElement;
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && /^(text|search|url|email|tel)$/i.test(el.type))) {
    const { selectionStart: start, selectionEnd: end } = el;
    if (start !== null && end !== null && end > start) return el.value.slice(start, end);
  }
  if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'password') return '';
  return window.getSelection()?.toString() ?? '';
}

/** Full selection from every frame of the tab (the longest wins). Falls back to the context menu's
 *  selectionText (whitespace-collapsed by Chrome) when the page can't be scripted: no site access yet,
 *  Chrome's PDF viewer, or restricted pages. */
export async function captureSelection(tabId: number, fallback: string): Promise<{ text: string; truncated: boolean } | null> {
  let best = '';
  try {
    const results = await browser.scripting.executeScript({ target: { tabId, allFrames: true }, func: readSelectionInPage });
    for (const r of results) {
      if (typeof r.result === 'string' && r.result.trim().length > best.trim().length) best = r.result;
    }
  } catch {
    // no permission / not scriptable: use the fallback below
  }
  return normalizeSelection(best.trim() ? best : fallback);
}

/** The selection is stored as its own small "page"; the URL fragment keeps it apart from the page itself. */
export function selectionPageUrl(pageUrl: string): string {
  return `${(pageUrl.split("#")[0] ?? "").slice(0, 4000)}#askthepage-selection`;
}

export const sameDocument = (a: string, b: string) => (a.split('#')[0] ?? '') === (b.split('#')[0] ?? '');

export const wordCount = (text: string) => (text.match(/\S+/g) ?? []).length;
