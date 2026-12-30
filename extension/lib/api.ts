// Backend client. All backend calls happen from the side panel page (never from content
// scripts, which run with the web page's origin and are blocked by CORS).

import type { ChatCapture } from '@/lib/chat/types';
import type { LittleText } from '@/lib/little-text';
import {
  type Catalog,
  type KeyCheck,
  loadKeys,
  loadPrefs,
  type ProviderId,
  providerHeaders,
  resolveModels,
  type Role,
} from './providers';

import { authHeader, baseUrl, isConnected, SELF_URL, TOKEN_KEY, useOwnBackend } from './connection';

// The backend: your own (SELF_URL) or AskThePage Cloud, whichever you connected to (lib/connection.ts). The
// end-to-end test build points at its own fake backends (.env.e2e).
export const BACKEND_URL = SELF_URL;
const CATALOG_KEY = 'providerCatalog';

export interface Health {
  status: string;
  version: string;
  configured: Record<string, boolean>;
  models: Record<string, string>;
  accepts_user_keys?: boolean;
  installation_roles?: Partial<Record<Role, boolean>>; // jobs this backend can do with its own keys (backend/.env)
  installation_answer?: string; // its own answer model, "provider:model"
}

export interface IngestResult {
  page_id: string;
  cached: boolean;
  n_tokens: number;
  n_chunks: number;
  strategy: 'stuff' | 'rag';
  embed_model: string | null;
  embedded_chunks: number | null;
  keyword_only: boolean;
  stale: boolean;
  embed_ms: number | null;
  graph_job?: string | null; // a chat: the background job building its knowledge graph (none without a graph DB)
}

export interface Estimate {
  n_tokens: number;
  n_chunks: number;
  strategy: 'stuff' | 'rag';
  chunks_to_embed: number;
  planned_model: string | null; // null with chunks_to_embed > 0 → all embedding quotas used up today, or no key
  est_seconds: number;
  partial: boolean;
  no_embed_key?: boolean; // no embedding provider has a key (or embeddings are turned off)
}

export interface CheckResult {
  indexed: IngestResult | null;
  estimate: Estimate | null;
  auto_index: boolean;
}

export interface ModelUsage {
  model: string;
  used: number;
  limit: number | null;
  remaining: number | null;
  exhausted: boolean;
}

export interface PageBody {
  url: string;
  title: string;
  markdown: string;
  content_hash: string;
  source_type: 'html' | 'pdf' | 'youtube' | 'selection';
  metadata: Record<string, unknown>;
}

export interface Citation {
  id: string; // "c3" (page excerpt) or "w2" (web result)
  chunk_no: number; // for web citations: the result number
  heading_path: string;
  quote: string;
  kind?: 'web' | 'code'; // code: a repository's file, opened at its lines (url)
  url?: string; // web and code citations
  title?: string;
}

/** The agent paused: it proposes a web search and waits for the user's decision. */
export interface Approval {
  kind: 'web_search' | 'fetch_link';
  query?: string; // web_search: the proposed query (editable)
  url?: string; // fetch_link: the link to read (not editable)
  reason: 'asked' | 'page_doesnt_say';
  thread_id: string;
}

export interface DoneInfo {
  thread_id: string;
  trace_id: string | null;
  route: 'page_qa' | 'summarize' | 'chitchat' | 'web' | 'link' | 'visual' | null; // visual: answered from attached images
  verdict: 'supported' | 'partial' | 'unsupported' | 'skipped' | 'unchecked' | null;
  attempts: number;
  latency_ms: number;
  retrieve_ms: number;
  ttft_ms: number | null;
  tokens: { in: number | null; out: number | null };
  context: { strategy: string; chunks: number[]; tokens: number; search_query?: string }; // e.g. 'hybrid+rerank'
  model: string;
  auto?: { tier: 'fast' | 'strong'; reason: string }; // Auto's pick for this answer, and why
  backup?: boolean; // the backup model wrote it (the conversation's model hit a limit or was down)
  awaiting_approval?: boolean;
  cached?: boolean; // served from the answer cache (no model call)
  web_decision?: 'approved' | 'rejected' | null;
}

export interface ChatError {
  code: string; // e.g. rate_limited, missing_key, key_invalid, no_credit, model_not_found, provider_unavailable
  message: string;
  retry_after_s?: number | null;
  provider?: ProviderId; // whose key or model it was about
  role?: Role | null;
}

/** Errors about the user's own keys or models: the fix is in Settings. */
export const KEY_ERRORS = new Set(['missing_key', 'key_invalid', 'no_credit', 'model_not_found', 'bad_credentials', 'free_limit']);

export class UnauthorizedError extends Error {}

/** Connected to a backend (your own, with its access token; or the cloud, signed in). */
export async function getToken(): Promise<string> {
  return (await isConnected()) ? 'connected' : '';
}
/** Use your own backend with this access token. */
export const setToken = (token: string) => useOwnBackend(token);
export { TOKEN_KEY };

/** The provider catalogue (backend GET /v1/catalog), cached so the panel can show it while the backend is down. */
let catalogCache: Catalog | null = null;
export async function getCatalog(refresh = false): Promise<Catalog | null> {
  if (catalogCache && !refresh) return catalogCache;
  try {
    const res = await fetch(`${await baseUrl()}/v1/catalog`, {
      headers: await authHeader(),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    catalogCache = (await res.json()) as Catalog;
    await browser.storage.local.set({ [CATALOG_KEY]: catalogCache });
  } catch {
    const r = await browser.storage.local.get(CATALOG_KEY);
    catalogCache = (r[CATALOG_KEY] as Catalog | undefined) ?? catalogCache;
  }
  return catalogCache;
}

/** The user's keys and model choices, as headers (none while the keys are locked). */
export async function userHeaders(): Promise<Record<string, string>> {
  const [{ keys }, prefs, catalog] = await Promise.all([loadKeys(), loadPrefs(), getCatalog()]);
  const models = catalog ? resolveModels(keys, prefs, catalog) : { ...prefs.models };
  return providerHeaders(keys, models);
}

/** answer: this conversation's model from the picker (lib/models.ts answerHeader): set it, or send none so the
 *  backend's own answer model is used. */
export type AnswerOverride = { set?: string; remove?: true; auto?: true };

async function authHeaders(answer?: AnswerOverride): Promise<Record<string, string>> {
  const user = await userHeaders();
  if (answer?.remove) delete user['X-Model-Answer'];
  if (answer?.set) user['X-Model-Answer'] = answer.set;
  if (answer?.auto) user['X-Answer-Mode'] = 'auto';
  return { 'Content-Type': 'application/json', ...(await authHeader()), ...user };
}

/** Ask the backend to check one key with its provider (a free call where the provider has one). Only that key is
 *  sent, nothing else. */
export async function checkKey(provider: ProviderId, key: string): Promise<KeyCheck> {
  const header = `X-Provider-Key-${provider.charAt(0).toUpperCase()}${provider.slice(1)}`;
  const res = await fetch(`${await baseUrl()}/v1/keys/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeader()), [header]: key },
    body: JSON.stringify({ provider }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401) throw new UnauthorizedError('Missing or invalid API token');
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as KeyCheck;
}

export async function getHealth(timeoutMs = 4000): Promise<Health> {
  const res = await fetch(`${await baseUrl()}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Backend returned HTTP ${res.status}`);
  return (await res.json()) as Health;
}

/** A backend error with a machine-readable code when the backend gave one (e.g. "pdf_encrypted"). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly provider?: string, // a provider's refusal: whose key or model
  ) {
    super(message);
  }
}

/** FastAPI errors come as {detail: "text"}, {detail: {code, message}} or {detail: [{msg}, …]} (validation). */
async function toApiError(res: Response): Promise<ApiError> {
  let message = '';
  let code: string | undefined;
  let provider: string | undefined;
  try {
    const detail = ((await res.json()) as { detail?: unknown }).detail;
    if (typeof detail === 'string') message = detail;
    else if (Array.isArray(detail)) message = detail.map((d) => (d as { msg?: string }).msg ?? '').filter(Boolean).join('; ');
    else if (detail && typeof detail === 'object') {
      ({ message = '', code, provider } = detail as { message?: string; code?: string; provider?: string });
    }
  } catch {
    /* not JSON */
  }
  return new ApiError(message || `Request failed (HTTP ${res.status})`, res.status, code, provider);
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${await baseUrl()}${path}`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as T;
}

export interface PdfExtract {
  title: string;
  markdown: string;
  n_pages: number;
  pages_read: number;
  pages_with_text: number;
  truncated: boolean;
}

export interface YouTubeTranscript {
  video_id: string;
  canonical_url: string;
  title: string; // from YouTube; '' if unavailable
  channel: string;
  markdown: string;
  language: string;
  language_code: string;
  is_generated: boolean;
  duration_s: number;
  n_segments: number;
}

/** Video URL → transcript Markdown with "## m:ss" sections. Nothing is stored by this call.
 *  ApiError codes: invalid_video, video_unavailable, no_transcript, blocked. */
export const getYoutubeTranscript = (url: string, languages: string[]) =>
  postJson<YouTubeTranscript>('/v1/youtube/transcript', { url, languages });

/** Raw PDF bytes → Markdown with "## Page N" sections. Nothing is stored by this call. */
export async function extractPdf(bytes: ArrayBuffer, filename: string): Promise<PdfExtract> {
  const res = await fetch(`${await baseUrl()}/v1/pdf/extract?filename=${encodeURIComponent(filename.slice(0, 500))}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf', ...(await authHeader()), ...(await userHeaders()) },
    body: bytes,
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as PdfExtract;
}

/** Free: is this page already indexed, and what would indexing it cost? (no embeddings spent) */
export const checkPage = (body: PageBody, reindex = false) =>
  postJson<CheckResult>('/v1/pages/check', { ...body, reindex });

/** embed=false → keyword-only indexing: free and instant, no embedding quota. */
export const ingestPage = (body: PageBody, embed = true, reindex = false) =>
  postJson<IngestResult>('/v1/pages/ingest', { ...body, embed, reindex });

/** A conversation the panel read (lib/chat): stored as a page of whole-message chunks, plus each message. Times
 *  are shown in the user's time zone. */
export const ingestChat = (c: ChatCapture, embed = true) =>
  postJson<IngestResult>('/v1/chats/ingest', {
    url: c.url,
    title: c.title,
    site: c.site,
    messages: c.messages,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    oldest_reached: c.oldest_reached,
    truncated: c.truncated,
    embed,
  });

/** Forget a page on the server: its text, chunks and vectors, and (with threadId) that conversation. */
export async function deletePage(pageId: string, threadId?: string): Promise<void> {
  const q = threadId ? `?thread_id=${encodeURIComponent(threadId)}` : '';
  const res = await fetch(`${await baseUrl()}/v1/pages/${encodeURIComponent(pageId)}${q}`, {
    method: 'DELETE',
    headers: await authHeaders(),
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (!res.ok) throw await toApiError(res);
}

/** 👍 = 1, 👎 = 0 — stored as a score on the answer's Langfuse trace. */
/** AskThePage Cloud: today's free questions and pages (what's used, and the daily allowance). */
export interface FreeStatus {
  questions_used: number;
  questions_per_day: number;
  pages_used: number;
  pages_per_day: number;
  pool_left: number;
  resets_at: string;
}

export async function getMe(): Promise<{ deployment: 'self_hosted' | 'hosted'; free?: FreeStatus }> {
  const res = await fetch(`${await baseUrl()}/v1/me`, { headers: await authHeaders(), signal: AbortSignal.timeout(8000) });
  if (res.status === 401) throw new UnauthorizedError('Sign in again');
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as { deployment: 'self_hosted' | 'hosted'; free?: FreeStatus };
}

/** AskThePage Cloud: delete everything kept about you (pages, conversations, counts, the account). */
export async function deleteMyData(): Promise<void> {
  const res = await fetch(`${await baseUrl()}/v1/me`, { method: 'DELETE', headers: await authHeaders() });
  if (res.status === 401) throw new UnauthorizedError('Sign in again');
  if (!res.ok) throw await toApiError(res);
}

/** A repository archive → a background indexing job (or the snapshot already indexed at that commit). */
export interface RepoUpload {
  repo_id: string;
  job_id?: string;
  page_id?: string;
  status: string;
  commit: string;
  files?: number;
  embedded?: number; // already indexed: how many of its pieces have embeddings
  skipped?: Record<string, number>;
  truncated?: boolean;
  secrets_redacted?: number;
  cached: boolean;
}

export async function uploadRepo(host: string, path: string, ref: string, bytes: ArrayBuffer): Promise<RepoUpload> {
  const q = new URLSearchParams({ host, path, ref }).toString();
  const res = await fetch(`${await baseUrl()}/v1/repos/upload?${q}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/gzip', ...(await authHeader()), ...(await userHeaders()) },
    body: bytes,
    signal: AbortSignal.timeout(180_000),
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as RepoUpload;
}

export interface JobInfo {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'waiting_keys' | 'succeeded' | 'failed' | 'cancelled';
  progress: { done?: number; total?: number; step?: string };
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
}

/** A job's status. Sent with the user's keys: a job that waited for them after a restart runs again. */
export async function getJob(id: string): Promise<JobInfo> {
  const res = await fetch(`${await baseUrl()}/v1/jobs/${encodeURIComponent(id)}`, {
    headers: await authHeaders(),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as JobInfo;
}

export async function cancelJob(id: string): Promise<void> {
  await fetch(`${await baseUrl()}/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: await authHeaders() });
}

export const sendFeedback = (trace_id: string, value: 0 | 1, comment?: string) =>
  postJson<{ recorded: boolean }>('/v1/feedback', { trace_id, value, comment });

export async function getUsage(): Promise<ModelUsage[]> {
  const res = await fetch(`${await baseUrl()}/v1/usage`, { headers: await authHeaders() });
  if (!res.ok) throw new Error(`Usage failed: HTTP ${res.status}`);
  return ((await res.json()) as { embedding: ModelUsage[] }).embedding;
}

export interface ChatHandlers {
  // waitS → live countdown; waitingFor: a rate limit being waited out (whose, for which job)
  onStatus?: (message: string, waitS?: number | null, waitingFor?: { provider: string; role: string | null }) => void;
  onToken: (text: string) => void;
  onCitations?: (cites: Citation[]) => void;
  onWarning?: (warning: { type: string; message: string }) => void;
  onAnswerReset?: () => void;
  onApproval?: (approval: Approval) => void;
  onDone: (info: DoneInfo) => void;
  onError: (err: ChatError) => void;
}

/** POST /v1/chat and parse the Server-Sent Events stream (EventSource can't do POST). */
export const streamChat = (
  body: {
    page_id: string;
    question: string;
    thread_id?: string;
    fresh?: boolean;
    regenerate?: boolean;
    images?: string[]; // JPEG data URLs the user attached to this question (lib/images.ts), at most 3
    page_only?: boolean; // the conversation is set to "Page only" in the composer: never search the web
    little_text?: LittleText; // the page could hardly be read (lib/little-text.ts): say so, and ask before searching
  },
  handlers: ChatHandlers,
  signal: AbortSignal,
  answer?: AnswerOverride, // the conversation's model, from the picker in the chat box
) =>
  // the user's setting: search the web straight away (default, each step shown) or approve each search first
  loadPrefs().then((p) => streamSse('/v1/chat', { ...body, ask_before_web: p.askBeforeWeb ?? false }, handlers, signal, answer));

/** Answer a paused conversation's approval request: approve (optionally with an edited query) or reject. */
export const resumeChat = (
  body: { page_id: string; thread_id: string; action: 'approve' | 'reject'; query?: string },
  handlers: ChatHandlers,
  signal: AbortSignal,
  answer?: AnswerOverride, // the web answer comes from the conversation's model too
) => streamSse('/v1/chat/resume', body, handlers, signal, answer);

async function streamSse(path: string, body: unknown, handlers: ChatHandlers, signal: AbortSignal, answer?: AnswerOverride): Promise<void> {
  const res = await fetch(`${await baseUrl()}${path}`, {
    method: 'POST',
    headers: await authHeaders(answer),
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (res.status === 422 && (body as { images?: string[] }).images?.length)
    throw new Error("The images couldn't be used (the server didn't accept them). Try again with other images.");
  if (!res.ok || !res.body) throw new Error(`Chat failed: HTTP ${res.status}`);

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value.replace(/\r\n/g, '\n');
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      dispatch(buffer.slice(0, sep), handlers);
      buffer = buffer.slice(sep + 2);
    }
  }
  if (buffer.trim()) dispatch(buffer, handlers);
}

function dispatch(block: string, h: ChatHandlers): void {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue; // keep-alive comment
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return;
  const data = JSON.parse(dataLines.join('\n'));
  if (event === 'token') h.onToken(data.text);
  else if (event === 'status') h.onStatus?.(data.message, data.wait_s, data.waiting_for);
  else if (event === 'citations') h.onCitations?.(data as Citation[]);
  else if (event === 'warning') h.onWarning?.(data as { type: string; message: string });
  else if (event === 'answer_reset') h.onAnswerReset?.();
  else if (event === 'approval_required') h.onApproval?.(data as Approval);
  else if (event === 'done') h.onDone(data as DoneInfo);
  else if (event === 'error') h.onError(data as ChatError);
}
