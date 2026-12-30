import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Msg } from '@/entrypoints/sidepanel/components';
import { signOut } from '@/lib/connection';
import { loadConversation, MAX_CONVERSATIONS, pruneConversations, removeConversation, saveConversation } from '@/lib/history';

const q: Msg = { id: 1, role: 'user', text: 'How much is Pro?' };
const a: Msg = { id: 2, role: 'assistant', text: '$12 [c0]', citations: [{ id: 'c0', chunk_no: 0, heading_path: '', quote: '$12' }] };

beforeEach(() => fakeBrowser.reset());

describe('conversations kept in the browser', () => {
  it('come back as they were, with their thread, model and web choice', async () => {
    await saveConversation('p1', { messages: [q, a], thread: 't1', model: 'groq:x', pageOnly: true });
    expect(await loadConversation('p1')).toMatchObject({ messages: [q, a], thread: 't1', model: 'groq:x', pageOnly: true });
    expect(await loadConversation('p2')).toBeNull();
  });

  it('never hold attached images', async () => {
    await saveConversation('p1', { messages: [{ ...q, images: ['data:image/jpeg;base64,SECRETPICTURE'] }, a] });
    expect(JSON.stringify(await browser.storage.local.get(null))).not.toContain('SECRETPICTURE');
  });

  it('an answer cut off by closing the panel was stopped, not still being written', async () => {
    await saveConversation('p1', { messages: [q, { id: 2, role: 'assistant', text: 'The Pro', streaming: true, status: 'Thinking…' }] });
    const last = (await loadConversation('p1'))!.messages[1]!;
    expect(last).toMatchObject({ text: 'The Pro', stopped: true });
    expect(last.streaming).toBeUndefined();
    expect(last.status).toBeUndefined();
  });

  it('a search being sent can be decided again', async () => {
    const approval = { kind: 'web_search', query: 'x', reason: 'asked', threadId: 't', status: 'sending' } as const;
    await saveConversation('p1', { messages: [q, { ...a, approval }] });
    expect((await loadConversation('p1'))!.messages[1]!.approval!.status).toBe('pending');
  });

  it('a new chat or a forgotten page leaves nothing', async () => {
    await saveConversation('p1', { messages: [q, a] });
    await saveConversation('p1', { messages: [] });
    await saveConversation('p2', { messages: [q, a] });
    await removeConversation('p2');
    expect(await browser.storage.local.get(null)).toEqual({});
  });

  it('only the last ones stay, and other settings are never touched', async () => {
    await browser.storage.local.set({ apiToken: 't', providerKeys: { k: 1 } });
    for (let i = 0; i < MAX_CONVERSATIONS + 3; i++) await browser.storage.local.set({ [`conversation:p${i}`]: { messages: [q], at: i } });
    await pruneConversations();
    expect(await loadConversation('p2')).toBeNull();
    expect(await loadConversation('p3')).not.toBeNull();
    await signOut();
    expect(await browser.storage.local.get(null)).toEqual({ apiToken: 't', providerKeys: { k: 1 } });
  });

  it('something else under that name is ignored', async () => {
    await browser.storage.local.set({ 'conversation:p1': 'broken' });
    expect(await loadConversation('p1')).toBeNull();
  });
});
