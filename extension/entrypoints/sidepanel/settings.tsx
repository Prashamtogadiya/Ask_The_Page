// Settings for your own AI providers: keys (with a guided "get a key" walkthrough and a live check), the model for
// each job, and the optional password lock. Plus the first-run setup and the unlock screen.
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  ExternalLink,
  KeyRound,
  Loader2,
  Lock,
  LockOpen,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import { ApiError, checkKey, getCatalog, type Health, UnauthorizedError } from '@/lib/api';
import {
  type Catalog,
  cleanPastedKey,
  forgetAllKeys,
  KEYS_KEY,
  keyProblem,
  type Keys,
  loadKeys,
  loadPrefs,
  lockNow,
  type LockState,
  maskKey,
  MIN_PASSWORD,
  modelsFor,
  PREFS_KEY,
  type Prefs,
  type ProviderId,
  type ProviderInfo,
  removeKey,
  removePassword,
  REQUIRED_ROLES,
  resolveModels,
  type Role,
  ROLES,
  saveKey,
  type SavedCheck,
  SESSION_KEY,
  setPassword,
  splitChoice,
  unlock,
  updatePrefs,
  WrongPasswordError,
} from '@/lib/providers';
import { cn, glass } from '@/lib/utils';
import { AccountSection } from './connect';

// ---------------------------------------------------------------- state
export interface ProviderState {
  ready: boolean;
  catalog: Catalog | null;
  keys: Keys;
  lock: LockState;
  prefs: Prefs;
  /** the model each job will use (user's pick or a provider default); missing = the backend's own default */
  models: Partial<Record<Role, string>>;
  reload: () => Promise<void>;
}

/** Keys, lock state, preferences and the catalogue, kept in step with storage (another panel window, or the
 *  browser locking the keys on restart). */
export function useProviders(): ProviderState {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [keys, setKeys] = useState<Keys>({});
  const [lock, setLock] = useState<LockState>('plain');
  const [prefs, setPrefs] = useState<Prefs>({ models: {}, off: [], checks: {} });
  const [ready, setReady] = useState(false);

  const reload = useCallback(async () => {
    const [k, p] = await Promise.all([loadKeys(), loadPrefs()]);
    setKeys(k.keys);
    setLock(k.state);
    setPrefs(p);
    setReady(true);
  }, []);

  useEffect(() => {
    void reload();
    void getCatalog().then(setCatalog);
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if ((area === 'local' && (KEYS_KEY in changes || PREFS_KEY in changes)) || (area === 'session' && SESSION_KEY in changes))
        void reload();
    };
    browser.storage.onChanged.addListener(onChanged);
    return () => browser.storage.onChanged.removeListener(onChanged);
  }, [reload]);

  const models = useMemo(() => (catalog ? resolveModels(keys, prefs, catalog) : {}), [catalog, keys, prefs]);
  // also fetches the catalogue again (after the access token is saved, or the backend comes back)
  const reloadAll = useCallback(async () => {
    setCatalog(await getCatalog(true));
    await reload();
  }, [reload]);
  return { ready, catalog, keys, lock, prefs, models, reload: reloadAll };
}

/** Can the panel answer questions? With a key of the user's, or this backend's own keys. */
export function canAnswer(p: ProviderState, health: Health | null): boolean {
  return Boolean(p.models.answer) || Boolean(health?.installation_roles?.answer);
}

const providerName = (catalog: Catalog | null, id: string) => catalog?.providers.find((p) => p.id === id)?.name ?? id;

/** "Groq · openai/gpt-oss-120b" */
function describeChoice(catalog: Catalog | null, value: string | undefined): string {
  if (!value) return 'Backend default';
  if (value === 'off') return 'Off';
  const c = splitChoice(value);
  return c ? `${providerName(catalog, c.provider)} · ${c.model}` : value;
}

// ---------------------------------------------------------------- status badge
const STATUS: Record<string, { label: string; className: string }> = {
  valid: { label: 'Works', className: 'border-transparent bg-success/15 text-success' },
  rate_limited: { label: 'Works · busy now', className: 'border-transparent bg-success/15 text-success' },
  no_credit: { label: 'No credit', className: 'border-amber-400/40 bg-amber-400/10 text-amber-700 dark:text-amber-300' },
  invalid: { label: 'Rejected', className: 'border-destructive/30 bg-destructive/10 text-destructive' },
  unreachable: { label: 'Not checked', className: 'text-muted-foreground' },
  error: { label: 'Not checked', className: 'text-muted-foreground' },
};

function KeyStatusBadge({ check }: { check?: SavedCheck }) {
  const s = STATUS[check?.status ?? 'unreachable']!;
  return (
    <Badge variant="outline" className={cn('h-5 text-xs', s.className)}>
      {s.label}
    </Badge>
  );
}

// ---------------------------------------------------------------- adding a key
type Phase =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'saved'; message: string }
  | { kind: 'failed'; message: string; canSaveAnyway: boolean };

function KeyEntry(props: { provider: ProviderInfo; onSaved: () => void; autoFocus?: boolean }) {
  const { provider } = props;
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const key = cleanPastedKey(value);
  const problem = keyProblem(key);

  const store = async (check: SavedCheck) => {
    await saveKey(provider.id, key);
    await updatePrefs((p) => ({ ...p, checks: { ...p.checks, [provider.id]: check } }));
    setValue('');
    props.onSaved();
  };

  const submit = async () => {
    if (!key || problem) return;
    setPhase({ kind: 'checking' });
    try {
      const r = await checkKey(provider.id, key);
      const saved: SavedCheck = { status: r.status, message: r.message, at: Date.now(), models: r.models, details: r.details };
      if (r.status === 'valid' || r.status === 'rate_limited' || r.status === 'no_credit') {
        await store(saved);
        setPhase({ kind: 'saved', message: `Saved. ${r.message}` });
      } else if (r.status === 'invalid') {
        setPhase({ kind: 'failed', message: r.message, canSaveAnyway: false });
      } else {
        setPhase({ kind: 'failed', message: r.message, canSaveAnyway: true });
      }
    } catch (e) {
      const message =
        e instanceof UnauthorizedError
          ? "The backend's access token is wrong, so the key can't be checked."
          : e instanceof ApiError
            ? e.message
            : "Couldn't reach the backend to check the key.";
      setPhase({ kind: 'failed', message, canSaveAnyway: true });
    }
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="relative">
        <Input
          type={show ? 'text' : 'password'}
          value={value}
          autoFocus={props.autoFocus}
          autoComplete="off"
          spellCheck={false}
          aria-label={`${provider.name} API key`}
          aria-invalid={Boolean(problem)}
          placeholder={`Paste your ${provider.name} key (${provider.key_hint})`}
          onChange={(e) => {
            setValue(e.target.value);
            if (phase.kind !== 'checking') setPhase({ kind: 'idle' });
          }}
          className="pr-9 font-mono text-xs"
        />
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          aria-label={show ? 'Hide key' : 'Show key'}
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
        >
          {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={!key || Boolean(problem) || phase.kind === 'checking'}>
          {phase.kind === 'checking' ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
          {phase.kind === 'checking' ? 'Checking…' : 'Check & save'}
        </Button>
        {phase.kind === 'failed' && phase.canSaveAnyway && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              void store({ status: 'unreachable', message: 'Saved without a check.', at: Date.now(), models: [] }).then(() =>
                setPhase({ kind: 'saved', message: 'Saved without a check. It will be checked when you ask a question.' }),
              )
            }
          >
            Save anyway
          </Button>
        )}
      </div>
      {phase.kind === 'failed' && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
          <AlertCircle className="mt-px size-3.5 shrink-0" />
          {phase.message}
        </p>
      )}
      {phase.kind === 'saved' && (
        <p role="status" className="flex items-start gap-1.5 text-xs text-success">
          <Check className="mt-px size-3.5 shrink-0" />
          {phase.message}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        The key is checked with {provider.name} through your backend, then kept in this browser only. It goes nowhere else.
      </p>
    </form>
  );
}

/** How to get a key: the provider's own steps, the free tier, and what to know first. */
function KeyGuide({ provider }: { provider: ProviderInfo }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-muted/60 p-3 text-xs">
      <ol className="flex list-decimal flex-col gap-1 pl-4">
        {provider.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <Button asChild size="xs" variant="outline" className="self-start">
        <a href={provider.key_url} target="_blank" rel="noreferrer">
          <ExternalLink />
          Open {new URL(provider.key_url).hostname}
        </a>
      </Button>
      <p className="text-muted-foreground">
        <span className="font-medium text-foreground">Cost:</span> {provider.free_tier}
      </p>
      {provider.notes.map((n) => (
        <p key={n} className="text-muted-foreground">
          {n}
        </p>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- one provider
function ProviderCard(props: { provider: ProviderInfo; state: ProviderState; open?: boolean; onToggle?: () => void }) {
  const { provider, state } = props;
  const key = state.keys[provider.id];
  const check = state.prefs.checks[provider.id];
  const [replacing, setReplacing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const used = ROLES.filter((r) => state.models[r] && state.models[r] !== 'off' && splitChoice(state.models[r]!)?.provider === provider.id);

  const recheck = async () => {
    if (!key) return;
    setRechecking(true);
    try {
      const r = await checkKey(provider.id, key);
      await updatePrefs((p) => ({
        ...p,
        checks: {
          ...p.checks,
          [provider.id]: { status: r.status, message: r.message, at: Date.now(), models: r.models, details: r.details },
        },
      }));
    } catch {
      /* the badge keeps its last state; the backend banner explains an offline backend */
    } finally {
      setRechecking(false);
    }
  };

  return (
    <Collapsible
      open={props.open}
      onOpenChange={() => props.onToggle?.()}
      className={cn('rounded-xl border bg-background/60 transition-colors', props.open && 'border-brand/40')}
    >
      <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
        <span className="flex-1 text-sm font-medium">{provider.name}</span>
        {key ? <KeyStatusBadge check={check} /> : <span className="text-xs text-muted-foreground">No key</span>}
      </CollapsibleTrigger>
      {!props.open && key && used.length > 0 && (
        <p className="-mt-1 px-9 pb-2 text-xs text-muted-foreground">
          Used for: {used.map((r) => state.catalog?.roles[r]?.label ?? r).join(', ')}
        </p>
      )}
      <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down motion-reduce:animate-none">
        <div className="flex flex-col gap-3 px-3 pb-3">
          {key && !replacing ? (
            <>
              <div className="flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-2">
                <KeyRound className="size-3.5 text-muted-foreground" />
                <code className="flex-1 truncate text-xs">{maskKey(key)}</code>
              </div>
              {check && check.status !== 'valid' && <p className="text-xs text-muted-foreground">{check.message}</p>}
              <div className="flex flex-wrap gap-2">
                <Button size="xs" variant="outline" disabled={rechecking} onClick={() => void recheck()}>
                  {rechecking ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                  Check again
                </Button>
                <Button size="xs" variant="outline" onClick={() => setReplacing(true)}>
                  Replace
                </Button>
                {confirmRemove ? (
                  <>
                    <Button size="xs" variant="destructive" onClick={() => void removeKey(provider.id).then(() => setConfirmRemove(false))}>
                      Remove key
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setConfirmRemove(false)}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button size="xs" variant="ghost" onClick={() => setConfirmRemove(true)}>
                    <Trash2 />
                    Remove
                  </Button>
                )}
              </div>
            </>
          ) : (
            <>
              <KeyGuide provider={provider} />
              <KeyEntry provider={provider} autoFocus={replacing} onSaved={() => setReplacing(false)} />
              {replacing && (
                <Button size="xs" variant="ghost" className="self-start" onClick={() => setReplacing(false)}>
                  Keep the current key
                </Button>
              )}
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

// ---------------------------------------------------------------- model per job
const selectClass =
  'h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-xs shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30';

function RoleRow({ role, state, installation, cloud }: { role: Role; state: ProviderState; installation?: boolean; cloud?: boolean }) {
  const builtIn = cloud ? "AskThePage Cloud's free questions" : "the backend's own key";
  const { catalog, keys, prefs } = state;
  const info = catalog?.roles[role];
  const required = REQUIRED_ROLES.includes(role);
  const off = !required && prefs.off.includes(role);
  const current = state.models[role];
  const currentChoice = current && current !== 'off' ? splitChoice(current) : null;
  const candidates = (catalog?.providers ?? []).filter((p) => p.roles.includes(role) && keys[p.id]);
  const [custom, setCustom] = useState(false);
  const [customId, setCustomId] = useState('');
  if (!catalog || !info) return null;

  const pick = (value: string | null) =>
    void updatePrefs((p) => {
      const models = { ...p.models };
      if (value) models[role] = value;
      else delete models[role];
      return { ...p, models };
    });
  const setOff = (v: boolean) =>
    void updatePrefs((p) => ({ ...p, off: v ? [...new Set([...p.off, role])] : p.off.filter((r) => r !== role) }));

  const provider = currentChoice ? catalog.providers.find((p) => p.id === currentChoice.provider) : undefined;
  const listed = provider ? modelsFor(role, prefs.checks[provider.id], provider.id, catalog) : [];
  const recommended = provider?.defaults[role];
  const ids = [...new Set([recommended, currentChoice?.model, ...listed.map((m) => m.id)].filter(Boolean) as string[])];
  const freeIds = new Set(listed.filter((m) => m.free).map((m) => m.id));

  return (
    <div className="flex flex-col gap-1.5 border-t py-3 first:border-t-0">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-sm font-medium">{info.label}</span>
        {!required && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            {off ? 'Off' : 'On'}
            <Switch
              checked={!off}
              onCheckedChange={(on) => setOff(!on)}
              aria-label={`${info.label} on`}
              className="data-[state=checked]:bg-brand"
            />
          </label>
        )}
      </div>
      <p className="text-xs leading-snug text-muted-foreground">{info.about}</p>
      {off && info.when_off && <p className="text-xs leading-snug font-medium text-foreground/80">{info.when_off}</p>}
      {role === 'web' && !off && (
        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={prefs.askBeforeWeb ?? false}
            onChange={(e) => void updatePrefs((p) => ({ ...p, askBeforeWeb: e.target.checked }))}
          />
          <span>
            Ask me before each search or link read
            <span className="block text-xs text-muted-foreground">Unchecked: it searches when needed and shows each step as it goes.</span>
          </span>
        </label>
      )}
      {off ? null : candidates.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {current
            ? `Using ${describeChoice(catalog, current)}.`
            : installation
              ? `Uses ${builtIn}. Or add a key from: `
              : 'Needs a key from: '}
          {!current &&
            catalog.providers
              .filter((p) => p.roles.includes(role))
              .map((p) => p.name)
              .join(', ')}
        </p>
      ) : (
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-1.5">
          <select
            aria-label={`${info.label}: provider`}
            className={selectClass}
            value={currentChoice?.provider ?? ''}
            onChange={(e) => {
              const p = catalog.providers.find((x) => x.id === e.target.value);
              setCustom(false);
              pick(p?.defaults[role] ? `${p.id}:${p.defaults[role]}` : null);
            }}
          >
            {!currentChoice && <option value="">{installation ? (cloud ? 'Free questions' : "Backend's own key") : 'Not set'}</option>}
            {candidates.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {custom ? (
            <form
              className="flex gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                const id = customId.trim();
                if (provider && /^[A-Za-z0-9._\-/:@]{1,200}$/.test(id)) {
                  pick(`${provider.id}:${id}`);
                  setCustom(false);
                }
              }}
            >
              <Input
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="model id"
                aria-label={`${info.label}: model id`}
                className="h-8 text-xs"
                autoFocus
              />
              <Button size="xs" type="submit" className="h-8">
                Use
              </Button>
            </form>
          ) : (
            <select
              aria-label={`${info.label}: model`}
              className={selectClass}
              disabled={!provider || role === 'web'}
              value={currentChoice?.model ?? ''}
              aria-placeholder="Pick a provider first"
              onChange={(e) => {
                if (e.target.value === '__custom') {
                  setCustomId(currentChoice?.model ?? '');
                  setCustom(true);
                } else if (provider) pick(`${provider.id}:${e.target.value}`);
              }}
            >
              {!provider && <option value="">Pick a provider first</option>}
              {ids.map((id) => (
                <option key={id} value={id}>
                  {id}
                  {id === recommended ? ' (recommended)' : freeIds.has(id) ? ' (free)' : ''}
                </option>
              ))}
              {role !== 'web' && role !== 'embed' && role !== 'rerank' && <option value="__custom">Other model id…</option>}
            </select>
          )}
        </div>
      )}
      {!off && !prefs.models[role] && current && candidates.length > 0 && (
        <p className="text-xs text-muted-foreground">Chosen automatically.</p>
      )}
      {!off && role === 'fallback' && !current && candidates.length > 0 && (
        <p className="text-xs text-muted-foreground">
          A backup works best from another provider (its limits are separate). Add one above, or pick{' '}
          {candidates.map((p) => p.name).join(' or ')} here to use another of its models.
        </p>
      )}
      {role === 'embed' && !off && (
        <p className="text-xs text-muted-foreground">
          Pages keep the model they were indexed with; changing it applies to pages you index next.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- password lock
function LockSection({ state }: { state: ProviderState }) {
  const [mode, setMode] = useState<'idle' | 'set' | 'forget'>('idle');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = state.lock !== 'plain';

  const submit = async () => {
    setError(null);
    if (pw.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters.`);
    if (pw !== pw2) return setError("The two passwords don't match.");
    setBusy(true);
    try {
      await setPassword(pw);
      setMode('idle');
      setPw('');
      setPw2('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-2">
        {locked ? <Lock className="mt-0.5 size-4 text-success" /> : <LockOpen className="mt-0.5 size-4 text-muted-foreground" />}
        <p className="flex-1 text-xs leading-snug">
          {locked
            ? 'Your keys are encrypted with your password. They stay unlocked until you close the browser.'
            : "Your keys are saved in this browser without encryption: other websites and extensions can't read them, but anyone using this computer account could."}
        </p>
      </div>
      {mode === 'set' ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            type="password"
            autoComplete="new-password"
            placeholder={`New password (${MIN_PASSWORD}+ characters)`}
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            className="h-8 text-xs"
            autoFocus
          />
          <Input
            type="password"
            autoComplete="new-password"
            placeholder="Repeat it"
            value={pw2}
            onChange={(e) => setPw2(e.target.value)}
            className="h-8 text-xs"
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
          <p className="text-xs text-muted-foreground">There's no way to recover it: if you forget it, you paste your keys again.</p>
          <div className="flex gap-2">
            <Button size="xs" type="submit" disabled={busy}>
              {busy ? <Loader2 className="animate-spin" /> : <Lock />}
              {locked ? 'Change password' : 'Lock with this password'}
            </Button>
            <Button size="xs" type="button" variant="ghost" onClick={() => setMode('idle')}>
              Cancel
            </Button>
          </div>
        </form>
      ) : mode === 'forget' ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs">Delete every saved key from this browser?</span>
          <Button size="xs" variant="destructive" onClick={() => void forgetAllKeys().then(() => setMode('idle'))}>
            Delete keys
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setMode('idle')}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="xs" variant="outline" onClick={() => setMode('set')}>
            <Lock />
            {locked ? 'Change password' : 'Lock with a password'}
          </Button>
          {locked && (
            <>
              <Button size="xs" variant="outline" onClick={() => void lockNow()}>
                Lock now
              </Button>
              <Button size="xs" variant="ghost" onClick={() => void removePassword()}>
                Remove password
              </Button>
            </>
          )}
          {Object.keys(state.keys).length > 0 && (
            <Button size="xs" variant="ghost" className="text-destructive" onClick={() => setMode('forget')}>
              <Trash2 />
              Forget all keys
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the settings screen
function Section(props: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className={cn(glass, 'flex flex-col gap-3 rounded-2xl p-4')}>
      <div>
        <h2 className="text-sm font-semibold">{props.title}</h2>
        {props.description && <p className="mt-0.5 text-xs text-muted-foreground">{props.description}</p>}
      </div>
      {props.children}
    </section>
  );
}

export function SettingsView(props: {
  state: ProviderState;
  onClose: () => void;
  focus?: ProviderId | null;
  /** jobs the backend can do with its own keys (health.installation_roles) */
  installation?: Partial<Record<Role, boolean>>;
  /** signed out, or switching backend: back to the connect screen */
  onDisconnected?: () => void;
  onSwitch?: () => void; // change where questions are answered, keeping the current connection until a new one is saved
  cloud?: boolean; // connected to AskThePage Cloud
}) {
  const { state, onClose } = props;
  const [open, setOpen] = useState<ProviderId | null>(props.focus ?? null);
  useEffect(() => setOpen(props.focus ?? null), [props.focus]);
  const catalog = state.catalog;
  const back = useRef<HTMLButtonElement>(null);

  // Focus moves in (unless a provider was opened for a key: its field takes focus). App.tsx puts it back on close.
  useEffect(() => {
    if (!props.focus) back.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  return (
    <div
      data-settings
      role="dialog"
      aria-modal="true"
      aria-label="Settings: AI providers and keys"
      className="absolute inset-0 z-40 flex flex-col bg-background/70 backdrop-blur-xl"
      onKeyDown={(e) => {
        // Escape goes back to the chat, unless it's closing something inside first (a native select's list)
        if (e.key === 'Escape' && !e.defaultPrevented && !(e.target instanceof HTMLSelectElement)) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="glass-bar flex h-12 shrink-0 items-center gap-2 px-2">
        <Button ref={back} variant="ghost" size="icon-sm" onClick={onClose} aria-label="Back to the chat">
          <ArrowLeft />
        </Button>
        <span className="text-[15px] font-semibold tracking-tight">AI providers & keys</span>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-3 pb-8">
          {!catalog ? (
            <Alert>
              <AlertCircle />
              <AlertTitle>Can't load the provider list</AlertTitle>
              <AlertDescription>Start the backend, then open this page again.</AlertDescription>
            </Alert>
          ) : state.lock === 'locked' ? (
            <UnlockCard />
          ) : (
            <>
              <Section
                title="Your keys"
                description="Use your own accounts. Each key is yours: it's used only for your questions and never shared."
              >
                <div className="flex flex-col gap-2">
                  {catalog.providers.map((p) => (
                    <ProviderCard
                      key={p.id}
                      provider={p}
                      state={state}
                      open={open === p.id}
                      onToggle={() => setOpen(open === p.id ? null : p.id)}
                    />
                  ))}
                </div>
              </Section>
              <Section title="Models" description="Which model does each job. Pick from the providers you have keys for.">
                <div className="flex flex-col">
                  {ROLES.map((r) => (
                    <RoleRow key={r} role={r} state={state} installation={props.installation?.[r]} cloud={props.cloud} />
                  ))}
                </div>
              </Section>
              <Section title="Security">
                <LockSection state={state} />
              </Section>
              <Section title="Account">
                <AccountSection onDisconnected={props.onDisconnected ?? (() => undefined)} onSwitch={props.onSwitch ?? (() => undefined)} />
              </Section>
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

// ---------------------------------------------------------------- unlock and first-run setup
export function UnlockCard() {
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [forget, setForget] = useState(false);
  return (
    <Card className={cn(glass, 'gap-4 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className="flex items-center gap-2 text-[15px]">
          <Lock className="size-4" />
          Unlock your keys
        </CardTitle>
        <CardDescription>Your AI provider keys are locked with your password.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-5">
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            unlock(pw)
              .catch((err: unknown) => setError(err instanceof WrongPasswordError ? err.message : String(err)))
              .finally(() => setBusy(false));
          }}
        >
          <Input
            type="password"
            autoComplete="current-password"
            placeholder="Password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            autoFocus
            aria-label="Password"
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
          <Button type="submit" size="sm" disabled={!pw || busy}>
            {busy ? <Loader2 className="animate-spin" /> : <LockOpen />}
            Unlock
          </Button>
        </form>
        {forget ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="text-xs">Delete the locked keys and paste them again?</span>
            <Button size="xs" variant="destructive" onClick={() => void forgetAllKeys()}>
              Delete keys
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setForget(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button size="xs" variant="ghost" className="self-start text-muted-foreground" onClick={() => setForget(true)}>
            Forgot the password?
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/** First run: choose who answers, get a key with the provider's own steps, paste it, done. */
export function SetupCard(props: { state: ProviderState; onOpenSettings: () => void }) {
  const { state } = props;
  const [chosen, setChosen] = useState<ProviderId | null>(null);
  const catalog = state.catalog;
  if (!catalog)
    return (
      <Card className={cn(glass, 'gap-3 py-5')}>
        <CardHeader className="px-5">
          <CardTitle className="text-[15px]">Set up your AI provider</CardTitle>
          <CardDescription>Start the backend first: it checks your key with the provider.</CardDescription>
        </CardHeader>
      </Card>
    );
  const chat = catalog.providers.filter((p) => p.roles.includes('answer'));
  const provider = chat.find((p) => p.id === chosen);
  const free = (p: ProviderInfo) => !/^No free tier/i.test(p.free_tier);
  return (
    <Card className={cn(glass, 'gap-4 py-5')}>
      <CardHeader className="px-5">
        <CardTitle className="text-[15px]">Choose who answers your questions</CardTitle>
        <CardDescription>AskThePage uses your own account with an AI provider. Pick one; you can add more later.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-5">
        {!provider ? (
          <div className="grid gap-2">
            {chat.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setChosen(p.id)}
                className="flex items-center gap-2 rounded-xl border bg-background/60 px-3 py-2.5 text-left transition-colors hover:border-brand/50"
              >
                <span className="flex-1">
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="block text-xs text-muted-foreground">{p.tagline || p.free_tier}</span>
                </span>
                <Badge variant={free(p) ? 'secondary' : 'outline'} className="h-5 shrink-0 text-xs">
                  {free(p) ? 'Free tier' : 'Paid'}
                </Badge>
              </button>
            ))}
          </div>
        ) : (
          <>
            <Button size="xs" variant="ghost" className="self-start" onClick={() => setChosen(null)}>
              <ArrowLeft />
              Other providers
            </Button>
            <div className="text-sm font-medium">{provider.name}</div>
            <KeyGuide provider={provider} />
            <KeyEntry provider={provider} autoFocus onSaved={() => undefined} />
            {!provider.roles.includes('embed') && (
              <p className="text-xs text-muted-foreground">
                Tip: {provider.name} has no embeddings. For long pages, also add a Gemini, Jina or OpenAI key in Settings to search them by
                meaning (keyword search works without one).
              </p>
            )}
          </>
        )}
        <Button size="xs" variant="ghost" className="self-start text-muted-foreground" onClick={props.onOpenSettings}>
          All providers and settings
        </Button>
      </CardContent>
    </Card>
  );
}
