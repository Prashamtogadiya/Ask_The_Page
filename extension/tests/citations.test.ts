import { describe, expect, it } from 'vitest';
import { linkCitations } from '@/entrypoints/sidepanel/components';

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
