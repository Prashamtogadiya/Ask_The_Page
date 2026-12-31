// Connecting the panel to a backend: AskThePage Cloud (sign in with Google: a few free
// questions a day, unlimited with your own keys) or your own backend (self-hosted: its access token). Plus the
// account section in Settings (free questions left, sign out, delete my data).
import { ArrowLeft, Cloud, Loader2, LogOut, Server, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { deleteMyData, getMe, type FreeStatus } from '@/lib/api';
import {
  CLOUD_URL,
  cloudSignInInfo,
  getConnection,
  type Mode,
  SELF_URL,
  SignInCancelled,
  signInToCloud,
  signOut,
  connectOwnBackend,
} from '@/lib/connection';
import { cn } from '@/lib/utils';

const PRIVACY_URL = browser.runtime.getURL('/privacy.html');

function OwnBackendForm({ onConnected }: { onConnected: () => void }) {
  const [value, setValue] = useState('');
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void connectOwnBackend(value).then(onConnected);
      }}
    >
      <p className="text-xs text-muted-foreground">
        Paste the access token your backend printed (<code className="rounded bg-muted px-1">docker compose logs backend</code>
        ), or the <code className="rounded bg-muted px-1">API_TOKEN</code> from <code className="rounded bg-muted px-1">backend\.env</code>.
      </p>
      <Input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="API_TOKEN" aria-label="Access token" />
      <Button type="submit" variant="outline" disabled={value.trim().length < 16}>
        Save
      </Button>
    </form>
  );
}

function CloudSignIn({ onConnected }: { onConnected: () => void }) {
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<{ clientId: string | null; freePerDay: number | null } | null | undefined>(undefined);
  useEffect(() => void cloudSignInInfo().then(setInfo), []);

  const signIn = async () => {
    if (!info?.clientId) return;
    setBusy(true);
    setError(null);
    try {
      await signInToCloud(info.clientId);
      onConnected();
    } catch (e) {
      if (!(e instanceof SignInCancelled)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        Nothing to install. {info?.freePerDay ? `${info.freePerDay} free questions a day` : 'Free questions every day'}; add your own AI key
        any time to ask without limits.
      </p>
      <label className="flex items-start gap-2 text-xs leading-snug">
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-0.5" />
        <span>
          I'm 18 or older and I accept the{' '}
          <a href={PRIVACY_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2">
            terms and privacy policy
          </a>
          . Pages I choose to use are sent to AskThePage and to the AI providers that answer.
        </span>
      </label>
      {info === null && <p className="text-xs text-destructive">AskThePage Cloud can't be reached right now. Try again in a moment.</p>}
      {info && !info.clientId && <p className="text-xs text-destructive">Sign-in isn't set up on the cloud yet.</p>}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <Button disabled={!agree || busy || !info?.clientId} onClick={() => void signIn()}>
        {busy ? <Loader2 className="animate-spin" /> : <Cloud />}
        Sign in with Google
      </Button>
      <p className="text-[11px] text-muted-foreground">Google only tells us an account id: not your email or name.</p>
    </div>
  );
}

/** The first screen: how to connect. */
/** onCancel: shown when changing a working connection; nothing is removed until a new one is saved, so Cancel goes back. */
export function ConnectScreen({ onConnected, onCancel }: { onConnected: () => void; onCancel?: () => void }) {
  const [own, setOwn] = useState(!CLOUD_URL);
  return (
    <main className="flex h-screen flex-col justify-center gap-3 overflow-y-auto p-5">
      <Card className="gap-4 py-6">
        <CardHeader className="px-6">
          <CardTitle className="text-lg">Connect AskThePage</CardTitle>
          <CardDescription>Choose where your questions are answered. You can change it later in Settings.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 px-6">
          {CLOUD_URL && (
            <section className={cn('flex flex-col gap-2 rounded-xl border p-3', !own && 'border-brand/50')}>
              <button type="button" onClick={() => setOwn(false)} className="flex items-center gap-2 text-left text-sm font-medium">
                <Cloud className="size-4" />
                AskThePage Cloud
                <span className="ml-auto text-[11px] font-normal text-muted-foreground">easiest</span>
              </button>
              {!own && <CloudSignIn onConnected={onConnected} />}
            </section>
          )}
          <section className={cn('flex flex-col gap-2 rounded-xl border p-3', own && 'border-brand/50')}>
            <button type="button" onClick={() => setOwn(true)} className="flex items-center gap-2 text-left text-sm font-medium">
              <Server className="size-4" />
              My own backend
              <span className="ml-auto text-[11px] font-normal text-muted-foreground">self-hosted</span>
            </button>
            {own && <OwnBackendForm onConnected={onConnected} />}
          </section>
          {onCancel && (
            <Button variant="ghost" size="sm" className="self-start" onClick={onCancel}>
              <ArrowLeft />
              Cancel, keep my current connection
            </Button>
          )}
        </CardContent>
      </Card>
    </main>
  );
}

/** Settings → Account: where you're connected; on the cloud, today's free questions, sign out, delete my data. */
export function AccountSection({ onDisconnected, onSwitch }: { onDisconnected: () => void; onSwitch: () => void }) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [free, setFree] = useState<FreeStatus | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void getConnection().then((c) => {
      setMode(c?.mode ?? null);
      if (c?.mode === 'cloud')
        void getMe()
          .then((m) => setFree(m.free ?? null))
          .catch(() => undefined);
    });
  }, []);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteMyData();
      await signOut();
      onDisconnected();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'self')
    return (
      <div className="flex flex-col gap-2 text-xs">
        <p>
          Connected to <span className="font-medium">your own backend</span> at <code className="rounded bg-muted px-1">{SELF_URL}</code>.
        </p>
        <div className="flex gap-2">
          <Button size="xs" variant="outline" onClick={onSwitch}>
            <LogOut />
            {CLOUD_URL ? 'Switch backend' : 'Change access token'}
          </Button>
        </div>
      </div>
    );
  if (mode !== 'cloud') return null;
  return (
    <div className="flex flex-col gap-2 text-xs">
      <p>
        Signed in to <span className="font-medium">AskThePage Cloud</span> with Google.
      </p>
      {free && (
        <div className="rounded-lg bg-muted/60 p-2.5">
          <p>
            Free questions today:{' '}
            <span className="font-medium tabular-nums">{Math.max(0, free.questions_per_day - free.questions_used)}</span> of{' '}
            {free.questions_per_day} left · pages: {Math.max(0, free.pages_per_day - free.pages_used)} of {free.pages_per_day}
          </p>
          <p className="mt-0.5 text-muted-foreground">With your own AI keys (above), questions don't count.</p>
        </div>
      )}
      {error && <p className="text-destructive">{error}</p>}
      {confirm ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>Delete your pages, conversations and account from AskThePage Cloud?</span>
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? <Loader2 className="animate-spin" /> : <Trash2 />}
            Delete everything
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setConfirm(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="xs" variant="outline" onClick={() => void signOut().then(onDisconnected)}>
            <LogOut />
            Sign out
          </Button>
          <Button size="xs" variant="ghost" className="text-destructive" onClick={() => setConfirm(true)}>
            <Trash2 />
            Delete my data
          </Button>
        </div>
      )}
    </div>
  );
}
