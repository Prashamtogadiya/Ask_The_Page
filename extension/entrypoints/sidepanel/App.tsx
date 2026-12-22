import { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import {
  checkPage,
  type Citation,
  type DoneInfo,
  type Estimate,
  getHealth,
  getToken,
  getUsage,
  ingestPage,
  type IngestResult,
  type ModelUsage,
  type PageBody,
  setToken,
  streamChat,
  UnauthorizedError,
} from '@/lib/api';
import {
  type ActiveTab,
  classifyUrl,
  extractFromTab,
  getActiveTab,
  highlightInTab,
  NeedsPermissionError,
  requestPageAccess,
  sha256,
} from '@/lib/page';

type PageState =
  | { kind: 'idle' }
  | { kind: 'loading'; step: string; startedAt?: number; estSeconds?: number }
  | { kind: 'needs_index'; body: PageBody; estimate: Estimate; method: string; usage: ModelUsage[] | null }
  | { kind: 'restricted'; reason: string }
  | { kind: 'needs_permission' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ready';
      pageId: string;
      url: string;
      title: string;
      nTokens: number;
      nChunks: number;
      strategy: string;
      method: string;
      cached: boolean;
      embedModel: string | null;
      keywordOnly: boolean;
      embeddedChunks: number | null;
    };

interface Msg {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  status?: string;
  streaming?: boolean;
  done?: DoneInfo;
  error?: string;
  citations?: Citation[];
  note?: string;
}

/** Normalize citation markers into markdown links. Handles [c3], [c3, c5], 【c3】, 【c3†L1-L4】, full-width
 *  ［c3］ and escaped \[c3\] — and removes invisible characters first: the model really emitted "[\u200bc54]". */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;
const CITE = /\\?[[\u3010\uff3b]\s*(c\d+(?:\u2020[^\]\u3011\uff3d]*)?(?:\s*[,;]\s*c\d+(?:\u2020[^\]\u3011\uff3d]*)?)*)\s*\\?[\]\u3011\uff3d]/g;

function linkCitations(text: string): string {
  return text
    .replace(INVISIBLE, '')
    .replace(CITE, (_m, inner: string) =>
      [...inner.matchAll(/c(\d+)/g)].map((x) => `[c${x[1]}](#cite-${x[1]})`).join(''),
    );
}

let nextId = 1;

export default function App() {
  const [backendOk, setBackendOk] = useState<boolean | null>(null);
  const [hasToken, setHasToken] = useState<boolean | null>(null);
  const [tab, setTab] = useState<ActiveTab | null>(null);
  const [page, setPage] = useState<PageState>({ kind: 'idle' });
  const [chats, setChats] = useState<Record<string, Msg[]>>({});
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const loadSeq = useRef(0);
  const loadedKey = useRef<string | null>(null); // tabId + URL (without #hash) of the last load started
  const bottomRef = useRef<HTMLDivElement>(null);

  const messages = tab ? (chats[tab.url] ?? []) : [];

  // ---------- backend + token
  const checkBackend = useCallback(async () => {
    try {
      await getHealth();
      setBackendOk(true);
    } catch {
      setBackendOk(false);
    }
  }, []);

  useEffect(() => {
    void checkBackend();
    void getToken().then((t) => setHasToken(Boolean(t)));
  }, [checkBackend]);

  // ---------- page loading: extract → check (free) → ready | auto-index (free) | ask the user
  const readyState = (res: IngestResult, url: string, title: string, method: string): PageState => ({
    kind: 'ready',
    pageId: res.page_id,
    url,
    title,
    nTokens: res.n_tokens,
    nChunks: res.n_chunks,
    strategy: res.strategy,
    method,
    cached: res.cached,
    embedModel: res.embed_model,
    keywordOnly: res.keyword_only,
    embeddedChunks: res.embedded_chunks,
  });

  const handleError = (e: unknown, set: (s: PageState) => void) => {
    loadedKey.current = null; // allow a retry
    if (e instanceof NeedsPermissionError) set({ kind: 'needs_permission' });
    else if (e instanceof UnauthorizedError) {
      setHasToken(false);
      set({ kind: 'error', message: 'The access token is missing or wrong.' });
    } else set({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
  };

  const loadPage = useCallback(async (t: ActiveTab | null, force = false): Promise<string | null> => {
    // Don't re-send a page that is already loading/loaded (title changes, #anchors, re-activations).
    const key = t ? `${t.id}|${t.url.split('#')[0]}` : null;
    if (!force && key && key === loadedKey.current) return null;
    loadedKey.current = key;
    const seq = ++loadSeq.current; // ignore results from an older tab/URL
    const set = (s: PageState) => seq === loadSeq.current && setPage(s);
    if (!t) return set({ kind: 'idle' }), null;

    const kind = classifyUrl(t.url);
    if (kind === 'restricted') return set({ kind: 'restricted', reason: "Chrome doesn't allow extensions to read this page." }), null;
    if (kind === 'pdf') return set({ kind: 'restricted', reason: 'PDF support arrives in week 5.' }), null;

    try {
      set({ kind: 'loading', step: 'Reading the page…' });
      const ex = await extractFromTab(t.id);
      if (!ex.markdown.trim()) return set({ kind: 'error', message: 'No readable text found on this page.' }), null;
      const body: PageBody = {
        url: ex.url,
        title: ex.title,
        markdown: ex.markdown,
        content_hash: await sha256(ex.markdown),
        source_type: 'html',
        metadata: { ...ex.metadata, method: ex.method, truncated: ex.truncated },
      };
      set({ kind: 'loading', step: 'Checking…' });
      const chk = await checkPage(body);
      if (chk.indexed) return set(readyState(chk.indexed, ex.url, ex.title, ex.method)), chk.indexed.page_id;
      if (chk.auto_index) {
        // small page: needs no embeddings, so indexing it costs no quota
        set({ kind: 'loading', step: 'Indexing (small page, free)…' });
        const res = await ingestPage(body);
        return set(readyState(res, ex.url, ex.title, ex.method)), res.page_id;
      }
      // costs embedding quota → let the user decide (human-in-the-loop)
      const usage = await getUsage().catch(() => null);
      set({ kind: 'needs_index', body, estimate: chk.estimate!, method: ex.method, usage });
      return null;
    } catch (e) {
      handleError(e, set);
      return null;
    }
  }, []);

  const indexPage = async (embed: boolean) => {
    if (page.kind !== 'needs_index') return;
    const { body, estimate, method } = page;
    const seq = ++loadSeq.current;
    const set = (s: PageState) => seq === loadSeq.current && setPage(s);
    set({
      kind: 'loading',
      step: embed ? 'Indexing with embeddings…' : 'Indexing for keyword search…',
      startedAt: Date.now(),
      estSeconds: embed ? estimate.est_seconds : 2,
    });
    try {
      const res = await ingestPage(body, embed);
      set(readyState(res, body.url, body.title, method));
    } catch (e) {
      handleError(e, set);
    }
  };

  // ---------- follow the active tab
  useEffect(() => {
    const refresh = async () => {
      const t = await getActiveTab();
      setTab(t);
      if (hasToken) void loadPage(t);
    };
    void refresh();
    const onActivated = () => void refresh();
    // onUpdated fires for EVERY tab (background tabs too) — only react to the active one.
    const onUpdated = async (tabId: number, info: { status?: string; url?: string }) => {
      if (!(info.status === 'complete' || info.url)) return;
      const active = await getActiveTab();
      if (active?.id === tabId) void refresh();
    };
    browser.tabs.onActivated.addListener(onActivated);
    browser.tabs.onUpdated.addListener(onUpdated);
    return () => {
      browser.tabs.onActivated.removeListener(onActivated);
      browser.tabs.onUpdated.removeListener(onUpdated);
    };
  }, [hasToken, loadPage]);

  // Braces matter: an effect's return value is its cleanup function. Newer Chrome makes
  // scrollIntoView() return a Promise, which React would later try to call → crash.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // ---------- chat
  const updateLast = (url: string, patch: (m: Msg) => Msg) =>
    setChats((c) => {
      const list = [...(c[url] ?? [])];
      const last = list[list.length - 1];
      if (!last) return c;
      list[list.length - 1] = patch(last);
      return { ...c, [url]: list };
    });

  const ask = async (question: string) => {
    if (page.kind !== 'ready' || !tab || busy) return;
    const url = tab.url;
    setChats((c) => ({
      ...c,
      [url]: [
        ...(c[url] ?? []),
        { id: nextId++, role: 'user', text: question },
        { id: nextId++, role: 'assistant', text: '', streaming: true, status: 'Thinking…' },
      ],
    }));
    setInput('');
    setBusy(true);
    const ac = new AbortController();
    abortRef.current = ac;

    const run = async (pageId: string, retried: boolean): Promise<void> => {
      let needsRetry = false;
      await streamChat(
        { page_id: pageId, question },
        {
          onStatus: (s) => updateLast(url, (m) => ({ ...m, status: s })),
          onToken: (t) => updateLast(url, (m) => ({ ...m, text: m.text + t, status: undefined })),
          onCitations: (c) => updateLast(url, (m) => ({ ...m, citations: c })),
          onDone: (d) => updateLast(url, (m) => ({ ...m, done: d, streaming: false, status: undefined })),
          onError: (err) => {
            if (err.code === 'page_not_found' && !retried) {
              needsRetry = true;
              return;
            }
            const wait = err.retry_after_s ? ` (retry in ~${Math.ceil(err.retry_after_s)}s)` : '';
            updateLast(url, (m) => ({ ...m, error: err.message + wait, streaming: false, status: undefined }));
          },
        },
        ac.signal,
      );
      if (needsRetry) {
        updateLast(url, (m) => ({ ...m, status: 'Re-sending the page…' }));
        const newId = await loadPage(tab, true);
        if (newId) await run(newId, true);
      }
    };

    try {
      await run(page.pageId, false);
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      if (e instanceof UnauthorizedError) setHasToken(false);
      updateLast(url, (m) => ({
        ...m,
        streaming: false,
        status: undefined,
        error: aborted ? undefined : e instanceof Error ? e.message : String(e),
        text: aborted ? m.text + (m.text ? ' …' : '') + '(stopped)' : m.text,
      }));
    } finally {
      updateLast(url, (m) => ({ ...m, streaming: false }));
      setBusy(false);
      abortRef.current = null;
    }
  };

  const showCitation = async (msg: Msg, chunkNo: number) => {
    const cite = msg.citations?.find((c) => c.chunk_no === chunkNo);
    if (!tab || !cite) return;
    try {
      const r = await highlightInTab(tab.id, cite.quote);
      const note = r.found ? undefined : `Couldn't find [c${chunkNo}] on the page (it may be hidden or collapsed).`;
      setChats((c) => ({
        ...c,
        [tab.url]: (c[tab.url] ?? []).map((m) => (m.id === msg.id ? { ...m, note } : m)),
      }));
    } catch (e) {
      console.warn('[AskThePage] highlight failed', e);
    }
  };

  // ---------- render
  if (hasToken === false) return <TokenSetup onSaved={() => setHasToken(true)} />;

  return (
    <main className="panel">
      <header>
        <h1>AskThePage</h1>
        <span className={backendOk ? 'ok' : backendOk === false ? 'bad' : 'muted'} title="Backend status">
          ● {backendOk ? 'backend OK' : backendOk === false ? 'backend offline' : '…'}
        </span>
      </header>

      {backendOk === false && (
        <section className="card warn">
          Backend not reachable. Start it: <code>cd backend</code> then{' '}
          <code>uv run uvicorn app.main:app --host 127.0.0.1 --port 8000</code>{' '}
          <button onClick={() => void checkBackend().then(() => loadPage(tab, true))}>Retry</button>
        </section>
      )}

      {page.kind === 'needs_index' && <IndexCard page={page} onIndex={(embed) => void indexPage(embed)} />}

      {page.kind !== 'needs_index' && (
        <PageBar page={page} onGrant={async () => (await requestPageAccess()) && void loadPage(tab, true)} onRefresh={() => void loadPage(tab, true)} />
      )}

      <section className="messages">
        {messages.length === 0 && page.kind === 'ready' && (
          <div className="suggestions">
            {['Summarize this page', 'What are the key takeaways?', 'Explain it simply'].map((s) => (
              <button key={s} onClick={() => void ask(s)} disabled={busy}>
                {s}
              </button>
            ))}
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.role === 'assistant' ? (
              <>
                {m.text && (
                  <ReactMarkdown
                    rehypePlugins={[rehypeSanitize]}
                    components={{
                      a: ({ href, children }) => {
                        const n = href?.match(/^#cite-(\d+)$/)?.[1];
                        if (n !== undefined)
                          return (
                            <button className="cite" onClick={() => void showCitation(m, Number(n))}>
                              {children}
                            </button>
                          );
                        return (
                          <a href={href} target="_blank" rel="noreferrer noopener">
                            {children}
                          </a>
                        );
                      },
                    }}
                  >
                    {linkCitations(m.text)}
                  </ReactMarkdown>
                )}
                {m.citations && m.citations.length > 0 && (
                  <ol className="citations">
                    {m.citations.map((c) => (
                      <li key={c.id}>
                        <button className="cite" onClick={() => void showCitation(m, c.chunk_no)}>
                          {c.id}
                        </button>{' '}
                        <span className="muted">{c.heading_path.split(' > ').slice(-1)[0]}</span> — “{c.quote.slice(0, 140)}
                        {c.quote.length > 140 ? '…' : ''}”
                      </li>
                    ))}
                  </ol>
                )}
                {m.note && <div className="muted">{m.note}</div>}
                {m.status && <div className="muted">{m.status}</div>}
                {m.error && <div className="bad">⚠ {m.error}</div>}
                {m.done && (
                  <div className="stats">
                    {((m.done.ttft_ms ?? 0) / 1000).toFixed(1)}s to first token · {(m.done.latency_ms / 1000).toFixed(1)}s total ·{' '}
                    {m.done.tokens.in ?? '?'}→{m.done.tokens.out ?? '?'} tokens ·{' '}
                    {m.done.context.strategy === 'rag'
                      ? `${m.done.context.chunks.length} excerpts retrieved`
                      : 'whole page'}
                  </div>
                )}
              </>
            ) : (
              m.text
            )}
          </div>
        ))}
        <div ref={bottomRef} />
      </section>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim()) void ask(input.trim());
        }}
      >
        <textarea
          value={input}
          placeholder={page.kind === 'ready' ? 'Ask about this page…' : 'Waiting for the page…'}
          disabled={page.kind !== 'ready'}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (input.trim()) void ask(input.trim());
            }
          }}
          rows={2}
        />
        {busy ? (
          <button type="button" onClick={() => abortRef.current?.abort()}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={page.kind !== 'ready' || !input.trim()}>
            Ask
          </button>
        )}
      </form>
    </main>
  );
}

function LoadingLine({ page }: { page: Extract<PageState, { kind: 'loading' }> }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const secs = page.startedAt ? Math.round((now - page.startedAt) / 1000) : 0;
  return (
    <span className="muted">
      {page.step}
      {page.startedAt ? ` ${secs}s` : ''}
      {page.estSeconds ? ` (estimate ~${fmtDuration(page.estSeconds)}; cached afterwards)` : ''}
    </span>
  );
}

function fmtDuration(s: number): string {
  return s < 90 ? `${Math.max(1, s)}s` : `${Math.round(s / 60)} min`;
}

const SHORT: Record<string, string> = {
  'gemini-embedding-001': 'Gemini 001',
  'gemini-embedding-2': 'Gemini 2',
  'jina-embeddings-v5-text-nano': 'Jina',
};

/** Human-in-the-loop: indexing a long page spends embedding quota, so the user decides. */
function IndexCard({ page, onIndex }: { page: Extract<PageState, { kind: 'needs_index' }>; onIndex: (embed: boolean) => void }) {
  const e = page.estimate;
  if (e.chunks_to_embed === 0) {
    // small page: no embeddings needed — still nothing is sent until the user clicks (privacy)
    return (
      <section className="card index-card">
        <div className="title">{page.body.title || 'This page'}</div>
        <div className="muted">
          {e.n_tokens.toLocaleString()} tokens · small page, no quota needed. Nothing has been sent yet.
        </div>
        <button className="primary" onClick={() => onIndex(true)}>
          Use this page
        </button>
      </section>
    );
  }
  const model = e.planned_model;
  const u = page.usage?.find((x) => x.model === model);
  return (
    <section className="card index-card">
      <div className="title">{page.body.title || 'This page'}</div>
      <div>
        Long page: <b>{e.n_tokens.toLocaleString()}</b> tokens → <b>{e.n_chunks}</b> chunks. Nothing has been sent
        yet. Indexing with embeddings uses your free quota, so it's your call.
      </div>
      <button className="primary" disabled={!model} onClick={() => onIndex(true)}>
        Index with embeddings
      </button>{' '}
      <span className="muted">
        {model
          ? `best answers · ~${fmtDuration(e.est_seconds)} · ${e.chunks_to_embed} chunks on ${SHORT[model] ?? model}` +
            (u?.remaining != null ? ` (${u.remaining} of ${u.limit} left today)` : ' (prepaid tokens)')
          : 'all free embedding quotas are used up today (reset: midnight Pacific ≈ 1:30 PM IST)'}
      </span>
      {e.partial && (
        <div className="muted">Only the first {e.chunks_to_embed} chunks get embeddings; the rest stay keyword-searchable.</div>
      )}
      <div style={{ marginTop: 6 }}>
        <button onClick={() => onIndex(false)}>Keyword search only</button>{' '}
        <span className="muted">free · instant · weaker when your question uses different words than the page</span>
      </div>
      {page.usage && (
        <div className="muted quota">
          Today:{' '}
          {page.usage
            .map((x) =>
              x.exhausted
                ? `${SHORT[x.model] ?? x.model} used up`
                : x.remaining != null
                  ? `${SHORT[x.model] ?? x.model} ${x.remaining} left`
                  : `${SHORT[x.model] ?? x.model} prepaid`,
            )
            .join(' · ')}
        </div>
      )}
    </section>
  );
}

function PageBar(props: { page: PageState; onGrant: () => void; onRefresh: () => void }) {
  const { page } = props;
  return (
    <section className="card pagebar">
      {page.kind === 'idle' && <span className="muted">No page</span>}
      {page.kind === 'loading' && <LoadingLine page={page} />}
      {page.kind === 'restricted' && <span className="muted">{page.reason}</span>}
      {page.kind === 'error' && (
        <span className="bad">
          {page.message} <button onClick={props.onRefresh}>Retry</button>
        </span>
      )}
      {page.kind === 'needs_permission' && (
        <span>
          AskThePage needs permission to read pages. <button onClick={props.onGrant}>Allow reading pages</button>
        </span>
      )}
      {page.kind === 'ready' && (
        <>
          <div className="title">{page.title}</div>
          <div className="muted">
            ✓ Ready · {page.nTokens.toLocaleString()} tokens · {page.nChunks} chunks ·{' '}
            {page.strategy === 'stuff'
              ? 'small page: sent whole'
              : page.keywordOnly || !page.embedModel
                ? 'keyword search'
                : `semantic search (${SHORT[page.embedModel] ?? page.embedModel}${
                    page.embeddedChunks != null ? `, ${page.embeddedChunks} embedded` : ''
                  })`}{' '}
            ·{' '}
            {page.method}
            {page.cached ? ' · cached' : ''} <button className="link" onClick={props.onRefresh}>refresh</button>
          </div>
        </>
      )}
    </section>
  );
}

function TokenSetup({ onSaved }: { onSaved: () => void }) {
  const [value, setValue] = useState('');
  return (
    <main className="panel">
      <h1>AskThePage setup</h1>
      <section className="card">
        <p>
          Paste the <b>API_TOKEN</b> value from <code>backend\.env</code>. It lets this extension (and only it) use
          your local backend.
        </p>
        <input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="API_TOKEN" />
        <button disabled={value.trim().length < 16} onClick={() => void setToken(value).then(onSaved)}>
          Save
        </button>
      </section>
    </main>
  );
}
