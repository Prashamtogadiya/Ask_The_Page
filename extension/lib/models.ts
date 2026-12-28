// The model picker in the chat box (PROJECT_PLAN.md §24): which models can answer, and which one this conversation
// uses. Pure functions (unit tested); the picker UI is entrypoints/sidepanel/model-picker.tsx.
//
// A conversation's pick lasts for that conversation only; a new one starts with the default from Settings
// (Models → Answers). A pick that can no longer be used (its key was removed, or the keys are locked) falls back to
// the default, and says so.

import { type Catalog, type Keys, modelsFor, type Prefs, type ProviderId, type ProviderInfo, splitChoice } from './providers';

/** The backend's own answer key (self-hosted .env), or AskThePage Cloud's free questions. Sends no model header. */
export const BUILTIN = 'builtin';
/** Auto: each question goes to the default model, or to the helper's faster one when it's a simple lookup (the
 *  backend decides, by rules: backend/app/agent/auto.py). */
export const AUTO = 'auto';

export interface AnswerOption {
  value: string; // "provider:model", or BUILTIN
  provider: ProviderId | null; // null: built in
  via?: ProviderId; // built in: the provider behind it (its limits and outages are that provider's)
  providerName: string;
  model: string;
  recommended?: boolean; // the provider's default for answers
  free?: boolean; // a free model (OpenRouter's ":free" ones, as the key check reports)
  isDefault?: boolean; // what Settings would use
}

export interface AnswerChoices {
  auto: AnswerOption | null; // offered whenever something can answer
  builtin: AnswerOption | null;
  groups: { provider: ProviderInfo; options: AnswerOption[] }[]; // providers with a key, in the catalogue's order
  addable: ProviderInfo[]; // providers that can answer but have no key yet: "Add a … key"
  defaultValue: string | null; // Settings' choice (or the first usable): null when nothing can answer
}

export function answerChoices(
  catalog: Catalog,
  keys: Keys,
  prefs: Prefs,
  resolvedAnswer: string | undefined, // the panel's resolved answer model (resolveModels)
  /** The backend's own answer model (health.installation_answer, "provider:model") and whether it can answer. */
  builtin: { available: boolean; cloud: boolean; model?: string },
): AnswerChoices {
  const groups: AnswerChoices['groups'] = [];
  const addable: ProviderInfo[] = [];
  for (const p of catalog.providers) {
    if (!p.roles.includes('answer')) continue;
    if (!keys[p.id]) {
      addable.push(p);
      continue;
    }
    const recommended = p.defaults.answer;
    const listed = modelsFor('answer', prefs.checks[p.id], p.id, catalog);
    const picked = prefs.models.answer ? splitChoice(prefs.models.answer) : null;
    const ids = [
      ...new Set(
        [recommended, picked?.provider === p.id ? picked.model : undefined, ...listed.map((m) => m.id)].filter(Boolean) as string[],
      ),
    ];
    const free = new Set(listed.filter((m) => m.free).map((m) => m.id));
    groups.push({
      provider: p,
      options: ids.map((id) => ({
        value: `${p.id}:${id}`,
        provider: p.id,
        providerName: p.name,
        model: id,
        recommended: id === recommended,
        free: free.has(id),
      })),
    });
  }
  // Offered only when the user has no key for that provider: their own key always comes first (the backend uses a
  // key from the request before its own), so "built in" would be their key under another name, and on the Cloud
  // it wouldn't be a free question at all.
  const own = builtin.model ? splitChoice(builtin.model) : null;
  const builtinOption: AnswerOption | null =
    builtin.available && !(own && keys[own.provider])
      ? {
          value: BUILTIN,
          provider: null,
          providerName: builtin.cloud ? 'AskThePage Cloud' : 'Your backend',
          model: builtin.cloud ? 'Free questions' : own ? shortModel(own.model) : "Backend's own key",
          ...(own ? { via: own.provider } : {}),
        }
      : null;
  // Settings' choice: the resolved model when the user has a key that can answer, else the built-in one
  const defaultValue = resolvedAnswer && resolvedAnswer !== 'off' ? resolvedAnswer : builtinOption ? BUILTIN : null;
  const mark = (o: AnswerOption) => ({ ...o, isDefault: o.value === defaultValue });
  return {
    auto: defaultValue ? { value: AUTO, provider: null, providerName: 'Auto', model: 'Auto' } : null,
    builtin: builtinOption && mark(builtinOption),
    groups: groups.map((g) => ({ ...g, options: g.options.map(mark) })),
    addable,
    defaultValue,
  };
}

export function findOption(choices: AnswerChoices, value: string | null | undefined): AnswerOption | null {
  if (!value) return null;
  if (value === BUILTIN) return choices.builtin;
  if (value === AUTO) return choices.auto;
  for (const g of choices.groups) {
    const o = g.options.find((x) => x.value === value);
    if (o) return o;
  }
  // a model id typed in Settings ("Other model id…") isn't in the list, but its provider has a key: still usable
  const c = splitChoice(value);
  const g = c && choices.groups.find((x) => x.provider.id === c.provider);
  return c && g ? { value, provider: c.provider, providerName: g.provider.name, model: c.model } : null;
}

export interface ConversationModel {
  option: AnswerOption | null; // what this conversation answers with (null: nothing can answer)
  /** The conversation's pick can't be used any more (key removed or locked): the default answers instead. */
  unavailable: string | null; // the pick, to say which one
}

export function conversationModel(choices: AnswerChoices, pick: string | undefined): ConversationModel {
  if (pick) {
    const o = findOption(choices, pick);
    if (o) return { option: o, unavailable: null };
  }
  return { option: findOption(choices, choices.defaultValue), unavailable: pick ?? null };
}

/** The X-Model-Answer header for this conversation: the pick, nothing for the built-in model (the backend's own
 *  default), or undefined to leave the panel's usual headers alone. */
export function answerHeader(option: AnswerOption | null, defaultValue: string | null): { set?: string; remove?: true; auto?: true } {
  if (option?.value === AUTO) return { auto: true }; // the default answers what needs it; the backend decides per question
  if (!option || option.value === defaultValue) return {};
  return option.value === BUILTIN ? { remove: true } : { set: option.value };
}

/** "gpt-oss-120b" from "openai/gpt-oss-120b"; the trigger shows the short name, the list the full id. */
export const shortModel = (model: string) => model.split('/').pop() ?? model;

/** Where a model's limits and outages come from. */
const providerOf = (o: AnswerOption) => o.provider ?? o.via ?? null;

/**
 * A model to offer when the conversation's model failed ("Answer with …" on the error):
 *  - rate limit or outage: another provider's model (the same provider's limit or outage hits its other models too);
 *  - model retired (model_not_found): any other model, the same provider's too.
 * In order: the default, each provider's recommended model, the built-in one. Null: nothing else can answer.
 */
export function alternativeTo(
  choices: AnswerChoices,
  failed: { value: string | null; providers: (string | null | undefined)[]; sameProviderOk: boolean },
): AnswerOption | null {
  // providers: whose limit or outage it was (the answer model's, and the backup's when that failed too)
  const out = new Set(failed.providers.filter(Boolean));
  const recommended = choices.groups.map((g) => g.options.find((o) => o.recommended) ?? g.options[0]).filter(Boolean) as AnswerOption[];
  const candidates = [findOption(choices, choices.defaultValue), ...recommended, choices.builtin].filter(Boolean) as AnswerOption[];
  return candidates.find((o) => o.value !== failed.value && (failed.sameProviderOk || !out.has(providerOf(o) ?? ''))) ?? null;
}
