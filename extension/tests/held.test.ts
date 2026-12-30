import { describe, expect, it } from 'vitest';
import { heldReply, waitingPlaceholder, type Waiting } from '@/lib/held';

const index = (chunks_to_embed: number, planned_model: string | null, reindex = false): Waiting => ({
  kind: 'needs_index',
  estimate: { chunks_to_embed, planned_model },
  reindex,
});

describe('the reply to a question sent before the page is ready', () => {
  it("names the buttons that are there for this page", () => {
    expect(heldReply(index(0, null))).toContain('**Use this page**');
    const long = heldReply(index(40, 'gemini-embedding'));
    expect(long).toContain('**Index with embeddings**');
    expect(long).toContain('**Keyword search only**');
    // no embedding quota or key left: that button is off, so it isn't suggested
    const noModel = heldReply(index(40, null));
    expect(noModel).toContain('**Keyword search only**');
    expect(noModel).not.toContain('Index with embeddings');
  });
  it('a page with almost no text: says so first, and offers to read it again', () => {
    const reply = heldReply({ ...index(0, null), extra: { little: 'empty' } } as Waiting);
    expect(reply).toContain('almost no text');
    expect(reply).toContain('**Read again**');
    expect(reply).toContain('**Use this page**');
  });
  it("doesn't say the page is unread when it's only being indexed again", () => {
    expect(heldReply(index(40, 'gemini-embedding', true))).not.toContain("haven't read");
  });
  it('a private conversation: read it first, then that it is being read', () => {
    expect(heldReply({ kind: 'chat', hint: { site: 'whatsapp' } })).toContain('**Read this chat**');
    expect(heldReply({ kind: 'chat', hint: { site: 'gmail' } })).toContain('**Read this thread**');
    expect(heldReply({ kind: 'chat', hint: { site: 'whatsapp' } }, { reading: true })).toContain('reading the conversation');
  });
  it('every other state says what to do', () => {
    expect(heldReply({ kind: 'needs_permission' })).toContain('**Allow reading pages**');
    expect(heldReply({ kind: 'needs_file_access' })).toContain('**Try again**');
    expect(heldReply({ kind: 'error' })).toContain('**Try again**');
    expect(heldReply({ kind: 'error', keyProvider: null })).toContain('**Fix in Settings**');
    expect(heldReply({ kind: 'restricted' })).toContain('Open another page');
    expect(heldReply({ kind: 'loading' })).toContain('as soon as');
    expect(heldReply(index(0, null), { selection: 'loading' })).toContain('preparing the text');
  });
  it('the empty box never claims to be waiting for a page that waits for the user', () => {
    for (const p of [index(0, null), index(9, 'm'), { kind: 'needs_permission' }, { kind: 'error' }] as Waiting[])
      expect(waitingPlaceholder(p)).toMatch(/type your question/i);
    expect(waitingPlaceholder({ kind: 'loading' })).toMatch(/^Reading the page/);
  });
});
