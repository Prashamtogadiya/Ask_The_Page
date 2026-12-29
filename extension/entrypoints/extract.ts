// Injected on demand into the active tab (chrome.scripting.executeScript, isolated world).
// Defines window.__askthepageExtract(), which returns the page's main content as Markdown.
// Fallback chain: Defuddle → Readability + Turndown → document.body.innerText  (PROJECT_PLAN.md §11.2)
import Defuddle from 'defuddle/full'; // "full" bundle: the core bundle has no Markdown conversion
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { chatHint } from '@/lib/chat/readers';
import type { ChatHint } from '@/lib/chat/types';

export interface ExtractResult {
  url: string;
  title: string;
  markdown: string;
  method: 'defuddle' | 'readability' | 'innerText';
  truncated: boolean;
  selection: string;
  metadata: { author?: string; published?: string; site?: string; language?: string; description?: string };
  chat?: ChatHint | null; // the page looks like a conversation (lib/chat/readers.ts): the panel offers to read it as one
}

const MAX_CHARS = 300_000;
const MIN_USEFUL_CHARS = 200;

/** Single-page apps change the URL before they render the new content. Wait until the DOM has been
 *  quiet for `quietMs` (or `maxMs` passed) so we never extract the previous page's text. */
function waitForStableDom(quietMs = 400, maxMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    let timer = window.setTimeout(done, quietMs);
    const hardStop = window.setTimeout(done, maxMs);
    const obs = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(done, quietMs);
    });
    obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    function done() {
      obs.disconnect();
      window.clearTimeout(timer);
      window.clearTimeout(hardStop);
      resolve();
    }
  });
}

async function extractWhenStable(): Promise<ExtractResult> {
  await waitForStableDom();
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
  };
}

export default defineUnlistedScript(() => {
  (window as unknown as { __askthepageExtract: typeof extractWhenStable }).__askthepageExtract = extractWhenStable;
});
