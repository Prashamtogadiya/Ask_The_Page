import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  type Catalog,
  cleanPastedKey,
  forgetAllKeys,
  KEYS_KEY,
  keyProblem,
  loadKeys,
  loadPrefs,
  PREFS_KEY,
  lockNow,
  LockedError,
  maskKey,
  modelsFor,
  type Prefs,
  providerHeaders,
  removeKey,
  removePassword,
  resolveModels,
  saveKey,
  SESSION_KEY,
  setPassword,
  unlock,
  updatePrefs,
  WrongPasswordError,
} from '@/lib/providers';

const FAST = 1_000; // PBKDF2 iterations in tests (the real default is 600,000)
const GROQ = 'gsk_live0123456789abcdefABCDEF';
const GEMINI = 'AQ.gemini0123456789abcdef';

const CATALOG: Catalog = {
  providers: [
    {
      id: 'groq',
      name: 'Groq',
      key_url: '',
      key_hint: '',
      roles: ['answer', 'helper', 'vision', 'fallback'],
      steps: [],
      free_tier: '',
      notes: [],
      defaults: { answer: 'openai/gpt-oss-120b', helper: 'openai/gpt-oss-20b', vision: 'qwen/qwen3.8-27b', fallback: 'openai/gpt-oss-20b' },
    },
    {
      id: 'gemini',
      name: 'Gemini',
      key_url: '',
      key_hint: '',
      roles: ['answer', 'helper', 'vision', 'fallback', 'embed'],
      steps: [],
      free_tier: '',
      notes: [],
      defaults: {
        answer: 'gemini-3.8-flash',
        helper: 'gemini-3.5-flash-lite',
        vision: 'gemini-helium',
        fallback: 'gemini-3.5-flash-lite',
        embed: 'gemini-embedding-001',
      },
    },
    {
      id: 'jina',
      name: 'Jina',
      key_url: '',
      key_hint: '',
      roles: ['embed', 'rerank'],
      steps: [],
      free_tier: '',
      notes: [],
      defaults: { embed: 'jina-embeddings-v5-text-nano', rerank: 'jina-reranker-v3.5' },
    },
    {
      id: 'tavily',
      name: 'Tavily',
      key_url: '',
      key_hint: '',
      roles: ['web'],
      steps: [],
      free_tier: '',
      notes: [],
      defaults: { web: 'search' },
    },
  ],
  roles: {} as Catalog['roles'],
  role_preference: {
    answer: ['groq', 'gemini'],
    helper: ['groq', 'gemini'],
    vision: ['groq', 'gemini'],
    fallback: ['gemini', 'groq'],
    embed: ['gemini', 'jina'],
    rerank: ['jina'],
    web: ['tavily'],
  },
  embed_models: { 'gemini-embedding-001': 'gemini', 'gemini-embedding-2': 'gemini', 'jina-embeddings-v5-text-nano': 'jina' },
};
const NO_PREFS: Prefs = { models: {}, off: [], checks: {} };

beforeEach(() => fakeBrowser.reset());

describe('saving keys', () => {
  it('saves, trims, lists and removes keys', async () => {
    await saveKey('groq', `  ${GROQ}\n`);
    await saveKey('gemini', GEMINI);
    expect(await loadKeys()).toEqual({ keys: { groq: GROQ, gemini: GEMINI }, state: 'plain' });
    await removeKey('groq');
    expect((await loadKeys()).keys).toEqual({ gemini: GEMINI });
  });

  it('forgets every key at once, keeping model choices', async () => {
    await saveKey('groq', GROQ);
    await updatePrefs((p) => ({ ...p, models: { answer: 'groq:openai/gpt-oss-20b' } }));
    await forgetAllKeys();
    expect((await loadKeys()).keys).toEqual({});
    expect((await loadPrefs()).models.answer).toBe('groq:openai/gpt-oss-20b');
  });

  it('keeps every preference it saves (a dismissed tip stays dismissed), and ignores junk in storage', async () => {
    await updatePrefs((p) => ({ ...p, askBeforeWeb: true, dismissed: ['rerank-tip'] }));
    const back = await loadPrefs();
    expect(back.dismissed).toEqual(['rerank-tip']);
    expect(back.askBeforeWeb).toBe(true);
    await browser.storage.local.set({ [PREFS_KEY]: { dismissed: ['ok', 3, null] } });
    expect((await loadPrefs()).dismissed).toEqual(['ok']);
    await browser.storage.local.set({ [PREFS_KEY]: { dismissed: 'rerank-tip' } });
    expect((await loadPrefs()).dismissed).toEqual([]);
  });
});

describe('the password lock', () => {
  it('stores nothing readable once locked, and unlocks with the password only', async () => {
    await saveKey('groq', GROQ);
    await setPassword('correct horse', FAST);
    const raw = JSON.stringify(await fakeBrowser.storage.local.get(KEYS_KEY));
    expect(raw).not.toContain(GROQ);
    expect(raw).not.toContain('gsk_');
    // unlocked for this browser session right after locking
    expect(await loadKeys()).toEqual({ keys: { groq: GROQ }, state: 'unlocked' });
    // the browser restarts: session memory is gone
    await lockNow();
    expect(await loadKeys()).toEqual({ keys: {}, state: 'locked' });
    await expect(saveKey('gemini', GEMINI)).rejects.toBeInstanceOf(LockedError);
    await expect(unlock('wrong horse')).rejects.toBeInstanceOf(WrongPasswordError);
    expect(await unlock('correct horse')).toEqual({ groq: GROQ });
    expect((await loadKeys()).state).toBe('unlocked');
  });

  it('keeps new keys encrypted, with a fresh IV every save', async () => {
    await setPassword('correct horse', FAST);
    await saveKey('groq', GROQ);
    const first = ((await fakeBrowser.storage.local.get(KEYS_KEY))[KEYS_KEY] as { vault: { iv: string } }).vault.iv;
    await saveKey('gemini', GEMINI);
    const store = (await fakeBrowser.storage.local.get(KEYS_KEY))[KEYS_KEY] as { vault: { iv: string } };
    expect(store.vault.iv).not.toBe(first);
    expect(JSON.stringify(store)).not.toContain(GEMINI);
    expect((await loadKeys()).keys).toEqual({ groq: GROQ, gemini: GEMINI });
  });

  it('refuses a short password, and can be removed again', async () => {
    await saveKey('groq', GROQ);
    await expect(setPassword('short', FAST)).rejects.toThrow(/at least 8/);
    await setPassword('correct horse', FAST);
    await removePassword();
    expect(await loadKeys()).toEqual({ keys: { groq: GROQ }, state: 'plain' });
    expect((await fakeBrowser.storage.session.get(SESSION_KEY))[SESSION_KEY]).toBeUndefined();
  });

  it('changing the password re-encrypts with a new salt', async () => {
    await saveKey('groq', GROQ);
    await setPassword('first password', FAST);
    const salt1 = ((await fakeBrowser.storage.local.get(KEYS_KEY))[KEYS_KEY] as { vault: { salt: string } }).vault.salt;
    await setPassword('second password', FAST);
    const salt2 = ((await fakeBrowser.storage.local.get(KEYS_KEY))[KEYS_KEY] as { vault: { salt: string } }).vault.salt;
    expect(salt2).not.toBe(salt1);
    await lockNow();
    await expect(unlock('first password')).rejects.toBeInstanceOf(WrongPasswordError);
    expect(await unlock('second password')).toEqual({ groq: GROQ });
  });

  it('a forgotten password: forgetting the keys starts over', async () => {
    await saveKey('groq', GROQ);
    await setPassword('correct horse', FAST);
    await lockNow();
    await forgetAllKeys();
    expect(await loadKeys()).toEqual({ keys: {}, state: 'plain' });
    await saveKey('gemini', GEMINI);
    expect((await loadKeys()).keys).toEqual({ gemini: GEMINI });
  });
});

describe('choosing models', () => {
  it('uses the preferred provider with a key, and its defaults', () => {
    const m = resolveModels({ gemini: GEMINI }, NO_PREFS, CATALOG);
    expect(m).toEqual({
      answer: 'gemini:gemini-3.8-flash',
      helper: 'gemini:gemini-3.5-flash-lite',
      vision: 'gemini:gemini-helium',
      embed: 'gemini:gemini-embedding-001',
    }); // no backup from the same provider; no rerank or web without their keys
  });

  it('the backup comes from another provider than the answers', () => {
    const m = resolveModels({ groq: GROQ, gemini: GEMINI }, NO_PREFS, CATALOG);
    expect(m.answer).toBe('groq:openai/gpt-oss-120b');
    expect(m.fallback).toBe('gemini:gemini-3.5-flash-lite');
  });

  it("the user's pick wins while its provider has a key; off turns optional roles off only", () => {
    const prefs: Prefs = { models: { answer: 'gemini:gemini-4-neon', vision: 'jina:x' }, off: ['web', 'embed', 'answer'], checks: {} };
    const m = resolveModels({ groq: GROQ, gemini: GEMINI, tavily: 'tvly-1234567890' }, prefs, CATALOG);
    expect(m.answer).toBe('gemini:gemini-4-neon');
    expect(m.vision).toBe('groq:qwen/qwen3.8-27b'); // Jina can't see images: the pick is ignored
    expect(m.web).toBe('off');
    expect(m.embed).toBe('off');
    const without = resolveModels({ groq: GROQ }, prefs, CATALOG);
    expect(without.answer).toBe('groq:openai/gpt-oss-120b'); // the picked provider's key was removed
  });

  it('without keys, nothing is sent: the backend uses its own defaults', () => {
    expect(resolveModels({}, NO_PREFS, CATALOG)).toEqual({});
    expect(providerHeaders({}, {})).toEqual({});
  });

  it('builds the headers the backend reads', () => {
    expect(providerHeaders({ groq: GROQ, openrouter: 'sk-or-v1-abc' }, { answer: 'openrouter:z-ai/glm-5.3:free', web: 'off' })).toEqual({
      'X-Provider-Key-Groq': GROQ,
      'X-Provider-Key-Openrouter': 'sk-or-v1-abc',
      'X-Model-Answer': 'openrouter:z-ai/glm-5.3:free',
      'X-Model-Web': 'off',
    });
  });

  it('offers only storable embedding models, chat models for chat roles', () => {
    const check = {
      status: 'valid' as const,
      message: '',
      at: 0,
      models: [
        { id: 'gemini-3.8-flash' },
        { id: 'gemini-embedding-001', embed: true },
        { id: 'text-embedding-004', embed: true },
        { id: 'gemma-text-only', vision: false },
        { id: 'no-json', structured: false },
      ],
    };
    expect(modelsFor('embed', check, 'gemini', CATALOG).map((m) => m.id)).toEqual(['gemini-embedding-001', 'gemini-embedding-2']);
    expect(modelsFor('answer', check).map((m) => m.id)).toEqual(['gemini-3.8-flash', 'gemma-text-only', 'no-json']);
    expect(modelsFor('vision', check).map((m) => m.id)).not.toContain('gemma-text-only');
    expect(modelsFor('helper', check).map((m) => m.id)).not.toContain('no-json');
  });
});

describe('pasted keys', () => {
  it('cleans what often comes along with a key', () => {
    expect(cleanPastedKey('  "gsk_abc123456789"  ')).toBe('gsk_abc123456789');
    expect(cleanPastedKey('GROQ_API_KEY=gsk_abc123456789')).toBe('gsk_abc123456789');
    expect(cleanPastedKey('Bearer sk-ant-abc123456789')).toBe('sk-ant-abc123456789');
  });

  it('spots broken pastes before asking the provider', () => {
    expect(keyProblem('gsk_abc 123456789')).toMatch(/space/);
    expect(keyProblem('abc')).toMatch(/short/);
    expect(keyProblem('gsk_é123456789')).toMatch(/characters/);
    expect(keyProblem(GROQ)).toBeNull();
  });

  it('masks keys enough to recognise them, never to use them', () => {
    expect(maskKey(GROQ)).toBe('gsk_…CDEF');
    expect(maskKey('sk-ant-api03-abcdefghijklmnop')).toBe('sk-ant-…mnop');
    expect(maskKey('short')).toBe('…');
    expect(maskKey(GROQ)).not.toContain('live0123');
  });
});
