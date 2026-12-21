import { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeSanitize from 'rehype-sanitize';
import {
  type DoneInfo,
  getHealth,
  getToken,
  ingestPage,
  setToken,
  streamChat,
  UnauthorizedError,
} from '@/lib/api';
import {
  type ActiveTab,
  classifyUrl,
  extractFromTab,
  getActiveTab,
  NeedsPermissionError,
  requestPageAccess,
  sha256,
} from '@/lib/page';

type PageState =
  | { kind: 'idle' }
  | { kind: 'loading'; step: string }
  | { kind: 'restricted'; reason: string }
  | { kind: 'needs_permission' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ready';
      pageId: string;
      url: string;
      title: string;
      nTokens: number;
      strategy: string;
      method: string;
      cached: boolean;
    };

interface Msg {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  status?: string;
  streaming?: boolean;
  done?: DoneInfo;
  error?: string;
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

  // ---------- page loading: extract → hash → ingest
  const loadPage = useCallback(async (t: ActiveTab | null): Promise<string | null> => {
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
      set({ kind: 'loading', step: 'Sending to backend…' });
      const res = await ingestPage({
        url: ex.url,
        title: ex.title,
        markdown: ex.markdown,
        content_hash: await sha256(ex.markdown),
        source_type: 'html',
        metadata: { ...ex.metadata, method: ex.method, truncated: ex.truncated },
      });
      set({
        kind: 'ready',
        pageId: res.page_id,
        url: ex.url,
        title: ex.title,
        nTokens: res.n_tokens,
        strategy: res.strategy,
        method: ex.method,
        cached: res.cached,
      });
      return res.page_id;
    } catch (e) {
      if (e instanceof NeedsPermissionError) set({ kind: 'needs_permission' });
      else if (e instanceof UnauthorizedError) {
        setHasToken(false);
        set({ kind: 'error', message: 'The access token is missing or wrong.' });
      } else set({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
      return null;
    }
  }, []);

  // ---------- follow the active tab
  useEffect(() => {
    const refresh = async () => {
      const t = await getActiveTab();
      setTab(t);
      if (hasToken) void loadPage(t);
    };
    void refresh();
    const onActivated = () => void refresh();
    const onUpdated = (_id: number, info: { status?: string; url?: string }) => {
      if (info.status === 'complete' || info.url) void refresh();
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
        const newId = await loadPage(tab);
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
          <button onClick={() => void checkBackend().then(() => loadPage(tab))}>Retry</button>
        </section>
      )}

      <PageBar page={page} onGrant={async () => (await requestPageAccess()) && void loadPage(tab)} onRefresh={() => void loadPage(tab)} />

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
                {m.text && <ReactMarkdown rehypePlugins={[rehypeSanitize]}>{m.text}</ReactMarkdown>}
                {m.status && <div className="muted">{m.status}</div>}
                {m.error && <div className="bad">⚠ {m.error}</div>}
                {m.done && (
                  <div className="stats">
                    {(m.done.ttft_ms ?? 0) / 1000}s to first token · {(m.done.latency_ms / 1000).toFixed(1)}s total ·{' '}
                    {m.done.tokens.in ?? '?'}→{m.done.tokens.out ?? '?'} tokens
                    {m.done.truncated ? ' · page truncated' : ''}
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

function PageBar(props: { page: PageState; onGrant: () => void; onRefresh: () => void }) {
  const { page } = props;
  return (
    <section className="card pagebar">
      {page.kind === 'idle' && <span className="muted">No page</span>}
      {page.kind === 'loading' && <span className="muted">{page.step}</span>}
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
            ✓ Ready · {page.nTokens.toLocaleString()} tokens · {page.strategy === 'stuff' ? 'whole page' : 'truncated to fit'} ·{' '}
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
