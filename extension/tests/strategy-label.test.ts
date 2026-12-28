import { describe, expect, it } from 'vitest';
import type { DoneInfo } from '@/lib/api';
import { _strategyLabelForTests as label } from '@/entrypoints/sidepanel/components';

const done = (strategy: string, chunks = 7): DoneInfo =>
  ({ context: { strategy, chunks: Array.from({ length: chunks }, (_, i) => i), tokens: 0 }, route: 'page_qa' }) as unknown as DoneInfo;

describe('the answer footer says how the excerpts were found', () => {
  it.each([
    ['hybrid+rerank', '7 excerpts · hybrid search + rerank'],
    ['hybrid+symbols+rerank', '7 excerpts · hybrid search + symbol match + rerank'],
    ['keyword+symbols+explore', '7 excerpts · keyword search + symbol match + looked up code'],
    ['hybrid', '7 excerpts · hybrid search'],
  ])('%s', (strategy, want) => {
    expect(label(done(strategy))).toBe(want);
  });
  it('keeps the special cases', () => {
    expect(label(done('stuff'))).toBe('whole page');
    expect(label({ ...done('web'), route: 'link' } as DoneInfo)).toBe('linked page');
  });
});
