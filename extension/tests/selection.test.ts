import { describe, expect, it } from 'vitest';
import {
  MAX_SELECTION_CHARS,
  normalizeSelection,
  readSelectionInPage,
  sameDocument,
  selectionPageUrl,
  wordCount,
} from '@/lib/selection';

describe('normalizeSelection', () => {
  it('tidies whitespace but keeps paragraphs', () => {
    expect(normalizeSelection('  Line one\u00a0here  \r\n\r\n\r\n\r\nLine\u200b two \t\n')).toEqual({
      text: 'Line one here\n\nLine two',
      truncated: false,
    });
  });

  it('returns null for nothing readable', () => {
    expect(normalizeSelection('')).toBeNull();
    expect(normalizeSelection(' \n\t\u200b\u00a0 ')).toBeNull();
  });

  it('caps very long selections, ending on a sentence when one is close', () => {
    const sentence = 'This is one sentence of text. ';
    const r = normalizeSelection(sentence.repeat(Math.ceil((MAX_SELECTION_CHARS * 1.5) / sentence.length)))!;
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(MAX_SELECTION_CHARS);
    expect(r.text.length).toBeGreaterThan(MAX_SELECTION_CHARS * 0.9);
    expect(r.text.endsWith('.')).toBe(true);
  });

  it('caps text without any boundary at the limit', () => {
    const r = normalizeSelection('x'.repeat(MAX_SELECTION_CHARS + 50))!;
    expect(r).toEqual({ text: 'x'.repeat(MAX_SELECTION_CHARS), truncated: true });
  });
});

describe('readSelectionInPage', () => {
  it('reads a normal DOM selection', () => {
    document.body.innerHTML = '<p id="p">The war ended on 16 December 1971.</p>';
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('p')!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(readSelectionInPage()).toBe('The war ended on 16 December 1971.');
  });

  it('reads text selected inside a textarea (missed by getSelection in Chrome)', () => {
    document.body.innerHTML = '<textarea id="t">alpha beta gamma</textarea>';
    const t = document.getElementById('t') as HTMLTextAreaElement;
    t.focus();
    t.setSelectionRange(6, 10);
    expect(readSelectionInPage()).toBe('beta');
  });

  it('never reads a password field', () => {
    document.body.innerHTML = '<input id="pw" type="password" value="hunter2-secret">';
    const pw = document.getElementById('pw') as HTMLInputElement;
    pw.focus();
    window.getSelection()!.removeAllRanges();
    expect(readSelectionInPage()).toBe('');
  });
});

describe('selection urls', () => {
  it('keeps the selection apart from the page and ignores #fragments when comparing', () => {
    expect(selectionPageUrl('https://a.com/x?q=1#sec')).toBe('https://a.com/x?q=1#askthepage-selection');
    expect(selectionPageUrl(`https://a.com/${'p'.repeat(5000)}`).length).toBeLessThanOrEqual(4096);
    expect(sameDocument('https://a.com/x#one', 'https://a.com/x#two')).toBe(true);
    expect(sameDocument('https://a.com/x', 'https://a.com/y')).toBe(false);
  });

  it('counts words', () => {
    expect(wordCount('  one two\nthree ')).toBe(3);
    expect(wordCount('')).toBe(0);
  });
});
