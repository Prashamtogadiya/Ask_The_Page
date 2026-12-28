// Your own AI provider keys and model choices (PROJECT_PLAN.md §24.2, §24.4).
//
// Where keys live: chrome.storage.local, in this extension only. Web pages can't read it, and content scripts are
// never given keys. Chrome doesn't encrypt that storage, so keys can be locked with a password:
// PBKDF2-SHA256 (600,000 iterations, random salt) derives an AES-GCM-256 key, and every save uses a new random IV.
// After unlocking, the derived key is kept in chrome.storage.session (memory only, cleared when the browser closes;
// content scripts can't read it by default), so the panel doesn't ask again until then.
//
// Where keys go: only to the local backend, in headers, with each request (lib/api.ts). The backend uses them for
// that request only (never stored, logged or traced).

export type ProviderId = 'groq' | 'gemini' | 'openrouter' | 'openai' | 'anthropic' | 'jina' | 'tavily';
export type Role = 'answer' | 'helper' | 'vision' | 'fallback' | 'embed' | 'rerank' | 'web';

export const ROLES: Role[] = ['answer', 'helper', 'vision', 'fallback', 'embed', 'rerank', 'web'];
export const REQUIRED_ROLES: Role[] = ['answer', 'helper'];
export const CHAT_ROLES: Role[] = ['answer', 'helper', 'vision', 'fallback'];

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  key_url: string;
  key_hint: string;
  roles: Role[];
  steps: string[];
  free_tier: string;
  tagline?: string;
  notes: string[];
  defaults: Partial<Record<Role, string>>;
}

export interface Catalog {
  providers: ProviderInfo[];
  roles: Record<Role, { label: string; required: boolean; about: string; when_off?: string }>;
  role_preference: Record<Role, ProviderId[]>;
  embed_models: Record<string, ProviderId>; // the only embedding models the database can store (768 dims)
}

export interface ModelInfo {
  id: string;
  free?: boolean | null;
  vision?: boolean | null;
  structured?: boolean | null;
  embed?: boolean;
}

export type KeyStatus = 'valid' | 'invalid' | 'no_credit' | 'rate_limited' | 'unreachable' | 'error' | 'missing';

export interface KeyCheck {
  provider: ProviderId;
  status: KeyStatus;
  message: string;
  source: 'request' | 'installation' | 'none';
  models: ModelInfo[];
  details: Record<string, unknown>;
}

/** What the panel remembers about each key's last check (no secret in here). */
export interface SavedCheck {
  status: KeyStatus;
  message: string;
  at: number;
  models: ModelInfo[];
  details?: Record<string, unknown>;
}

export interface Prefs {
  models: Partial<Record<Role, string>>; // role → "provider:model" the user picked
  off: Role[]; // optional roles the user turned off
  checks: Partial<Record<ProviderId, SavedCheck>>;
  askBeforeWeb?: boolean; // approve each web search / link read first (default: search straight away, shown step by step)
  dismissed?: string[]; // one-time tips the user closed (e.g. "rerank-tip")
}

export type Keys = Partial<Record<ProviderId, string>>;
export type LockState = 'plain' | 'unlocked' | 'locked';

interface Vault {
  v: 1;
  salt: string;
  iv: string;
  data: string;
  iter: number;
}
interface KeyStore {
  mode: 'plain' | 'locked';
  keys?: Keys; // plain mode only
  vault?: Vault; // locked mode only
}

export const KEYS_KEY = 'providerKeys';
export const PREFS_KEY = 'providerPrefs';
export const SESSION_KEY = 'providerVaultKey';
export const PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSWORD = 8;

const ENC = new TextEncoder();
const DEC = new TextDecoder();

// ---------------------------------------------------------------- base64 helpers
function b64(bytes: ArrayBuffer | Uint8Array): string {
  const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of a) s += String.fromCharCode(x);
  return btoa(s);
}
function unb64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function random(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(n)));
}

// ---------------------------------------------------------------- crypto
async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iter: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', ENC.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    true, // exportable: kept in session memory after unlocking
    ['encrypt', 'decrypt'],
  );
}

async function seal(keys: Keys, aes: CryptoKey, salt: string, iter: number): Promise<Vault> {
  const iv = random(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, ENC.encode(JSON.stringify(keys)));
  return { v: 1, salt, iv: b64(iv), data: b64(data), iter };
}

async function open(vault: Vault, aes: CryptoKey): Promise<Keys> {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(vault.iv) }, aes, unb64(vault.data));
  return JSON.parse(DEC.decode(plain)) as Keys;
}

async function sessionKey(): Promise<CryptoKey | null> {
  const r = await browser.storage.session.get(SESSION_KEY);
  const raw = r[SESSION_KEY] as string | undefined;
  if (!raw) return null;
  return crypto.subtle.importKey('raw', unb64(raw), 'AES-GCM', true, ['encrypt', 'decrypt']);
}

async function rememberSessionKey(aes: CryptoKey): Promise<void> {
  await browser.storage.session.set({ [SESSION_KEY]: b64(await crypto.subtle.exportKey('raw', aes)) });
}

// ---------------------------------------------------------------- storage
async function readStore(): Promise<KeyStore> {
  const r = await browser.storage.local.get(KEYS_KEY);
  const s = r[KEYS_KEY] as KeyStore | undefined;
  return s && (s.mode === 'plain' || s.mode === 'locked') ? s : { mode: 'plain', keys: {} };
}

/** The saved keys, if they can be read now. Locked and not unlocked → no keys, state 'locked'. */
export async function loadKeys(): Promise<{ keys: Keys; state: LockState }> {
  const s = await readStore();
  if (s.mode === 'plain') return { keys: clean(s.keys ?? {}), state: 'plain' };
  const aes = await sessionKey();
  if (!aes || !s.vault) return { keys: {}, state: 'locked' };
  try {
    return { keys: clean(await open(s.vault, aes)), state: 'unlocked' };
  } catch {
    await browser.storage.session.remove(SESSION_KEY); // a stale session key (password changed elsewhere)
    return { keys: {}, state: 'locked' };
  }
}

function clean(keys: Keys): Keys {
  const out: Keys = {};
  for (const [p, k] of Object.entries(keys)) if (typeof k === 'string' && k.trim()) out[p as ProviderId] = k.trim();
  return out;
}

async function writeKeys(keys: Keys): Promise<void> {
  const s = await readStore();
  if (s.mode === 'plain') {
    await browser.storage.local.set({ [KEYS_KEY]: { mode: 'plain', keys: clean(keys) } satisfies KeyStore });
    return;
  }
  const aes = await sessionKey();
  if (!aes || !s.vault) throw new LockedError();
  const vault = await seal(clean(keys), aes, s.vault.salt, s.vault.iter);
  await browser.storage.local.set({ [KEYS_KEY]: { mode: 'locked', vault } satisfies KeyStore });
}

export class LockedError extends Error {
  constructor() {
    super('Your keys are locked. Unlock them first.');
  }
}
export class WrongPasswordError extends Error {
  constructor() {
    super("That password doesn't unlock your keys.");
  }
}

export async function saveKey(provider: ProviderId, key: string): Promise<void> {
  const { keys, state } = await loadKeys();
  if (state === 'locked') throw new LockedError();
  await writeKeys({ ...keys, [provider]: key.trim() });
}

export async function removeKey(provider: ProviderId): Promise<void> {
  const { keys, state } = await loadKeys();
  if (state === 'locked') throw new LockedError();
  const { [provider]: _gone, ...rest } = keys;
  await writeKeys(rest);
  await updatePrefs((p) => {
    const { [provider]: _c, ...checks } = p.checks;
    return { ...p, checks };
  });
}

/** Lock the keys with a password (or change it, when already unlocked). */
export async function setPassword(password: string, iter = PBKDF2_ITERATIONS): Promise<void> {
  if (password.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
  const { keys, state } = await loadKeys();
  if (state === 'locked') throw new LockedError();
  const salt = b64(random(16));
  const aes = await deriveKey(password, unb64(salt), iter);
  const vault = await seal(keys, aes, salt, iter);
  await browser.storage.local.set({ [KEYS_KEY]: { mode: 'locked', vault } satisfies KeyStore });
  await rememberSessionKey(aes);
}

export async function unlock(password: string): Promise<Keys> {
  const s = await readStore();
  if (s.mode !== 'locked' || !s.vault) return clean(s.keys ?? {});
  const aes = await deriveKey(password, unb64(s.vault.salt), s.vault.iter);
  let keys: Keys;
  try {
    keys = await open(s.vault, aes);
  } catch {
    throw new WrongPasswordError(); // AES-GCM's tag check fails for any other password
  }
  await rememberSessionKey(aes);
  return clean(keys);
}

/** Forget the unlocked key now (the keys stay saved, locked). */
export async function lockNow(): Promise<void> {
  await browser.storage.session.remove(SESSION_KEY);
}

/** Back to unencrypted storage (needs the keys unlocked). */
export async function removePassword(): Promise<void> {
  const { keys, state } = await loadKeys();
  if (state === 'locked') throw new LockedError();
  await browser.storage.local.set({ [KEYS_KEY]: { mode: 'plain', keys } satisfies KeyStore });
  await browser.storage.session.remove(SESSION_KEY);
}

/** Delete every key (the way out of a forgotten password). Model choices stay. */
export async function forgetAllKeys(): Promise<void> {
  await browser.storage.local.remove(KEYS_KEY);
  await browser.storage.session.remove(SESSION_KEY);
  await updatePrefs((p) => ({ ...p, checks: {} }));
}

// ---------------------------------------------------------------- preferences
export async function loadPrefs(): Promise<Prefs> {
  const r = await browser.storage.local.get(PREFS_KEY);
  const p = (r[PREFS_KEY] ?? {}) as Partial<Prefs>;
  const dismissed = Array.isArray(p.dismissed) ? p.dismissed.filter((d): d is string => typeof d === 'string') : [];
  return { models: p.models ?? {}, off: p.off ?? [], checks: p.checks ?? {}, askBeforeWeb: p.askBeforeWeb ?? false, dismissed };
}

export async function updatePrefs(change: (p: Prefs) => Prefs): Promise<Prefs> {
  const next = change(await loadPrefs());
  await browser.storage.local.set({ [PREFS_KEY]: next });
  return next;
}

// ---------------------------------------------------------------- choosing models
export function splitChoice(value: string): { provider: ProviderId; model: string } | null {
  const i = value.indexOf(':');
  if (i <= 0 || i === value.length - 1) return null;
  return { provider: value.slice(0, i) as ProviderId, model: value.slice(i + 1) };
}

/** The model each role uses: the user's pick if its provider has a key; else the first provider (in the
 *  catalogue's preference order) with a key and a default for the role. Off roles → 'off'. A role with no
 *  provider is left out: the backend then uses its own default (only the person running it has those keys).
 *  The backup prefers a provider other than the answer model's: its limit is separate. */
export function resolveModels(keys: Keys, prefs: Prefs, catalog: Catalog): Partial<Record<Role, string>> {
  const byId = new Map(catalog.providers.map((p) => [p.id, p]));
  const has = (p: ProviderId) => Boolean(keys[p]);
  const out: Partial<Record<Role, string>> = {};
  for (const role of ROLES) {
    if (!REQUIRED_ROLES.includes(role) && prefs.off.includes(role)) {
      out[role] = 'off';
      continue;
    }
    const picked = prefs.models[role] ? splitChoice(prefs.models[role]!) : null;
    if (picked && has(picked.provider) && byId.get(picked.provider)?.roles.includes(role)) {
      out[role] = `${picked.provider}:${picked.model}`;
      continue;
    }
    let order = [...(catalog.role_preference[role] ?? [])];
    if (role === 'fallback') {
      const answer = out.answer ? splitChoice(out.answer)?.provider : undefined;
      order = order.filter((p) => p !== answer); // a different provider, or no backup
    }
    for (const p of order) {
      const d = byId.get(p)?.defaults[role];
      if (has(p) && d) {
        out[role] = `${p}:${d}`;
        break;
      }
    }
  }
  return out;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Headers for the backend: the keys, and the model chosen for each role. */
export function providerHeaders(keys: Keys, models: Partial<Record<Role, string>>): Record<string, string> {
  const h: Record<string, string> = {};
  for (const [p, k] of Object.entries(keys)) if (k) h[`X-Provider-Key-${cap(p)}`] = k;
  for (const [r, m] of Object.entries(models)) if (m) h[`X-Model-${cap(r)}`] = m;
  return h;
}

/** "gsk_…a91f": enough to recognise a key, never enough to use it. */
export function maskKey(key: string): string {
  const k = key.trim();
  if (k.length <= 10) return '…';
  const head = k.match(/^[A-Za-z]+[-_.]+(?:[A-Za-z0-9]+[-_])?/)?.[0] ?? '';
  return `${head.slice(0, 8)}…${k.slice(-4)}`;
}

/** Spaces, quotes, "Bearer " or a variable name pasted along with the key. Returns the bare key. */
export function cleanPastedKey(text: string): string {
  let k = text.trim().replace(/^["'`]|["'`]$/g, '');
  k = k.replace(/^(?:[A-Z_]+_API_KEY|API_KEY)\s*[=:]\s*/i, '').replace(/^Bearer\s+/i, '');
  return k.trim().replace(/^["'`]|["'`]$/g, '');
}

/** Why a pasted key looks wrong, before asking the provider (a hint only: the provider's check decides). */
export function keyProblem(key: string): string | null {
  if (!key) return null;
  if (/\s/.test(key)) return 'There is a space or a line break inside: copy the key again.';
  if (key.length < 8) return 'That looks too short for a key.';
  if (key.length > 512) return 'That looks too long for a key.';
  if (!/^[A-Za-z0-9._\-:+/=]+$/.test(key)) return 'That has characters a key never has: copy the key again.';
  return null;
}

/** Models offered for a role, from the key's last check: chat models for chat roles; for embeddings, only the
 *  models the database can store (catalog.embed_models), whether or not the provider listed them. */
export function modelsFor(role: Role, check: SavedCheck | undefined, provider?: ProviderId, catalog?: Catalog): ModelInfo[] {
  const all = check?.models ?? [];
  if (role === 'embed') {
    return Object.entries(catalog?.embed_models ?? {})
      .filter(([, p]) => p === provider)
      .map(([id]) => ({ id, embed: true }));
  }
  if (role === 'rerank') return all.filter((m) => m.id.includes('rerank'));
  if (role === 'web') return [];
  const chat = all.filter((m) => !m.embed && !m.id.includes('rerank'));
  if (role === 'vision') return chat.filter((m) => m.vision !== false);
  if (role === 'helper') return chat.filter((m) => m.structured !== false);
  return chat;
}
