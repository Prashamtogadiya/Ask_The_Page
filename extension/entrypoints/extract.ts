// Injected on demand into the active tab (chrome.scripting.executeScript, isolated world).
// Defines window.__askthepageExtract(), which returns the page's main content as Markdown.
// Fallback chain: Defuddle → Readability + Turndown → document.body.innerText  (PROJECT_PLAN.md §11.2)
import Defuddle from 'defuddle/full'; // "full" bundle: the core bundle has no Markdown conversion
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { chatHint } from '@/lib/chat/readers';
import type { ChatHint } from '@/lib/chat/types';
import { type Layout, MIN_SHARE, share } from '@/lib/frames';
import { FRESH, waitFor, waitForStableText, waitForText } from '@/lib/settle';

export interface ExtractResult {
  url: string;
  title: string;
  markdown: string;
  method: 'defuddle' | 'readability' | 'innerText';
  truncated: boolean;
  selection: string;
  metadata: { author?: string; published?: string; site?: string; language?: string; description?: string };
  chat?: ChatHint | null; // the page looks like a conversation (lib/chat/readers.ts): the panel offers to read it as one
  layout?: Layout; // whether the content may be in a frame of the page (lib/frames.ts)
}

const MAX_CHARS = 300_000;
const MIN_USEFUL_CHARS = 200;
const EMPTY_CHARS = 80; // less than this: a page still loading, not a short page
const LATE_TEXT_MS = 2500;

/** Reads the page once its text is still (lib/settle.ts). navigated: the panel has just seen its URL change. */
async function extractWhenStable(navigated = false): Promise<ExtractResult> {
  const wait = waitFor(navigated);
  await waitForStableText(wait);
  const result = extractPage();
  const chars = result.markdown.trim().length;
  if (result.chat || chars >= MIN_USEFUL_CHARS) return result;
  // almost nothing to read. A page open for a while: it may be changing just now, so give it the full wait. A new one
  // with next to no text ("Loading…"): its content is probably still being fetched, so wait for it to arrive.
  if (wait === FRESH && (chars >= EMPTY_CHARS || !(await waitForText(LATE_TEXT_MS)))) return result;
  await waitForStableText(FRESH);
  return extractPage();
}

function chatHintHere(): ChatHint | null {
  try {
    return chatHint(document, location.href);
  } catch (e) {
    console.warn('[AskThePage] chat detection failed', e);
    return null;
  }
}

function layoutHere(): Layout {
  const view = { w: window.innerWidth, h: window.innerHeight };
  const bigFrame = [...document.querySelectorAll('iframe, frame')].some((f) => {
    const r = f.getBoundingClientRect();
    return share({ w: r.width, h: r.height }, view) >= MIN_SHARE;
  });
  // what's on top in the middle and halfway to each corner (a canvas behind the text, as decoration, isn't)
  const spots = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]] as const;
  const canvases = spots.filter(([x, y]) => document.elementFromPoint(x * view.w, y * view.h) instanceof HTMLCanvasElement);
  return { bigFrame, scrolls: (document.scrollingElement?.scrollHeight ?? 0) > view.h + 50, drawn: canvases.length >= 3 };
}

function extractPage(): ExtractResult {
  const chat = chatHintHere();
  const selection = (window.getSelection()?.toString() ?? '').trim().slice(0, 20_000);
  let markdown = '';
  let method: ExtractResult['method'] = 'defuddle';
  const metadata: ExtractResult['metadata'] = {};
  let title = '';

  try {
    const r = new Defuddle(document, { markdown: true, url: location.href }).parse();
    markdown = r.content ?? '';
    title = r.title;
    Object.assign(metadata, {
      author: r.author || undefined,
      published: r.published || undefined,
      site: r.site || undefined,
      language: r.language || undefined,
      description: r.description || undefined,
    });
  } catch (e) {
    console.warn('[AskThePage] Defuddle failed', e);
  }

  if (markdown.trim().length < MIN_USEFUL_CHARS) {
    try {
      const article = new Readability(document.cloneNode(true) as Document).parse();
      if (article?.content) {
        const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
        markdown = td.turndown(article.content);
        method = 'readability';
        title ||= article.title ?? '';
      }
    } catch (e) {
      console.warn('[AskThePage] Readability failed', e);
    }
  }

  if (markdown.trim().length < MIN_USEFUL_CHARS) {
    markdown = document.body?.innerText ?? '';
    method = 'innerText';
  }

  const truncated = markdown.length > MAX_CHARS;
  return {
    url: location.href,
    title: title || document.title,
    markdown: truncated ? markdown.slice(0, MAX_CHARS) : markdown,
    method,
    truncated,
    selection,
    metadata,
    chat,
    layout: layoutHere(),
  };
}

export default defineUnlistedScript(() => {
  (window as unknown as { __askthepageExtract: typeof extractWhenStable }).__askthepageExtract = extractWhenStable;
});
