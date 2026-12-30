// When is a page ready to be read? A single-page app changes the URL before it renders the new content, so reading
// at once could read the previous page. But a page that finished loading a while ago has its text already, and a
// busy one (a clock, ads, a counter) never stops changing: waiting for total silence there only wastes seconds.

/** A page that has just loaded or navigated: wait for its text to stop changing. */
export const FRESH = { quietMs: 400, maxMs: 3000 };
/** A page that has been open for a while: only a moment, for something clicked just now. */
export const SETTLED = { quietMs: 100, maxMs: 1000 };
const SETTLED_AFTER_MS = 3000;
/** How much the page's text must grow or shrink to count as "the page is changing". Text replaced by about as much
 *  text (a clock, a counter, an ad's label) doesn't, however often; a piece this big does, even in place of another. */
const REAL_CHANGE_CHARS = 200;

const NOT_TEXT = 'script,style,noscript,template,iframe,svg';

/** How much readable text a node holds (scripts and styles, which ads keep inserting, aren't text). */
function textLength(node: Node): number {
  if (node instanceof Element) {
    if (node.matches(NOT_TEXT)) return 0;
    let n = node.textContent?.length ?? 0;
    for (const el of node.querySelectorAll(NOT_TEXT)) {
      if (!el.parentElement?.closest(NOT_TEXT)) n -= el.textContent?.length ?? 0;
    }
    return n;
  }
  return node.nodeType === Node.TEXT_NODE ? (node.textContent?.length ?? 0) : 0;
}

/** One change: by how much the text grew (or shrank), and the biggest piece that came or went. */
function changeOf(m: MutationRecord): { net: number; piece: number } {
  if (m.type === 'characterData') {
    if (m.target.parentElement?.closest(NOT_TEXT)) return { net: 0, piece: 0 };
    return { net: (m.target.textContent?.length ?? 0) - (m.oldValue?.length ?? 0), piece: 0 };
  }
  let added = 0;
  let removed = 0;
  for (const node of m.addedNodes) added += textLength(node);
  for (const node of m.removedNodes) removed += textLength(node); // the old page going away: the new one is coming
  return { net: added - removed, piece: Math.max(added, removed) };
}

/** Has this page just loaded? (navigated: the panel saw its URL change, which the page itself can't tell.) */
export function waitFor(navigated: boolean): typeof FRESH {
  if (navigated || document.readyState !== 'complete') return FRESH;
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return performance.now() - (nav?.loadEventEnd ?? 0) < SETTLED_AFTER_MS ? FRESH : SETTLED;
}

/** Calls back on every real change of the page's text (see REAL_CHANGE_CHARS). Returns the function that stops it. */
function onRealChange(callback: () => void): () => void {
  let net = 0;
  const obs = new MutationObserver((records) => {
    let piece = 0;
    for (const m of records) {
      const c = changeOf(m);
      net += c.net;
      piece = Math.max(piece, c.piece);
    }
    if (Math.abs(net) < REAL_CHANGE_CHARS && piece < REAL_CHANGE_CHARS) return;
    net = 0;
    callback();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, characterDataOldValue: true });
  return () => obs.disconnect();
}

/** Resolves once the page's text has been still for quietMs, or after maxMs. */
export function waitForStableText({ quietMs, maxMs }: typeof FRESH): Promise<void> {
  return new Promise((resolve) => {
    let timer = window.setTimeout(done, quietMs);
    const hardStop = window.setTimeout(done, maxMs);
    const stop = onRealChange(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(done, quietMs);
    });
    function done() {
      stop();
      window.clearTimeout(timer);
      window.clearTimeout(hardStop);
      resolve();
    }
  });
}

/** Resolves when the page's text really changes (true), or after maxMs (false): for a page that still says "Loading…". */
export function waitForText(maxMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => done(false), maxMs);
    const stop = onRealChange(() => done(true));
    function done(changed: boolean) {
      stop();
      window.clearTimeout(timer);
      resolve(changed);
    }
  });
}
