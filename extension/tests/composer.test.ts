import { describe, expect, it } from 'vitest';
import { matchCommands, resolveInput } from '@/lib/commands';
import { headingsOf, starters } from '@/lib/starters';

describe('slash commands', () => {
  it('matches by id or label while typing the name', () => {
    expect(matchCommands('/').length).toBe(5);
    expect(matchCommands('/su').map((c) => c.id)).toEqual(['summarize']);
    expect(matchCommands('/ke').map((c) => c.id)).toEqual(['keypoints']);
    expect(matchCommands('/web x')).toEqual([]); // a space ends the menu
    expect(matchCommands('hello')).toEqual([]);
  });

  it('turns commands into questions', () => {
    expect(resolveInput('/summarize', 'page')).toBe('Summarize this page');
    expect(resolveInput('/summarize', 'selection')).toBe('Summarize this');
    expect(resolveInput('/web  pgvector 0.8 release ', 'page')).toBe('Search the web for pgvector 0.8 release');
    expect(resolveInput('/web', 'page')).toBeNull(); // needs a query
    expect(resolveInput('/unknown thing', 'page')).toBe('/unknown thing');
    expect(resolveInput('  What is HNSW?  ', 'page')).toBe('What is HNSW?');
  });
});

describe('contextual starters', () => {
  const md = '# LLM\n## History\nx\n## **Training** cost ##\n## References\n## See also\n### [Scaling laws](https://x)\n## Page 3\n## 1:05';
  it('keeps informative headings only', () => {
    expect(headingsOf(md)).toEqual(['History', 'Training cost', 'Scaling laws']);
  });
  it('builds starters by page type', () => {
    expect(starters('page', ['History', 'Training cost'])).toEqual([
      'Summarize this page',
      'What does it say about “History”?',
      'What does it say about “Training cost”?',
      'What are the key points?',
    ]);
    expect(starters('page')).toEqual([
      'Summarize this page',
      'What are the key points?',
      'Explain it simply',
      'Make a table of the main facts',
    ]);
    expect(starters('video')[0]).toBe('Summarize the video');
    expect(starters('pdf', ['Page 1'])[0]).toBe('What is this document about?');
    expect(starters('selection')).toHaveLength(3);
  });
});
