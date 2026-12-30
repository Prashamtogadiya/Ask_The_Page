// Reading the active tab: page-type detection, permissions, extraction.
import { youtubeVideoId } from '@/lib/youtube';
import type { ExtractResult } from '@/entrypoints/extract';
import type { HighlightResult } from '@/entrypoints/highlight';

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

/** navigated: the tab's URL has just changed, so its new content may still be on the way (lib/settle.ts). */
export async function extractFromTab(tabId: number, navigated = false): Promise<ExtractResult> {
  try {
    // 1) load the extractor bundle (defines window.__askthepageExtract) 2) call it
    await browser.scripting.executeScript({ target: { tabId }, files: ['/extract.js'] });
    const [res] = await browser.scripting.executeScript({
      target: { tabId },
      // returns a Promise: Chrome waits for it (the extractor first waits for the text to stop changing)
      func: (nav: boolean) =>
        (window as unknown as { __askthepageExtract: (navigated: boolean) => Promise<unknown> }).__askthepageExtract(nav),
      args: [navigated],
    });
    if (!res?.result) throw new Error('The page returned no content');
    return res.result as ExtractResult;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/cannot access|permission|must request/i.test(msg)) throw new NeedsPermissionError(msg);
    throw e;
  }
}

export async function highlightInTab(tabId: number, quote: string): Promise<HighlightResult> {
  await browser.scripting.executeScript({ target: { tabId }, files: ['/highlight.js'] });
  const [res] = await browser.scripting.executeScript({
    target: { tabId },
    func: (q: string) =>
      (window as unknown as { __askthepageHighlight: (q: string) => unknown }).__askthepageHighlight(q),
    args: [quote],
  });
  return (res?.result as HighlightResult | undefined) ?? { found: false };
}

export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
