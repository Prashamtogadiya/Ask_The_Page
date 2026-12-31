// Citations in an answer: from the markers a model writes to links the panel can show.
import type { Citation } from './api';

/** Normalize citation markers into links. Handles [c3], [c3, c5], 【c3】, 【c3†L1-L4】, ［c3］ and \[c3\],
 *  after removing invisible characters (the model really emitted "[\u200bc54]"). */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
const CITE =
  /\\?[[\u3010\uff3b]\s*([cw]\d+(?:\u2020[^\]\u3011\uff3d]*)?(?:\s*[,;]\s*[cw]\d+(?:\u2020[^\]\u3011\uff3d]*)?)*)\s*\\?[\]\u3011\uff3d]/gi; // models also write [C5]

export function linkCitations(text: string, sourceOf: (id: string) => string = (id) => id): string {
  return text
    .replace(INVISIBLE, '')
    .replace(CITE, (_m, inner: string) =>
      [...inner.matchAll(/([cw])(\d+)/gi)]
        .map((x) => sourceOf(`${x[1]!.toLowerCase()}${x[2]}`))
        .map((id) => `[${id}](#${id[0] === 'w' ? 'web' : 'cite'}-${id.slice(1)})`)
        .join(''),
    )
    .replace(CHIPS, (run) => [...new Set(run.match(CHIP))].join('')); // the same source twice in a row: once
}

const CHIP = /\[[cw]\d+\]\(#(?:cite|web)-\d+\)/g;
const CHIPS = new RegExp(`(?:${CHIP.source}[ \\t]*){2,}(?<![ \\t])`, 'g');

/** The sources as the reader counts them: excerpts that quote the same passage are one (parts of a page can overlap,
 *  and a model then cites them all). → the sources, and for any cited excerpt's id the one that stands for it. */
export function sourcesOf(cites: Citation[]): { sources: Citation[]; sourceOf: (id: string) => string } {
  const first = new Map<string, Citation>();
  const stands = new Map<string, string>();
  for (const c of cites) {
    const quote = c.quote.replace(/\s+/g, ' ').trim().toLowerCase();
    const key = quote ? `${c.kind ?? ''}\n${c.url ?? ''}\n${quote}` : c.id;
    if (!first.has(key)) first.set(key, c);
    stands.set(c.id.toLowerCase(), first.get(key)!.id.toLowerCase());
  }
  return { sources: [...first.values()], sourceOf: (id) => stands.get(id) ?? id };
}

/** An answer that is still being written ends anywhere: "… at 22:40 [ c7", "the **last str". What isn't finished yet
 *  is held back (a source marker) or closed (bold, code), so no raw symbols flash up. Finished answers never come here. */
export function tidyPartial(text: string): string {
  let t = text.replace(INVISIBLE, '').replace(/\s*\\?[[\u3010\uff3b]\s*(?:[cw](?:\d[^\]\u3011\uff3d\n]{0,40})?)?$/i, '');
  if ((t.match(/^\s*```/gm)?.length ?? 0) % 2) return t; // inside a code block: everything is literal
  const start = t.lastIndexOf('\n\n') + 1; // bold and code never reach across paragraphs
  for (const mark of ['`', '**']) {
    const last = t.slice(start);
    if ((last.split(mark).length - 1) % 2 === 0) continue;
    const open = t.lastIndexOf(mark);
    t = t.slice(open + mark.length).trim() ? t.trimEnd() + mark : t.slice(0, open).trimEnd();
  }
  return t.replace(/(^|[^*])\*$/, '$1'); // half of a "**"
}

export function plainAnswer(text: string): string {
  return text
    .replace(INVISIBLE, '')
    .replace(CITE, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}
