import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractResult } from '@/entrypoints/extract';
import { type FrameInfo, mayHoldFrames, pickFrames, proseChars, withFrames } from '@/lib/frames';
import { extractFromTab, highlightInTab, NeedsPermissionError } from '@/lib/page';

const MENU =
  '# Navigation\n\n- [New](https://claude.ai/new)\n- [Projects](https://claude.ai/projects)\n- [My chat [draft]](https://claude.ai/chat/1)';
const ARTIFACT = 'GraphRAG joins vector search with a knowledge graph in Neo4j. '.repeat(20).trim();
const ARTICLE = 'An article with plenty of text of its own to read. '.repeat(30).trim();

const doc = (markdown: string, over: Partial<ExtractResult> = {}): ExtractResult => ({
  url: 'https://claude.ai/artifact/1',
  title: 'Graph RAG on Neo4j',
  markdown,
  method: 'defuddle',
  truncated: false,
  selection: '',
  metadata: {},
  chat: null,
  layout: { bigFrame: true, scrolls: false },
  ...over,
});
const frame = (frameId: number, w: number, h: number, chars: number): FrameInfo => ({ frameId, w, h, chars });
const PAGE = frame(0, 1000, 800, 100);

describe('which pages and frames', () => {
  it('a menu is no prose', () => {
    expect(proseChars(MENU)).toBeLessThan(20);
    expect(proseChars('See [the docs](https://x.y) for more.')).toBe('See for more.'.length);
  });

  it('looks into frames when the page says nothing, is short, or is an app around a big frame', () => {
    expect(mayHoldFrames(doc(MENU))).toBe(true);
    expect(mayHoldFrames(doc(MENU, { layout: { bigFrame: false, scrolls: true } }))).toBe(true); // a frame it can't see
    expect(mayHoldFrames(doc(ARTICLE))).toBe(true); // a Claude chat with its artifact open beside it
  });

  it('never for an article, with or without a big frame in it', () => {
    expect(mayHoldFrames(doc(ARTICLE, { layout: { bigFrame: true, scrolls: true } }))).toBe(false);
    expect(mayHoldFrames(doc(ARTICLE, { layout: { bigFrame: false, scrolls: false } }))).toBe(false);
    expect(mayHoldFrames(doc(ARTICLE, { layout: undefined }))).toBe(false);
  });

  it('takes big frames with text, most text first; not ads, hidden or tall narrow ones', () => {
    const all = [
      PAGE,
      frame(1, 300, 250, 900),
      frame(2, 0, 0, 5000),
      frame(3, 160, 9000, 5000),
      frame(4, 700, 700, 300),
      frame(5, 700, 700, 4000),
    ];
    expect(pickFrames(all).picked.map((f) => f.frameId)).toEqual([5, 4]);
  });

  it('a big frame without text yet is loading; not once another one has text', () => {
    expect(pickFrames([PAGE, frame(1, 800, 800, 0)])).toEqual({ picked: [], loading: true });
    expect(pickFrames([PAGE, frame(1, 800, 800, 0), frame(2, 800, 800, 900)]).loading).toBe(false);
    expect(pickFrames([PAGE, frame(1, 300, 250, 0)]).loading).toBe(false);
  });
});

describe('putting it together', () => {
  it('drops the menu around the content', () => {
    const r = withFrames(doc(MENU, { method: 'readability', metadata: { site: 'Claude', description: 'Claude is…' } }), [doc(ARTIFACT)]);
    expect(r.markdown).toBe(ARTIFACT);
    expect(r).toMatchObject({ title: 'Graph RAG on Neo4j', url: 'https://claude.ai/artifact/1', method: 'defuddle' });
    expect(r.metadata).toEqual({ site: 'Claude', description: undefined, language: undefined });
  });

  it('keeps the text of the page itself, and names the frame', () => {
    const r = withFrames(doc(ARTICLE, { title: 'A chat' }), [doc(ARTIFACT, { title: 'My report' })]);
    expect(r.markdown).toBe(`${ARTICLE}\n\n## My report\n\n${ARTIFACT}`);
  });

  it('a menu read as plain text gives way to a frame that says more', () => {
    const buttons = 'New chat Projects Settings Upgrade Share Publish '.repeat(4);
    expect(withFrames(doc(buttons, { method: 'innerText' }), [doc(ARTIFACT)]).markdown).toBe(ARTIFACT);
  });

  it('a frame drawn as a picture makes the page one', () => {
    const canvas = doc('File Edit View', { layout: { bigFrame: false, scrolls: false, drawn: true } });
    expect(withFrames(doc(MENU), [canvas]).layout?.drawn).toBe(true);
    expect(withFrames(doc(MENU), [doc(ARTIFACT)]).layout?.drawn).toBeFalsy();
  });

  it('nothing in the frames: the page as it was', () => {
    const top = doc(MENU);
    expect(withFrames(top, [])).toBe(top);
    expect(withFrames(top, [doc('  ')])).toBe(top);
  });
});

/** A tab, by frame: what each one's extractor and highlighter return. */
function tab(frames: Record<number, { info: FrameInfo; read?: ExtractResult; has?: string }>, probes?: FrameInfo[][]) {
  const calls: string[] = [];
  const exec = vi.fn(
    async (inj: { target: { frameIds?: number[]; allFrames?: boolean }; files?: string[]; func?: () => void; args?: unknown[] }) => {
      if (inj.files) return [];
      if (inj.target.allFrames) {
        calls.push('probe');
        const now = probes?.length ? probes.shift()! : Object.values(frames).map((f) => f.info);
        return now.map(({ frameId, ...result }) => ({ frameId, result }));
      }
      const id = inj.target.frameIds?.[0] ?? 0;
      const f = frames[id];
      if (!f) throw new Error(`No frame with id ${id}`);
      if (typeof inj.args?.[0] === 'string') {
        calls.push(`mark ${id} ${inj.args[0] || '-'}`);
        return [{ frameId: id, result: { found: !!inj.args[0] && f.has === inj.args[0] } }];
      }
      calls.push(`read ${id}`);
      return [{ frameId: id, result: f.read }];
    },
  );
  vi.spyOn(browser.scripting, 'executeScript').mockImplementation(exec as never);
  return calls;
}

describe('reading a tab', () => {
  let access = true;
  beforeEach(() => {
    vi.restoreAllMocks();
    access = true;
    vi.spyOn(browser.permissions, 'contains').mockImplementation((async () => access) as never);
  });

  it('an ordinary page: read once, its frames never asked for', async () => {
    const top = doc(ARTICLE, { layout: { bigFrame: true, scrolls: true } });
    const calls = tab({ 0: { info: PAGE, read: top } });
    expect(await extractFromTab(1)).toBe(top);
    expect(calls).toEqual(['read 0']);
  });

  it('an artifact that is still loading: waits for it, then reads it', async () => {
    const calls = tab({ 0: { info: PAGE, read: doc(MENU) }, 4: { info: frame(4, 800, 800, 1200), read: doc(ARTIFACT) } }, [
      [PAGE, frame(3, 800, 800, 0)],
      [PAGE, frame(3, 800, 800, 0), frame(4, 800, 800, 1200)],
    ]);
    expect((await extractFromTab(1)).markdown).toBe(ARTIFACT);
    expect(calls).toEqual(['read 0', 'probe', 'probe', 'read 4']);
  });

  it('a frame it may not read: asks for access; with access and nothing there, the page as it is', async () => {
    tab({ 0: { info: PAGE, read: doc(MENU) } });
    access = false;
    await expect(extractFromTab(1)).rejects.toBeInstanceOf(NeedsPermissionError);
    access = true;
    expect((await extractFromTab(1)).markdown).toBe(MENU);
  });

  it('a chat, or frames that fail: the page as it is', async () => {
    const chat = doc(MENU, { chat: { site: 'teams' } as never });
    const calls = tab({ 0: { info: PAGE, read: chat } });
    expect(await extractFromTab(1)).toBe(chat);
    expect(calls).toEqual(['read 0']);
    tab({ 0: { info: PAGE, read: doc(MENU) } }, [[PAGE, frame(9, 800, 800, 900)]]); // gone before it was read
    expect((await extractFromTab(1)).markdown).toBe(MENU);
  });

  it('a quote is looked for on the page, then in its big frame; the old mark there is cleared', async () => {
    const calls = tab({ 0: { info: PAGE, has: 'on the page' }, 4: { info: frame(4, 800, 800, 1200), has: 'in the frame' } });
    expect((await highlightInTab(1, 'in the frame')).found).toBe(true);
    expect((await highlightInTab(1, 'on the page')).found).toBe(true);
    expect((await highlightInTab(1, 'nowhere')).found).toBe(false);
    expect(calls).toEqual([
      'mark 0 in the frame',
      'probe',
      'mark 4 in the frame',
      'mark 4 -',
      'mark 0 on the page',
      'mark 0 nowhere',
      'probe',
      'mark 4 nowhere',
    ]);
  });
});
