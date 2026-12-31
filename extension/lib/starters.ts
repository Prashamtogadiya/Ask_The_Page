// Contextual starter questions, built from the page itself (no model call): its type and section headings.
// Shape of AI, "Suggestions": contextual suggestions "shift based on the page… a user is viewing".

const SKIP =
  /^(contents|table of contents|references|see also|external links|notes|further reading|bibliography|sources|footnotes|citations|navigation|related|comments|share|page \d+|\d+:\d{2}(:\d{2})?)$/i;

/** Section headings (##/###) worth asking about: readable length, no boilerplate sections. */
export function headingsOf(markdown: string): string[] {
  const out: string[] = [];
  for (const m of markdown.matchAll(/^#{2,3}\s+(.+?)\s*#*\s*$/gm)) {
    const h = (m[1] ?? '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`\\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const words = h.split(' ').length;
    if (h.length < 3 || h.length > 60 || words > 8 || SKIP.test(h)) continue;
    if (!out.some((x) => x.toLowerCase() === h.toLowerCase())) out.push(h);
  }
  return out;
}

export type StarterKind = 'page' | 'pdf' | 'video' | 'selection' | 'chat';

export function starters(kind: StarterKind, headings: string[] = []): string[] {
  if (kind === 'selection') return ['Explain this simply', 'Summarize this', 'What are the key points?'];
  if (kind === 'video') return ['Summarize the video', 'What are the key moments?', 'Explain it simply'];
  if (kind === 'chat') return ['What was decided?', 'Who sent the most messages?', 'Summarize the last day', 'What is still open?'];
  const base = kind === 'pdf' ? ['What is this document about?', 'Summarize the main findings'] : ['Summarize this page'];
  const fromHeadings = headings
    .filter((h) => h.length <= 28) // the question has to fit one line of the input
    .slice(0, 2)
    .map((h) => `What does it say about “${h}”?`);
  const fill = ['What are the key points?', 'Explain it simply', 'Make a table of the main facts'];
  return [...base, ...fromHeadings, ...fill].slice(0, 4);
}
