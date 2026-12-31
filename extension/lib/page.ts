// Reading the active tab: page-type detection, permissions, extraction.
import { youtubeVideoId } from '@/lib/youtube';
import type { ExtractResult } from '@/entrypoints/extract';
import type { HighlightResult } from '@/entrypoints/highlight';
import { type FrameInfo, mayHoldFrames, pickFrames, saysNothing, withFrames } from '@/lib/frames';

export type PageKind = 'normal' | 'restricted' | 'pdf' | 'youtube';

export interface ActiveTab {
  id: number;
  url: string;
  title: string;
  favIconUrl?: string;
}

const RESTRICTED_PREFIXES = ['chrome://', 'chrome-extension://', 'edge://', 'about:', 'view-source:', 'devtools://'];
const RESTRICTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com'];

export function classifyUrl(url: string): PageKind {
  if (!url || RESTRICTED_PREFIXES.some((p) => url.startsWith(p))) return 'restricted';
  try {
    const u = new URL(url);
    if (RESTRICTED_HOSTS.includes(u.hostname)) return 'restricted';
    if (u.pathname.toLowerCase().endsWith('.pdf')) return 'pdf';
    if (youtubeVideoId(url)) return 'youtube';
  } catch {
    return 'restricted';
  }
  return 'normal';
}

export async function getActiveTab(): Promise<ActiveTab | null> {
  if (import.meta.env.MODE === 'e2e') {
    // The end-to-end test opens the panel as a tab (a test can't open the real side panel) and names the page's
    // tab in the URL: ?tabId=N. Only in the e2e build; the production build doesn't contain this branch.
    const pinned = Number(new URLSearchParams(location.search).get('tabId'));
    if (pinned) {
      const t = await browser.tabs.get(pinned);
      return { id: pinned, url: t.url ?? '', title: t.title ?? '', favIconUrl: t.favIconUrl };
    }
  }
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return null;
  return { id: tab.id, url: tab.url ?? '', title: tab.title ?? '', favIconUrl: tab.favIconUrl };
}

const ALL_URLS = { origins: ['<all_urls>'] };

export const hasPageAccess = () => browser.permissions.contains(ALL_URLS);
// Must be called from a click handler (user gesture).
export const requestPageAccess = () => browser.permissions.request(ALL_URLS);

export class NeedsPermissionError extends Error {}

const FRAME_WAIT_MS = 3000; // a page with nothing else to read: its frame's content may still be loading
const FRAME_WAIT_EXTRA_MS = 1000; // a page with text of its own

/** Reads one document of the tab: the page itself, or one of its frames. */
async function extractIn(tabId: number, navigated: boolean, frameId?: number): Promise<ExtractResult | undefined> {
  const target = frameId === undefined ? { tabId } : { tabId, frameIds: [frameId] };
  // 1) load the extractor bundle (defines window.__askthepageExtract) 2) call it
  await browser.scripting.executeScript({ target, files: ['/extract.js'] });
  const [res] = await browser.scripting.executeScript({
    target,
    // returns a Promise: Chrome waits for it (the extractor first waits for the text to stop changing)
    func: (nav: boolean) =>
      (window as unknown as { __askthepageExtract: (navigated: boolean) => Promise<unknown> }).__askthepageExtract(nav),
    args: [navigated],
  });
  return res?.result as ExtractResult | undefined;
}

/** The size and amount of text of every document in the tab that Chrome lets the extension read. */
async function documentsIn(tabId: number): Promise<FrameInfo[]> {
  const all = await browser.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => ({ w: window.innerWidth, h: window.innerHeight, chars: (document.body?.innerText ?? '').trim().length }),
  });
  return all.flatMap((r) => (r.result ? [{ frameId: r.frameId, ...r.result }] : []));
}

/** The page plus its big frames, for pages whose content is in one (a Claude artifact…): see lib/frames.ts. */
async function readFrames(tabId: number, navigated: boolean, top: ExtractResult): Promise<ExtractResult> {
  const until = Date.now() + (saysNothing(top) ? FRAME_WAIT_MS : FRAME_WAIT_EXTRA_MS);
  let docs = await documentsIn(tabId);
  while (pickFrames(docs).loading && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    docs = await documentsIn(tabId);
  }
  // Opening the panel lets it read the page, but not a frame from another site: that takes the "Allow" of the panel
  if (docs.length === 1 && top.layout?.bigFrame && saysNothing(top) && !(await hasPageAccess())) {
    throw new NeedsPermissionError('The content is in a frame from another site');
  }
  const read = await Promise.all(
    pickFrames(docs).picked.map((f) => extractIn(tabId, navigated, f.frameId).catch(() => undefined)), // gone meanwhile
  );
  return withFrames(
    top,
    read.filter((r) => r !== undefined),
  );
}

/** navigated: the tab's URL has just changed, so its new content may still be on the way (lib/settle.ts). */
export async function extractFromTab(tabId: number, navigated = false): Promise<ExtractResult> {
  try {
    const top = await extractIn(tabId, navigated);
    if (!top) throw new Error('The page returned no content');
    if (top.chat || !mayHoldFrames(top)) return top;
    try {
      return await readFrames(tabId, navigated, top);
    } catch (e) {
      if (e instanceof NeedsPermissionError) throw e;
      console.warn("[AskThePage] reading the page's frames failed", e);
      return top;
    }
  } catch (e) {
    if (e instanceof NeedsPermissionError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    if (/cannot access|permission|must request/i.test(msg)) throw new NeedsPermissionError(msg);
    throw e;
  }
}

async function highlightIn(tabId: number, quote: string, frameId?: number): Promise<HighlightResult> {
  const target = frameId === undefined ? { tabId } : { tabId, frameIds: [frameId] };
  await browser.scripting.executeScript({ target, files: ['/highlight.js'] });
  const [res] = await browser.scripting.executeScript({
    target,
    func: (q: string) => (window as unknown as { __askthepageHighlight: (q: string) => unknown }).__askthepageHighlight(q),
    args: [quote],
  });
  return (res?.result as HighlightResult | undefined) ?? { found: false };
}

let marked: { tabId: number; frameId: number } | null = null; // the frame holding the last highlight, if it was a frame

export async function highlightInTab(tabId: number, quote: string): Promise<HighlightResult> {
  if (marked?.tabId === tabId) await highlightIn(tabId, '', marked.frameId).catch(() => undefined); // clears it
  marked = null;
  const top = await highlightIn(tabId, quote);
  if (top.found) return top;
  const { picked } = pickFrames(await documentsIn(tabId).catch(() => []));
  for (const { frameId } of picked) {
    const r = await highlightIn(tabId, quote, frameId).catch(() => ({ found: false }) as HighlightResult);
    if (r.found) {
      marked = { tabId, frameId };
      return r;
    }
  }
  return top;
}

export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
