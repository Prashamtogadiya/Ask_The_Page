import { describe, expect, it } from 'vitest';
import { linkCitations, sourcesOf, tidyPartial } from '@/lib/citations';
import { webLabel } from '@/lib/answer-labels';

describe('linkCitations', () => {
  it('links page and web citations in every form the models emit', () => {
    expect(linkCitations('A [c3]. B [c3, c5]. C 【c7】. D [w1]. E [w1, w2]. F 【w3】.')).toBe(
      'A [c3](#cite-3). B [c3](#cite-3)[c5](#cite-5). C [c7](#cite-7). D [w1](#web-1). E [w1](#web-1)[w2](#web-2). F [w3](#web-3).',
    );
  });

  it('accepts upper-case ids', () => {
    expect(linkCitations('Use ::highlight() [C5]. See [W2].')).toBe('Use ::highlight() [c5](#cite-5). See [w2](#web-2).');
  });

  it('removes invisible characters the model inserts', () => {
    expect(linkCitations('X [\u200bc54].')).toBe('X [c54](#cite-54).');
  });

  it('leaves ordinary brackets alone', () => {
    expect(linkCitations('Use [square brackets] and [x1] or [cw].')).toBe('Use [square brackets] and [x1] or [cw].');
  });
});

describe('one passage, one source', () => {
  const cite = (n: number, quote: string, extra = {}) => ({ id: `c${n}`, chunk_no: n, heading_path: 'Chat', quote, ...extra });

  it('excerpts that quote the same passage count once, and their markers become one (9 chips for one message, once)', () => {
    const cites = [
      cite(8, 'All 4 VMs are  stopped.'),
      cite(15, 'All 4 VMs are stopped.'),
      cite(23, 'all 4 VMs are stopped.'),
      cite(30, 'Reactivated the subscription'),
    ];
    const { sources, sourceOf } = sourcesOf(cites);
    expect(sources.map((c) => c.id)).toEqual(['c8', 'c30']);
    expect(linkCitations('Down since 12:26 [c8][c15] [c23]. Then on again [c30][c15].', sourceOf)).toBe(
      'Down since 12:26 [c8](#cite-8). Then on again [c30](#cite-30)[c8](#cite-8).',
    );
    expect(linkCitations('A [c15]. B [c8].', sourceOf)).toBe('A [c8](#cite-8). B [c8](#cite-8).'); // each sentence keeps its own
  });

  it('different places stay different: two web pages, two files, or no quote at all', () => {
    const web = [1, 2].map((n) => ({ ...cite(n, 'Same words'), id: `w${n}`, kind: 'web' as const, url: `https://x.y/${n}` }));
    expect(sourcesOf(web).sources).toHaveLength(2);
    expect(sourcesOf([cite(1, ''), cite(2, '')]).sources).toHaveLength(2);
    expect(sourcesOf([cite(1, 'Same words'), web[0]!]).sources).toHaveLength(2);
    expect(linkCitations('A [c1][w1].', sourcesOf([cite(1, 'Same words'), web[0]!]).sourceOf)).toBe('A [c1](#cite-1)[w1](#web-1).');
  });
});

describe('tidyPartial (an answer still being written)', () => {
  it('holds a source marker back until it is whole', () => {
    for (const end of ['[', ' [', ' [ c', ' [ c7', ' [c7, c', ' 【', ' 【c3†L1', ' \\[c3'])
      expect(tidyPartial(`It leaves at 22:40${end}`)).toBe('It leaves at 22:40');
    expect(tidyPartial('It leaves at 22:40 [ c7 ].')).toBe('It leaves at 22:40 [ c7 ].');
  });

  it('closes bold and code that have only begun, and hides marks with nothing after them yet', () => {
    expect(tidyPartial('The path floods on the **last str')).toBe('The path floods on the **last str**');
    expect(tidyPartial('The path floods on the **')).toBe('The path floods on the');
    expect(tidyPartial('The path floods on the *')).toBe('The path floods on the ');
    expect(tidyPartial('The `rrf_me')).toBe('The `rrf_me`');
    expect(tidyPartial('The **`rrf')).toBe('The **`rrf`**');
    expect(tidyPartial('A **bold** word and `code`.')).toBe('A **bold** word and `code`.');
  });

  it('leaves code blocks, links and ordinary brackets alone', () => {
    expect(tidyPartial('```py\nx = a ** 2')).toBe('```py\nx = a ** 2');
    expect(tidyPartial('See [the docs](https://x.y)')).toBe('See [the docs](https://x.y)');
    expect(tidyPartial('Use [square')).toBe('Use [square');
  });
});

describe('where an answer comes from', () => {
  const web = { id: 'w1', chunk_no: 1, heading_path: 'T', quote: 'q', kind: 'web' as const, url: 'https://a.b/' };
  const own = { id: 'c1', chunk_no: 1, heading_path: 'T', quote: 'q' };
  const done = (route: string) => ({ route }) as never;

  it('says nothing for answers from the page', () => {
    expect(webLabel({ citations: [own], done: done('page_qa') })).toBeNull();
    expect(webLabel({ done: done('page_qa') })).toBeNull(); // also a search that failed: nothing came from the web
  });
  it('names the web however the search came about', () => {
    expect(webLabel({ citations: [web], done: done('page_qa') })).toBe('Not on this page: from the web'); // by itself
    expect(webLabel({ web: true, citations: [web], done: done('page_qa') })).toBe('Not on this page: from the web'); // approved
    expect(webLabel({ citations: [web], done: done('web') })).toBe('From the web'); // asked for
    expect(webLabel({ web: true })).toBe('From the web'); // still being written
  });
  it('and a mix, or a linked page', () => {
    expect(webLabel({ citations: [web, own], done: done('web') })).toBe('From the web and this page');
    expect(webLabel({ citations: [web], done: done('link') })).toBe('From the page you linked');
  });
});
