// Could the page be read at all? Some pages give next to no text: still loading, behind a login, a frame Chrome keeps
// from us, or drawn as a picture (a canvas: Figma, some editors). Then the panel says so, instead of answering "This page
// doesn't say." as if the page had been read, and the backend asks before it searches the web (little_text).
import type { ExtractResult } from '@/entrypoints/extract';
import { proseChars } from '@/lib/frames';

/** empty: a menu at most. drawn: most of what you see is a picture. */
export type LittleText = 'empty' | 'drawn';

const PROSE = 80; // text outside links; less: a menu, or nothing
const LINKS = 600; // but a list of links can be the page itself (a news front page): that much text counts as content
const DRAWN = 800; // a page drawn as a picture with less text than this: only its menus and buttons

/** Characters as they count for reading: a Chinese, Japanese or Korean character says about as much as three letters. */
const weigh = (s: string): number => s.length + 2 * (s.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g)?.length ?? 0);

const linksAsText = (markdown: string): string =>
  markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[((?:[^[\]]|\[[^\]]*\])*)\]\([^)]*\)/g, '$1')
    .replace(/[#*_|>`\-\s]+/g, ' ')
    .trim();

export function littleText(page: Pick<ExtractResult, 'markdown' | 'layout'>): LittleText | null {
  const text = weigh(linksAsText(page.markdown));
  if (page.layout?.drawn && text < DRAWN) return 'drawn';
  const cjk = weigh(page.markdown) - page.markdown.length;
  return proseChars(page.markdown) + cjk < PROSE && text < LINKS ? 'empty' : null;
}

export const LITTLE_TEXT: Record<LittleText, { title: string; hint: string }> = {
  empty: {
    title: 'I found almost no text on this page',
    hint: 'It may still be loading, or need you to sign in. Read it again once you can see it, or attach a screenshot and ask about that.',
  },
  drawn: {
    title: 'This page is drawn as a picture',
    hint: 'I can read only a little of its text. Attach a screenshot and ask about that.',
  },
};
