import { describe, expect, it } from 'vitest';
import { alternativeTo, answerChoices, answerHeader, AUTO, BUILTIN, conversationModel, findOption } from '@/lib/models';
import { type Catalog, type Keys, type Prefs, resolveModels } from '@/lib/providers';

const p = (id: string, name: string, roles: string[], defaults: Record<string, string>) =>
  ({
    id,
    name,
    key_url: '',
    key_hint: '',
    roles,
    steps: [],
    free_tier: '',
    notes: [],
    defaults,
  }) as unknown as Catalog['providers'][number];

const CATALOG: Catalog = {
  providers: [
    p('groq', 'Groq', ['answer', 'helper', 'vision', 'fallback'], { answer: 'openai/gpt-oss-120b', helper: 'openai/gpt-oss-20b' }),
    p('gemini', 'Google Gemini', ['answer', 'helper', 'vision', 'fallback', 'embed'], { answer: 'gemini-3.8-flash' }),
    p('openrouter', 'OpenRouter', ['answer', 'helper', 'fallback'], { answer: 'deepseek/deepseek-v4:free' }),
    p('jina', 'Jina AI', ['embed', 'rerank'], { rerank: 'jina-reranker-v3.5' }),
  ],
  roles: {} as Catalog['roles'],
  role_preference: {
    answer: ['groq', 'gemini', 'openrouter'],
    helper: ['groq'],
    vision: ['groq'],
    fallback: ['gemini'],
    embed: ['gemini'],
    rerank: ['jina'],
    web: [],
  },
  embed_models: {},
};
const PREFS: Prefs = { models: {}, off: [], checks: {} };
const OWN = { available: true, cloud: false, model: 'groq:openai/gpt-oss-120b' };

const choices = (keys: Keys, prefs: Prefs = PREFS, builtin = OWN) =>
  answerChoices(CATALOG, keys, prefs, resolveModels(keys, prefs, CATALOG).answer, builtin);

describe('which models the chat box offers', () => {
  it('no keys: only the backend’s own model, and every answer provider to add', () => {
    const c = choices({});
    expect(c.builtin).toMatchObject({ value: BUILTIN, model: 'gpt-oss-120b', providerName: 'Your backend', isDefault: true });
    expect(c.groups).toEqual([]);
    expect(c.addable.map((x) => x.id)).toEqual(['groq', 'gemini', 'openrouter']); // Jina can't answer: not offered
    expect(c.defaultValue).toBe(BUILTIN);
  });

  it('keys for two providers: both listed with their models, the rest to add; Settings’ choice is the default', () => {
    const prefs: Prefs = {
      ...PREFS,
      models: { answer: 'gemini:gemini-3.8-flash' },
      checks: {
        groq: {
          status: 'valid',
          message: '',
          at: 0,
          models: [{ id: 'openai/gpt-oss-120b' }, { id: 'llama-4-scout' }, { id: 'whisper-large', embed: true }],
        },
      },
    };
    const c = choices({ groq: 'k1', gemini: 'k2' }, prefs);
    expect(c.groups.map((g) => g.provider.id)).toEqual(['groq', 'gemini']);
    expect(c.groups[0]!.options.map((o) => o.model)).toEqual(['openai/gpt-oss-120b', 'llama-4-scout']); // no embedding models
    expect(c.groups[0]!.options[0]).toMatchObject({ recommended: true, isDefault: false });
    expect(c.groups[1]!.options[0]).toMatchObject({ value: 'gemini:gemini-3.8-flash', isDefault: true });
    expect(c.addable.map((x) => x.id)).toEqual(['openrouter']);
    expect(c.defaultValue).toBe('gemini:gemini-3.8-flash');
  });

  it('a Groq key of your own hides the built-in model (your key would be used anyway), on the Cloud too', () => {
    expect(choices({ groq: 'k' }).builtin).toBeNull();
    expect(choices({ groq: 'k' }, PREFS, { ...OWN, cloud: true }).builtin).toBeNull();
    const cloud = choices({ gemini: 'k' }, PREFS, { ...OWN, cloud: true });
    expect(cloud.builtin).toMatchObject({ model: 'Free questions', providerName: 'AskThePage Cloud' });
    expect(cloud.defaultValue).toBe('gemini:gemini-3.8-flash'); // your own key comes first: free questions are kept
  });

  it('a backend without an answer key of its own offers no built-in model', () => {
    const c = choices({}, PREFS, { ...OWN, available: false });
    expect(c.builtin).toBeNull();
    expect(c.defaultValue).toBeNull(); // nothing can answer: the picker sends you to add a key
  });

  it('free models are marked (OpenRouter’s :free ones, as the key check reports them)', () => {
    const prefs: Prefs = {
      ...PREFS,
      checks: {
        openrouter: {
          status: 'valid',
          message: '',
          at: 0,
          models: [{ id: 'deepseek/deepseek-v4:free', free: true }, { id: 'anthropic/claude-x' }],
        },
      },
    };
    const opts = choices({ openrouter: 'k' }, prefs).groups[0]!.options;
    expect(opts.find((o) => o.model === 'deepseek/deepseek-v4:free')?.free).toBe(true);
    expect(opts.find((o) => o.model === 'anthropic/claude-x')?.free).toBe(false);
  });
});

describe('the model a conversation answers with', () => {
  const c = choices({ groq: 'k1', gemini: 'k2' });

  it('no pick: the default', () => {
    expect(conversationModel(c, undefined)).toEqual({ option: findOption(c, c.defaultValue), unavailable: null });
  });

  it('a pick that can still be used: the pick', () => {
    expect(conversationModel(c, 'gemini:gemini-3.8-flash').option?.value).toBe('gemini:gemini-3.8-flash');
  });

  it('a model id typed in Settings, not in the list, still works while its provider has a key', () => {
    expect(conversationModel(c, 'groq:some-new-model')).toMatchObject({
      option: { model: 'some-new-model', provider: 'groq' },
      unavailable: null,
    });
  });

  it('a pick whose key was removed (or locked away): the default answers, and it says which pick it replaced', () => {
    const r = conversationModel(choices({ groq: 'k1' }), 'gemini:gemini-3.8-flash');
    expect(r.option?.value).toBe('groq:openai/gpt-oss-120b');
    expect(r.unavailable).toBe('gemini:gemini-3.8-flash');
  });

  it('nothing can answer: no option', () => {
    expect(conversationModel(choices({}, PREFS, { ...OWN, available: false }), undefined).option).toBeNull();
  });
});

describe('the header sent with each question', () => {
  const c = choices({ groq: 'k1', gemini: 'k2' });
  it('the default: the panel’s usual headers, untouched', () => {
    expect(answerHeader(findOption(c, c.defaultValue), c.defaultValue)).toEqual({});
  });
  it('another of your models: that one', () => {
    expect(answerHeader(findOption(c, 'gemini:gemini-3.8-flash'), c.defaultValue)).toEqual({ set: 'gemini:gemini-3.8-flash' });
  });
  it('the built-in model while you have keys for other providers: no answer header, so the backend’s own is used', () => {
    const k = choices({ gemini: 'k2' });
    expect(answerHeader(k.builtin, k.defaultValue)).toEqual({ remove: true });
  });
});

describe('what to offer when the model failed', () => {
  it('a rate limit or outage: another provider’s model, never the same provider’s', () => {
    const c = choices({ groq: 'k1', gemini: 'k2' });
    const alt = alternativeTo(c, { value: 'groq:openai/gpt-oss-120b', providers: ['groq'], sameProviderOk: false });
    expect(alt?.value).toBe('gemini:gemini-3.8-flash');
  });

  it('the default failed on Gemini: Groq’s recommended model', () => {
    const prefs: Prefs = { ...PREFS, models: { answer: 'gemini:gemini-3.8-flash' } };
    const c = choices({ groq: 'k1', gemini: 'k2' }, prefs);
    expect(alternativeTo(c, { value: 'gemini:gemini-3.8-flash', providers: ['gemini'], sameProviderOk: false })?.value).toBe(
      'groq:openai/gpt-oss-120b',
    );
  });

  it('the built-in model counts as its provider: Groq’s limit rules out the backend’s Groq model too', () => {
    const c = choices({ gemini: 'k2' }); // built in (Groq) + your Gemini
    expect(alternativeTo(c, { value: 'gemini:gemini-3.8-flash', providers: ['gemini'], sameProviderOk: false })?.value).toBe(BUILTIN);
    expect(alternativeTo(c, { value: BUILTIN, providers: ['groq'], sameProviderOk: false })?.value).toBe('gemini:gemini-3.8-flash');
  });

  it('the answer model and the backup both limited: neither provider is offered', () => {
    const c = choices({ groq: 'k1', gemini: 'k2', openrouter: 'k3' });
    const alt = alternativeTo(c, { value: 'groq:openai/gpt-oss-120b', providers: ['gemini', 'groq'], sameProviderOk: false });
    expect(alt?.value).toBe('openrouter:deepseek/deepseek-v4:free');
  });

  it('only one provider: nothing to offer for a limit, but another of its models for a retired one', () => {
    const prefs: Prefs = { ...PREFS, models: { answer: 'groq:old-model' } };
    const c = choices({ groq: 'k1' }, prefs);
    expect(alternativeTo(c, { value: 'groq:old-model', providers: ['groq'], sameProviderOk: false })).toBeNull();
    expect(alternativeTo(c, { value: 'groq:old-model', providers: ['groq'], sameProviderOk: true })?.value).toBe(
      'groq:openai/gpt-oss-120b',
    );
  });

  it('nothing at all can answer: nothing to offer', () => {
    expect(
      alternativeTo(choices({}, PREFS, { ...OWN, available: false }), { value: null, providers: ['groq'], sameProviderOk: false }),
    ).toBeNull();
  });
});

describe('Auto', () => {
  it('is offered whenever something can answer, and never when nothing can', () => {
    expect(choices({ groq: 'k1' }).auto?.value).toBe(AUTO);
    expect(choices({}).auto?.value).toBe(AUTO); // the backend's own model can answer
    expect(choices({}, PREFS, { ...OWN, available: false }).auto).toBeNull();
  });
  it('keeps the default as the strong model and asks the backend to decide per question', () => {
    const c = choices({ groq: 'k1', gemini: 'k2' });
    const m = conversationModel(c, AUTO);
    expect(m).toMatchObject({ option: { value: AUTO }, unavailable: null });
    expect(answerHeader(m.option, c.defaultValue)).toEqual({ auto: true }); // no X-Model-Answer change
  });
  it('a pick of Auto falls back to the default when nothing can answer any more', () => {
    expect(conversationModel(choices({}, PREFS, { ...OWN, available: false }), AUTO)).toEqual({ option: null, unavailable: AUTO });
  });
});
