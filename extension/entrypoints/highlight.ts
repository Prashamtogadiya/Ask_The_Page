// Injected on demand. Defines window.__askthepageHighlight(quote): finds the quote in the page text,
// highlights it with the CSS Custom Highlight API (no DOM changes, so it can't break the page) and
// scrolls to it. (PROJECT_PLAN.md §11.4)
//
// Matching ignores case and ALL whitespace: the quote comes from Markdown (e.g. a table row
// "Security Prompt-injection … ≤ 10%") while the DOM has separate cells with no spaces between them.

const HIGHLIGHT_NAME = 'askthepage';
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA']);

export interface HighlightResult {
  found: boolean;
  method?: 'exact' | 'prefix' | 'suffix';
}

function canon(ch: string): string {
  // same normalization on both sides: lower-case, unify quotes/dashes
  return ch
    .toLowerCase()
    .replace(/[\u2018\u2019\u201b]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-');
}

function compact(s: string): string {
  let out = '';
  for (const ch of s) if (!/\s/.test(ch)) out += canon(ch);
  return out;
}

interface Index {
  text: string; // compacted page text
  map: Array<[Text, number]>; // for each char of `text`: its text node and offset
}

function buildIndex(): Index {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      return node.nodeValue && /\S/.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let text = '';
  const map: Index['map'] = [];
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const v = n.nodeValue ?? '';
    for (let i = 0; i < v.length; i++) {
      const ch = v[i]!;
      if (/\s/.test(ch)) continue;
      const c = canon(ch);
      text += c;
      for (let k = 0; k < c.length; k++) map.push([n, i]);
    }
  }
  return { text, map };
}

function locate(idx: Index, quote: string): { start: number; end: number; method: HighlightResult['method'] } | null {
  const q = compact(quote);
  if (q.length < 6) return null;
  const exact = idx.text.indexOf(q);
  if (exact >= 0) return { start: exact, end: exact + q.length, method: 'exact' };
  // Fallbacks: the longest prefix / suffix that still appears (quotes can differ slightly from the DOM).
  for (let len = Math.min(q.length - 1, 120); len >= 24; len -= 8) {
    const p = idx.text.indexOf(q.slice(0, len));
    if (p >= 0) return { start: p, end: p + len, method: 'prefix' };
    const s = idx.text.indexOf(q.slice(q.length - len));
    if (s >= 0) return { start: s, end: s + len, method: 'suffix' };
  }
  return null;
}

function ensureStyle(): void {
  if (document.getElementById('askthepage-highlight-style')) return;
  const style = document.createElement('style');
  style.id = 'askthepage-highlight-style';
  style.textContent = `::highlight(${HIGHLIGHT_NAME}) { background-color: #ffe066; color: inherit; }`;
  document.head.appendChild(style);
}

function highlightQuote(quote: string): HighlightResult {
  if (!('highlights' in CSS)) return { found: false };
  CSS.highlights.delete(HIGHLIGHT_NAME);
  const idx = buildIndex();
  const hit = locate(idx, quote);
  if (!hit) return { found: false };
  const [startNode, startOff] = idx.map[hit.start]!;
  const [endNode, endOff] = idx.map[hit.end - 1]!;
  const range = document.createRange();
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff + 1);
  ensureStyle();
  CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range));
  const el = startNode.parentElement;
  if (el) {
    // not awaited on purpose (newer Chrome returns a Promise here)
    void el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  return { found: true, method: hit.method };
}

export default defineUnlistedScript(() => {
  (window as unknown as { __askthepageHighlight: typeof highlightQuote }).__askthepageHighlight = highlightQuote;
});
