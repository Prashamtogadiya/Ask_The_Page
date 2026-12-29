import { describe, expect, it } from 'vitest';
import { linkCitations, tidyPartial } from '@/entrypoints/sidepanel/components';

describe('linkCitations', () => {
  it('links page and web citations in every form the models emit', () => {
    expect(linkCitations('A [c3]. B [c3, c5]. C 【c7】. D [w1]. E [w1, w2]. F 【w3】.')).toBe(
      'A [c3](#cite-3). B [c3](#cite-3)[c5](#cite-5). C [c7](#cite-7). D [w1](#web-1). E [w1](#web-1)[w2](#web-2). F [w3](#web-3).',
    );
  });

  it('accepts upper-case ids (seen in the week 5 eval)', () => {
    expect(linkCitations('Use ::highlight() [C5]. See [W2].')).toBe('Use ::highlight() [c5](#cite-5). See [w2](#web-2).');
  });

  it('removes invisible characters the model inserts', () => {
    expect(linkCitations('X [\u200bc54].')).toBe('X [c54](#cite-54).');
  });

  it('leaves ordinary brackets alone', () => {
    expect(linkCitations('Use [square brackets] and [x1] or [cw].')).toBe('Use [square brackets] and [x1] or [cw].');
  });
});

describe('tidyPartial (an answer still being written)', () => {
  it('holds a source marker back until it is whole', () => {
    for (const end of ['[', ' [', ' [ c', ' [ c7', ' [c7, c', ' 【', ' 【c3†L1', ' \\[c3']) expect(tidyPartial(`It leaves at 22:40${end}`)).toBe('It leaves at 22:40');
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
