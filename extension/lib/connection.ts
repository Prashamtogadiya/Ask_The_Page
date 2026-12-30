// Which backend the panel talks to, and how it proves who it is (PROJECT_PLAN.md §24.5b).
//
//   self   your own backend (self-hosted, http://127.0.0.1:8000): the access token it printed (X-API-Token)
//   cloud  AskThePage Cloud (WXT_CLOUD_URL): sign in with Google → a session token (Authorization: Bearer …);
//          a few free questions a day on the cloud's keys, unlimited with your own keys
//
// Sign-in: Google OpenID Connect in Chrome's own sign-in window (chrome.identity.launchWebAuthFlow), asking only for
// "openid" (no email, no profile). The ID token is bound to a one-time nonce, which the backend checks, so a token
// captured elsewhere can't be replayed. The backend keeps a pseudonymous id, never the email.

import { pruneConversations } from '@/lib/history';

export type Mode = 'self' | 'cloud';

export interface Connection {
  mode: Mode;
  session?: { token: string; expiresAt: string }; // cloud only
}

export const CONNECTION_KEY = 'connection';
export const TOKEN_KEY = 'apiToken'; // self: the backend's access token
export const SELF_URL: string = import.meta.env.WXT_BACKEND_URL || 'http://127.0.0.1:8000';
export const CLOUD_URL: string = import.meta.env.WXT_CLOUD_URL || '';
export const TERMS_VERSION = '2026-12-30';

/** The saved connection. Before this existed, a saved access token meant "self". */
export async function getConnection(): Promise<Connection | null> {
  const r = await browser.storage.local.get([CONNECTION_KEY, TOKEN_KEY]);
  const c = r[CONNECTION_KEY] as Connection | undefined;
  if (c?.mode === 'cloud' && CLOUD_URL) return c;
  if (c?.mode === 'self' || r[TOKEN_KEY]) return { mode: 'self' };
  return null;
}

export async function baseUrl(): Promise<string> {
  return (await getConnection())?.mode === 'cloud' ? CLOUD_URL : SELF_URL;
}

/** The auth header for the current connection (none: not connected yet, or the session expired). */
export async function authHeader(): Promise<Record<string, string>> {
  const c = await getConnection();
  if (c?.mode === 'cloud') {
    const s = c.session;
    return s && Date.parse(s.expiresAt) > Date.now() ? { Authorization: `Bearer ${s.token}` } : {};
  }
  const r = await browser.storage.local.get(TOKEN_KEY);
  return { 'X-API-Token': (r[TOKEN_KEY] as string | undefined) ?? '' };
}

/** Connected: a token for your own backend, or an unexpired cloud session. */
export async function isConnected(): Promise<boolean> {
  const c = await getConnection();
  if (!c) return false;
  if (c.mode === 'cloud') return Boolean(c.session && Date.parse(c.session.expiresAt) > Date.now());
  return Boolean((await browser.storage.local.get(TOKEN_KEY))[TOKEN_KEY]);
}

export async function useOwnBackend(token: string): Promise<void> {
  await browser.storage.local.set({ [TOKEN_KEY]: token.trim(), [CONNECTION_KEY]: { mode: 'self' } satisfies Connection });
}

export async function signOut(): Promise<void> {
  await browser.storage.local.remove(CONNECTION_KEY);
  await pruneConversations(0); // the next person at this computer doesn't get to read them
}

export class SignInCancelled extends Error {
  constructor() {
    super('Sign-in was cancelled.');
  }
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Google's sign-in window → an ID token for our client, bound to a fresh nonce. */
export async function googleIdToken(clientId: string): Promise<{ idToken: string; nonce: string }> {
  const nonce = randomHex(16);
  if (import.meta.env.MODE === 'e2e') {
    // the end-to-end build talks to a fake Google (backend/scripts/e2e_server.py); removed from real builds
    return { idToken: `good:e2e-user:${nonce}`, nonce };
  }
  const redirect = browser.identity.getRedirectURL(); // https://<extension id>.chromiumapp.org/
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'id_token',
    redirect_uri: redirect,
    scope: 'openid',
    nonce,
    prompt: 'select_account',
  }).toString();
  let result: string | undefined;
  try {
    result = await browser.identity.launchWebAuthFlow({ url: url.toString(), interactive: true });
  } catch {
    throw new SignInCancelled(); // the window was closed, or the user said no
  }
  const params = new URLSearchParams(new URL(result ?? redirect).hash.slice(1));
  const idToken = params.get('id_token');
  if (!idToken) throw new SignInCancelled();
  return { idToken, nonce };
}

/** Sign in to AskThePage Cloud: Google, then the backend's own session. */
export async function signInToCloud(clientId: string): Promise<void> {
  const { idToken, nonce } = await googleIdToken(clientId);
  const res = await fetch(`${CLOUD_URL}/v1/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id_token: idToken, nonce, accept_terms: true, terms_version: TERMS_VERSION }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    let message = `Sign-in failed (HTTP ${res.status}).`;
    try {
      const d = ((await res.json()) as { detail?: { message?: string } }).detail;
      if (d?.message) message = d.message;
    } catch {
      /* not JSON */
    }
    throw new Error(message);
  }
  const s = (await res.json()) as { session: string; expires_at: string };
  await browser.storage.local.set({
    [CONNECTION_KEY]: { mode: 'cloud', session: { token: s.session, expiresAt: s.expires_at } } satisfies Connection,
  });
}

/** What the cloud backend needs for sign-in (from its health check). */
export async function cloudSignInInfo(): Promise<{ clientId: string | null; freePerDay: number | null } | null> {
  if (!CLOUD_URL) return null;
  try {
    const res = await fetch(`${CLOUD_URL}/v1/health`, { signal: AbortSignal.timeout(6000) });
    const h = (await res.json()) as { sign_in?: { google_client_id?: string | null }; free?: { questions_per_day?: number } };
    return { clientId: h.sign_in?.google_client_id ?? null, freePerDay: h.free?.questions_per_day ?? null };
  } catch {
    return null;
  }
}
