// Backend client. All backend calls happen from the side panel page (never from content
// scripts, which run with the web page's origin and are blocked by CORS).

export const BACKEND_URL = 'http://127.0.0.1:8000';
const TOKEN_KEY = 'apiToken';

export interface Health {
  status: string;
  version: string;
  configured: Record<string, boolean>;
  models: Record<string, string>;
}

export interface IngestResult {
  page_id: string;
  cached: boolean;
  n_tokens: number;
  strategy: 'stuff' | 'truncate' | 'rag';
}

export interface DoneInfo {
  latency_ms: number;
  ttft_ms: number | null;
  tokens: { in: number | null; out: number | null };
  model: string;
  truncated: boolean;
}

export interface ChatError {
  code: string;
  message: string;
  retry_after_s?: number | null;
}

export class UnauthorizedError extends Error {}

export async function getToken(): Promise<string> {
  const r = await browser.storage.local.get(TOKEN_KEY);
  return (r[TOKEN_KEY] as string | undefined) ?? '';
}
export const setToken = (token: string) => browser.storage.local.set({ [TOKEN_KEY]: token.trim() });

async function authHeaders(): Promise<Record<string, string>> {
  return { 'Content-Type': 'application/json', 'X-API-Token': await getToken() };
}

export async function getHealth(timeoutMs = 4000): Promise<Health> {
  const res = await fetch(`${BACKEND_URL}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Backend returned HTTP ${res.status}`);
  return (await res.json()) as Health;
}

export async function ingestPage(body: {
  url: string;
  title: string;
  markdown: string;
  content_hash: string;
  source_type: 'html' | 'selection';
  metadata: Record<string, unknown>;
}): Promise<IngestResult> {
  const res = await fetch(`${BACKEND_URL}/v1/pages/ingest`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
  if (!res.ok) throw new Error(`Ingest failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as IngestResult;
}

export interface ChatHandlers {
  onStatus?: (message: string) => void;
  onToken: (text: string) => void;
  onDone: (info: DoneInfo) => void;
  onError: (err: ChatError) => void;
}

/** POST /v1/chat and parse the Server-Sent Events stream (EventSource can't do POST). */
export async function streamChat(
  body: { page_id: string; question: string; thread_id?: string },
  handlers: ChatHandlers,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(`${BACKEND_URL}/v1/chat`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 401) throw new UnauthorizedError('Invalid access token');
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
  else if (event === 'status') h.onStatus?.(data.message);
  else if (event === 'done') h.onDone(data as DoneInfo);
  else if (event === 'error') h.onError(data as ChatError);
}
