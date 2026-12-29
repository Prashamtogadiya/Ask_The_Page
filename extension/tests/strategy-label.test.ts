import { describe, expect, it } from 'vitest';
import type { DoneInfo } from '@/lib/api';
import { _modelLabelForTests as modelLabel, _strategyLabelForTests as label } from '@/entrypoints/sidepanel/components';

const done = (strategy: string, chunks = 7): DoneInfo =>
  ({ context: { strategy, chunks: Array.from({ length: chunks }, (_, i) => i), tokens: 0 }, route: 'page_qa' }) as unknown as DoneInfo;

describe('the answer footer says how the excerpts were found', () => {
  it.each([
    ['hybrid+rerank', '7 excerpts · hybrid search + rerank'],
    ['hybrid+symbols+rerank', '7 excerpts · hybrid search + symbol match + rerank'],
    ['keyword+symbols+explore', '7 excerpts · keyword search + symbol match + looked up code'],
    ['hybrid', '7 excerpts · hybrid search'],
    ['hybrid+rerank+records', '7 excerpts · hybrid search + rerank + conversation records'],
  ])('%s', (strategy, want) => {
    expect(label(done(strategy))).toBe(want);
  });
  it('keeps the special cases', () => {
    expect(label(done('stuff'))).toBe('whole page');
    expect(label({ ...done('web'), route: 'link' } as DoneInfo)).toBe('linked page');
  });
});

describe('the answer footer names the model that wrote it', () => {
  const base = done('hybrid');
  it('the model, short', () => expect(modelLabel({ ...base, model: 'openai/gpt-oss-120b' })).toBe(' · gpt-oss-120b'));
  it('Auto says why', () =>
    expect(modelLabel({ ...base, model: 'openai/gpt-oss-20b', auto: { tier: 'fast', reason: 'a simple lookup' } })).toBe(
      ' · gpt-oss-20b (Auto: a simple lookup)',
    ));
  it('a backup says so, whatever its name (no guessing from "gemini")', () => {
    expect(modelLabel({ ...base, model: 'gemini-3.8-flash', backup: false })).toBe(' · gemini-3.8-flash'); // picked on purpose
    expect(modelLabel({ ...base, model: 'gemini-3.5-flash-lite', backup: true })).toContain('(backup: your model hit its limit');
  });
});
