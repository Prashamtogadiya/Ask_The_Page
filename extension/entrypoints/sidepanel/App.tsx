import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  checkPage,
  type Citation,
  deletePage,
  extractPdf,
  getYoutubeTranscript,
  type Estimate,
  getHealth,
  type Health,
  cancelJob,
  getJob,
  uploadRepo,
  KEY_ERRORS,
  getToken,
  getUsage,
  ingestChat,
  ingestPage,
  type IngestResult,
  resumeChat,
  type ModelUsage,
  type PageBody,
  sendFeedback,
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
import { fetchPdf, looksLikePdf, PdfDownloadError, pdfFilename, pdfPageOf } from '@/lib/pdf';
import { cleanVideoTitle, fmtTime, seekVideo, timeOfSection, youtubeVideoId } from '@/lib/youtube';
import { ImageError, imagesInPaste, MAX_IMAGES, prepareImage } from '@/lib/images';
import { type Activity } from '@/lib/scenes/engine';
import { originOf, sceneEvent } from '@/lib/scenes/signals';
import { headingsOf, starters } from '@/lib/starters';
import { heldReply, waitingPlaceholder } from '@/lib/held';
import { loadConversation, pruneConversations, removeConversation, saveConversation } from '@/lib/history';
import { LITTLE_TEXT, type LittleText, littleText } from '@/lib/little-text';
import { useTheme } from '@/lib/theme';
import { cn, glass } from '@/lib/utils';
import {
  normalizeSelection,
  PENDING_KEY,
  PENDING_TTL_MS,
  type PendingSelection,
  sameDocument,
  selectionPageUrl,
  wordCount,
} from '@/lib/selection';
import { Button } from '@/components/ui/button';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import {
  AssistantMessage,
  Banner,
  Elapsed,
  EmptyState,
  JumpToNewQuestion,
  Header,
  IndexCard,
  MODEL_NAMES,
  type Msg,
  searched,
  Notice,
  PageButton,
  type PageTone,
  type SelectionView,
  UserMessage,
  dataFlows,
  RepoCard,
  type RepoRun,
} from './components';
import { type AttachedImage, Composer, type ComposerContext } from './composer';
import { ModelPicker, TryAnotherModel } from './model-picker';
import { ChatCard, type ChatRun, SITE_NAMES } from './chat-card';
import { captureChatInTab, stopChatCapture } from '@/lib/chat/capture';
import type { ChatHint, ChatSite } from '@/lib/chat/types';
import { alternativeTo, answerChoices, answerHeader, conversationModel, shortModel } from '@/lib/models';
import { canAnswer, SettingsView, SetupCard, UnlockCard, useProviders } from './settings';
import { ConnectScreen } from './connect';
import { getConnection, type Mode } from '@/lib/connection';
import { downloadArchive, originsFor, RepoDownloadError, repoFromUrl } from '@/lib/repo';
import { type ProviderId, updatePrefs } from '@/lib/providers';
import { SceneCanvas } from './scene-canvas';

type PageState =
  | { kind: 'idle' }
  | { kind: 'loading'; step: string; startedAt?: number; estSeconds?: number }
  | { kind: 'restricted'; reason: string }
  | { kind: 'needs_permission' }
  | { kind: 'needs_file_access' }
  | { kind: 'error'; message: string; keyProvider?: ProviderId | null } // keyProvider: a key problem (fix in Settings)
  | {
      kind: 'needs_index';
      body: PageBody;
      estimate: Estimate;
      method: string;
      usage: ModelUsage[] | null;
      reindex: boolean;
      extra?: PageExtra;
    }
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
      stale: boolean;
      pdf?: PdfInfo;
      video?: VideoInfo;
      headings: string[]; // the page's section headings, for contextual starter questions
      repo?: { host: string; path: string; commit: string; files: number; embedded: number }; // a repository's code
      little?: LittleText; // it could hardly be read (lib/little-text.ts)
      chat?: ChatHint; // a page that also reads as a conversation (a forum thread): offered as one
      conversation?: {
        site: ChatSite;
        messages: number;
        people: number;
        oldestReached: boolean;
        // its knowledge graph (Phase C): built in the background; questions work meanwhile
        graph?: { status: 'building' | 'ready' | 'failed'; step?: string; topics?: number; decisions?: number };
      };
    }
  // a chat app's conversation (Phase C): private, so nothing is read until the user asks (ChatCard)
  | { kind: 'chat'; hint: ChatHint; url: string };


/** A question sent before the page could answer it (lib/held.ts): shown in the chat, asked once the page is ready. */
interface Held {
  id: number;
  text: string;
  images: string[];
  tabId: number;
  url: string;
}

let nextId = 1;

export default function App() {
  const [backendOk, setBackendOk] = useState<boolean | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  // a repository's code (§25.2): the indexing run, and the code chat kept while browsing the same repository
  const [repoRun, setRepoRun] = useState<RepoRun | null>(null);
  const [chatRun, setChatRun] = useState<ChatRun | null>(null);
  const repoAbort = useRef<{ ac: AbortController; jobId?: string } | null>(null);
  const stickyRepo = useRef<{ host: string; path: string; state: PageState & { kind: 'ready' } } | null>(null);
  const [mode, setMode] = useState<Mode | null>(null); // the backend: your own, or AskThePage Cloud
  const providers = useProviders();
  // AI providers & keys: open (with a provider to show first), or closed
  const [settings, setSettings] = useState<{ focus: ProviderId | null } | null>(null);
  // Where focus was when Settings opened (the chat behind is hidden meanwhile): it goes back there on close
  const focusBeforeSettings = useRef<HTMLElement | null>(null);
  const openSettings = useCallback((focus: ProviderId | null = null) => {
    if (document.activeElement instanceof HTMLElement && !document.activeElement.closest('[data-settings]'))
      focusBeforeSettings.current = document.activeElement;
    setSettings({ focus });
  }, []);
  useEffect(() => {
    if (settings) return;
    const el = focusBeforeSettings.current;
    focusBeforeSettings.current = null;
    if (!el) return;
    // Buttons animate every property (transition-all), the visibility they inherit too: the chat is visible again
    // only after a frame or two, and a hidden button can't take focus. So try for a few frames until it does.
    let tries = 0;
    const timer = window.setInterval(() => {
      if (el.isConnected) el.focus();
      if (!el.isConnected || document.activeElement === el || ++tries > 20) window.clearInterval(timer);
    }, 16);
    return () => window.clearInterval(timer);
  }, [settings]);
  const [hasToken, setHasToken] = useState<boolean | null>(null);
  const [switching, setSwitching] = useState(false); // Settings → "Change access token" / "Switch backend"
  const [tab, setTab] = useState<ActiveTab | null>(null);
  const [page, setPage] = useState<PageState>({ kind: 'idle' });
  // Conversations are keyed by page_id (= the page CONTENT), not the URL: single-page apps can show
  // different content at one URL, and an answer must stay with the content it was about.
  const [chats, setChats] = useState<Record<string, Msg[]>>({});
  // conversation memory lives in the backend (LangGraph checkpointer), addressed by thread id
  const [threads, setThreads] = useState<Record<string, string>>({});
  // the model each conversation answers with, from the picker in the chat box (none: the default from Settings)
  const [picks, setPicks] = useState<Record<string, string>>({});
  // "Page only" conversations (the composer's web chip); the rest search the web when needed
  const [pageOnly, setPageOnly] = useState<Record<string, boolean>>({});
  const [input, setInput] = useState('');
  const [held, setHeld] = useState<Held[]>([]);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const loadSeq = useRef(0);
  const loadedKey = useRef<string | null>(null); // tabId + URL (without #hash) of the last load started
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [theme, chooseTheme] = useTheme();
  // "Ask about selection": while set, questions go to the selected text (its own small page), not the page.
  const [selection, setSelection] = useState<SelectionView | null>(null);
  const selectionRef = useRef<SelectionView | null>(null);
  selectionRef.current = selection;
  const selSeq = useRef(0);
  const lastPendingAt = useRef(0);

  const selectionId = selection?.status === 'ready' ? selection.pageId : null;
  const openId = selectionId ?? (page.kind === 'ready' ? page.pageId : null);
  // the conversations already looked up in this browser's storage (lib/history.ts): only then can one go on, or a new
  // question would start over and replace it
  const [lookedUp, setLookedUp] = useState<ReadonlySet<string>>(new Set());
  const chatKey = openId && lookedUp.has(openId) ? openId : null;
  const messages = chatKey ? (chats[chatKey] ?? []) : [];
  // No way to answer yet: the keys are locked, or no provider can answer (no key of the user's, and this backend has
  // no answer key of its own). Shown instead of the page's choices; nothing is sent meanwhile.
  const needsKeys =
    providers.ready && backendOk === true && health !== null && (providers.lock === 'locked' || !canAnswer(providers, health));
  // The box is open whenever there's something to ask about, also before the page is ready: a question sent early is
  // held and answered later (lib/held.ts)
  const canType = !needsKeys && (!!chatKey || !!tab);
  // what the background's animals react to: thinking (no words yet), then answering, then idle
  const lastMsg = messages[messages.length - 1];
  const activity: Activity =
    busy && lastMsg?.role === 'assistant' && lastMsg.streaming ? (lastMsg.text ? 'answering' : 'thinking') : 'idle';
  // a ripple in the background, from the top of the message box
  const ripple = (kind: 'send' | 'done') => sceneEvent(kind, originOf(inputRef.current?.closest('form')));
  // Images attached to the next question (pasted, dropped or uploaded), like the typed draft: sent once, then gone
  const [images, setImages] = useState<AttachedImage[]>([]);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const [imageNote, setImageNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  // ---------- conversations kept in this browser (lib/history.ts)
  const kept = useRef(new Map<string, unknown[]>()); // what storage holds, to write only what changed
  useEffect(() => {
    if (!openId || lookedUp.has(openId)) return;
    const id = openId;
    void loadConversation(id)
      .catch(() => null)
      .then((c) => {
        if (c) {
          const list = c.messages.map((m) => ({ ...m, id: nextId++ }));
          kept.current.set(id, [list, c.thread, c.model, !!c.pageOnly]);
          setChats((s) => ({ ...s, [id]: list }));
          if (c.thread) setThreads((s) => ({ ...s, [id]: c.thread! }));
          if (c.model) setPicks((s) => ({ ...s, [id]: c.model! }));
          if (c.pageOnly) setPageOnly((s) => ({ ...s, [id]: true }));
        }
        setLookedUp((s) => new Set(s).add(id));
      });
  }, [openId, lookedUp]);
  const wasBusy = useRef(false);
  useEffect(() => {
    const midAnswer = busy && wasBusy.current; // written when an answer starts and when it ends, not at every word
    wasBusy.current = busy;
    if (midAnswer) return;
    for (const [id, list] of Object.entries(chats)) {
      const now = [list, threads[id], picks[id], !!pageOnly[id]];
      if (now.every((v, i) => v === kept.current.get(id)?.[i])) continue;
      kept.current.set(id, now);
      saveConversation(id, { messages: list, thread: threads[id], model: picks[id], pageOnly: pageOnly[id] }).catch((e) =>
        console.warn('[AskThePage] keeping the conversation failed', e),
      );
    }
  }, [busy, chats, threads, picks, pageOnly]);
  useEffect(() => void pruneConversations().catch(() => undefined), []);

  // ---------- backend + token
  const checkBackend = useCallback(async () => {
    try {
      setHealth(await getHealth());
      setBackendOk(true);
    } catch {
      setBackendOk(false);
    }
  }, []);

  useEffect(() => {
    void checkBackend();
    void getToken().then((t) => setHasToken(Boolean(t)));
    void getConnection().then((c) => setMode(c?.mode ?? null));
  }, [checkBackend]);

  // the provider catalogue needs the access token and a running backend: load it again once both are there
  const reloadProviders = providers.reload;
  useEffect(() => {
    if (hasToken && backendOk) void reloadProviders();
  }, [hasToken, backendOk, reloadProviders]);

  // ---------- page loading: extract → check (free) → ready | ask the user (nothing is sent without a click)
  const readyState = (res: IngestResult, url: string, title: string, method: string, extra?: PageExtra): PageState => ({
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
    stale: res.stale,
    pdf: extra?.pdf,
    video: extra?.video,
    headings: extra?.headings ?? [],
    chat: extra?.chat,
    little: extra?.little,
  });

  const handleError = (e: unknown, set: (s: PageState) => void) => {
    loadedKey.current = null; // allow a retry
    if (e instanceof NeedsPermissionError) set({ kind: 'needs_permission' });
    else if (e instanceof PdfDownloadError && e.code === 'file_access') set({ kind: 'needs_file_access' });
    else if (e instanceof UnauthorizedError) {
      setHasToken(false);
      set({ kind: 'error', message: 'The access token is missing or wrong.' });
    } else if (e instanceof ApiError && e.code && KEY_ERRORS.has(e.code)) {
      set({ kind: 'error', message: e.message, keyProvider: (e.provider as ProviderId | undefined) ?? null });
    } else set({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
  };

  // navigated: the tab's URL has just changed, so its new content may still be on the way
  const loadPage = useCallback(async (t: ActiveTab | null, force = false, reindex = false, navigated = false): Promise<string | null> => {
    // Don't re-send a page that is already loading/loaded (title changes, #anchors, re-activations).
    const videoId = t ? youtubeVideoId(t.url) : null;
    const key = t ? (videoId ? `${t.id}|youtube:${videoId}` : `${t.id}|${t.url.split('#')[0]}`) : null;
    if (!force && key && key === loadedKey.current) return null;
    loadedKey.current = key;
    const seq = ++loadSeq.current; // ignore results from an older tab/URL
    const set = (s: PageState) => seq === loadSeq.current && setPage(s);
    if (!t) return set({ kind: 'idle' }), null;
    // browsing files of the repository whose code you're asking about: stay on the code (re-read: leave it)
    const inRepo = repoFromUrl(t.url);
    if (force) stickyRepo.current = null;
    const sticky = stickyRepo.current;
    if (inRepo && sticky && sticky.host === inRepo.host && sticky.path === inRepo.path) {
      return set(sticky.state), sticky.state.pageId;
    }
    setRepoRun(null);

    const kind = classifyUrl(t.url);
    if (kind === 'restricted') return set({ kind: 'restricted', reason: "Chrome doesn't allow extensions to read this page." }), null;

    try {
      if (t.url.toLowerCase().startsWith('file:') && !(await browser.extension.isAllowedFileSchemeAccess())) {
        return set({ kind: 'needs_file_access' }), null;
      }
      let read: PageRead | null = null;
      let videoFallback: VideoInfo['fallback'];
      if (kind === 'youtube') {
        try {
          read = await readYoutube(t, (step) => set({ kind: 'loading', step }));
        } catch (e) {
          // no captions / YouTube blocked the request: answer from the page text (title, description)
          if (e instanceof ApiError && (e.code === 'no_transcript' || e.code === 'blocked')) videoFallback = e.code;
          else if (e instanceof ApiError && e.code) throw new Error(e.message);
          else throw e;
        }
      }
      if (kind === 'pdf') {
        try {
          read = await readPdf(t, (step) => set({ kind: 'loading', step }));
        } catch (e) {
          // some sites serve a web page (viewer, login) at a .pdf URL: read that page instead
          if (!(e instanceof PdfDownloadError && e.code === 'not_pdf')) throw e;
        }
      }
      if (!read) {
        set({ kind: 'loading', step: 'Reading the page…' });
        try {
          const ex = await extractFromTab(t.id, navigated);
          // a chat app's conversation: private, so stop here and let the user decide (nothing was sent)
          if (ex.chat && ex.chat.site !== 'generic') {
            setChatRun(null);
            return set({ kind: 'chat', hint: ex.chat, url: ex.url }), null;
          }
          if (ex.markdown.trim()) {
            const body: PageBody = {
              url: ex.url,
              title: ex.title,
              markdown: ex.markdown,
              content_hash: await sha256(ex.markdown),
              source_type: 'html',
              metadata: { ...ex.metadata, method: ex.method, truncated: ex.truncated },
            };
            read = {
              body,
              method: ex.method,
              extra: {
                ...(videoFallback ? { video: { fallback: videoFallback } } : { little: littleText(ex) ?? undefined }),
                ...(ex.chat ? { chat: ex.chat } : {}),
              },
            };
          }
        } catch (e) {
          // Chrome's PDF viewer can't be scripted and URLs needn't end in .pdf: ask the server what it is
          if (!(await looksLikePdf(t.url))) throw e;
        }
        if (!read) {
          if (kind === 'pdf' || !(await looksLikePdf(t.url))) {
            return set({ kind: 'error', message: 'No readable text found on this page.' }), null;
          }
          read = await readPdf(t, (step) => set({ kind: 'loading', step }));
        }
      }
      const { body, method } = read;
      const extra: PageExtra = { ...read.extra, headings: headingsOf(body.markdown).slice(0, 6) };
      set({ kind: 'loading', step: 'Checking…' });
      const chk = await checkPage(body, reindex);
      if (chk.indexed) return set(readyState(chk.indexed, body.url, body.title, method, extra)), chk.indexed.page_id;
      if (chk.auto_index) {
        set({ kind: 'loading', step: 'Preparing…' });
        const res = await ingestPage(body);
        return set(readyState(res, body.url, body.title, method, extra)), res.page_id;
      }
      const usage = await getUsage().catch(() => null);
      set({ kind: 'needs_index', body, estimate: chk.estimate!, method, usage, reindex, extra });
      return null;
    } catch (e) {
      handleError(e, set);
      return null;
    }
  }, []);

  const indexPage = async (embed: boolean) => {
    if (page.kind !== 'needs_index') return;
    const { body, estimate, method, reindex, extra } = page;
    const seq = ++loadSeq.current;
    const set = (s: PageState) => seq === loadSeq.current && setPage(s);
    const needsEmbeddings = embed && estimate.chunks_to_embed > 0;
    set({
      kind: 'loading',
      step: needsEmbeddings ? 'Indexing with embeddings…' : 'Preparing…',
      startedAt: Date.now(),
      estSeconds: needsEmbeddings ? estimate.est_seconds : undefined,
    });
    try {
      const res = await ingestPage(body, embed, reindex);
      set(readyState(res, body.url, body.title, method, extra));
    } catch (e) {
      handleError(e, set);
    }
  };

  // ---------- a conversation (Phase C): read it, scrolling up for older messages
  const readChat = async () => {
    if (!tab) return;
    const tabId = tab.id;
    setChatRun({ busy: true, count: 0 });
    try {
      const res = await captureChatInTab(tabId, (count) => setChatRun((r) => (r?.busy ? { ...r, count } : r)));
      if ('error' in res) return setChatRun(res.error === 'cancelled' ? null : { busy: false, count: 0, error: res.message });
      if (!res.messages.length) return setChatRun({ busy: false, count: 0, error: 'No messages could be read here.' });
      setChatRun({ busy: true, count: res.messages.length, capture: res, step: 'Sending it to your backend…' });
      let out: IngestResult;
      let keywordNote = false;
      try {
        out = await ingestChat(res);
      } catch (e) {
        // no embedding key, or today's quota used up: keyword search still answers (and says so)
        if (!(e instanceof ApiError && (e.code === 'missing_key' || e.status === 429))) throw e;
        out = await ingestChat(res, false);
        keywordNote = true;
      }
      setChatRun({ busy: false, count: res.messages.length, capture: res });
      const ready = readyState(out, res.url, res.title, 'chat');
      if (ready.kind === 'ready') {
        ready.keywordOnly ||= keywordNote;
        ready.conversation = {
          site: res.site,
          messages: res.messages.length,
          people: res.participants.length,
          oldestReached: res.oldest_reached,
          ...(out.graph_job ? { graph: { status: 'building' as const } } : {}),
        };
      }
      setPage(ready);
      if (out.graph_job) void followGraph(out.graph_job, out.page_id);
    } catch (e) {
      if (e instanceof NeedsPermissionError) setPage({ kind: 'needs_permission' });
      setChatRun({ busy: false, count: 0, error: e instanceof Error ? e.message : String(e) });
    }
  };
  const cancelChat = () => tab && void stopChatCapture(tab.id);
  /** The chat's graph job, followed until it's done (every 3 s, at most 15 minutes), shown in the status line. */
  const followGraph = async (jobId: string, pageId: string) => {
    const setGraph = (graph: NonNullable<NonNullable<Extract<PageState, { kind: 'ready' }>['conversation']>['graph']>) =>
      setPage((p) => (p.kind === 'ready' && p.pageId === pageId && p.conversation ? { ...p, conversation: { ...p.conversation, graph } } : p));
    const until = Date.now() + 15 * 60_000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const j = await getJob(jobId);
        if (j.status === 'succeeded') {
          const r = j.result ?? {};
          return setGraph({ status: 'ready', topics: Number(r.topics ?? 0), decisions: Number(r.decisions ?? 0) });
        }
        if (j.status === 'failed' || j.status === 'cancelled') return setGraph({ status: 'failed' });
        const p = j.progress;
        setGraph({ status: 'building', step: p.total ? `${p.done ?? 0}/${p.total}` : undefined });
      } catch {
        /* a blip: keep following */
      }
    }
  };
  /** A page that also reads as a conversation (a forum thread): switch to reading it as one. */
  const readAsChat = (hint: ChatHint) => {
    if (page.kind !== 'ready') return;
    setChatRun(null);
    setPage({ kind: 'chat', hint, url: page.url });
  };

  // ---------- a repository's code (§25.2)
  const askAboutCode = async () => {
    const target = tab ? repoFromUrl(tab.url) : null;
    if (!target) return;
    // Chrome's permission prompt must come straight from the click: nothing awaited before it
    const granted = await browser.permissions.request({ origins: originsFor(target) }).catch(() => false);
    if (!granted) {
      setRepoRun({ busy: false, step: '', error: `AskThePage needs permission to read ${target.host} to download the code.` });
      return;
    }
    const ac = new AbortController();
    repoAbort.current = { ac };
    const progress = (step: string, done?: number, total?: number) => setRepoRun({ busy: true, step, done, total });
    try {
      progress('Downloading the code…');
      const { bytes, ref } = await downloadArchive(
        target,
        (n) => progress(`Downloading the code… ${(n / 1024 / 1024).toFixed(1)} MB`),
        ac.signal,
      );
      progress('Uploading…');
      const up = await uploadRepo(target.host, target.path, ref || target.ref, bytes);
      let result: Record<string, unknown> = { page_id: up.page_id, files: up.files, embedded: up.embedded };
      if (!up.page_id && up.job_id) {
        repoAbort.current = { ac, jobId: up.job_id };
        for (;;) {
          if (ac.signal.aborted) throw new DOMException('cancelled', 'AbortError');
          const job = await getJob(up.job_id);
          if (job.status === 'succeeded') {
            result = job.result ?? {};
            break;
          }
          if (job.status === 'failed' || job.status === 'cancelled')
            throw new Error(job.error?.message ?? 'Indexing the code was cancelled.');
          const p = job.progress;
          progress(job.status === 'queued' ? 'Waiting for a worker…' : `Indexing: ${p.step ?? 'working'}…`, p.done, p.total);
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      const files = Number(result.files ?? up.files ?? 0);
      const ready: PageState & { kind: 'ready' } = {
        kind: 'ready',
        pageId: String(result.page_id),
        url: `https://${target.host}/${target.path}`,
        title: `${target.path} (code)`,
        nTokens: 0,
        nChunks: Number(result.chunks ?? 0),
        strategy: 'rag',
        method: 'repository',
        cached: up.cached,
        embedModel: null,
        keywordOnly: Number(result.embedded ?? 1) === 0,
        embeddedChunks: Number(result.embedded ?? 0),
        stale: false,
        headings: [],
        repo: { host: target.host, path: target.path, commit: up.commit, files, embedded: Number(result.embedded ?? 0) },
      };
      stickyRepo.current = { host: target.host, path: target.path, state: ready };
      setRepoRun(null);
      // Shown only while still on this repository (another tab keeps its own page; coming back finds the code), and
      // the page itself may still be being read: that result comes too late now, and must not replace the code
      const now = await getActiveTab();
      const here = now ? repoFromUrl(now.url) : null;
      if (here?.host === target.host && here.path === target.path) {
        loadSeq.current++;
        setPage(ready);
      }
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      if (e instanceof UnauthorizedError) setHasToken(false);
      setRepoRun({
        busy: false,
        step: '',
        error: aborted ? undefined : e instanceof RepoDownloadError || e instanceof ApiError || e instanceof Error ? e.message : String(e),
      });
    } finally {
      repoAbort.current = null;
    }
  };

  const cancelRepo = () => {
    const run = repoAbort.current;
    run?.ac.abort();
    if (run?.jobId) void cancelJob(run.jobId);
  };

  // ---------- follow the active tab
  useEffect(() => {
    const refresh = async (navigated = false) => {
      const t = await getActiveTab();
      setTab(t);
      if (hasToken) void loadPage(t, false, false, navigated);
    };
    void refresh();
    // Page events come in bursts (URL change, then title, then 'complete'); act once they settle.
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let navigated = false; // one of the burst's events was a navigation
    const settled = (nav: boolean, ms = 600) => {
      navigated ||= nav;
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        void refresh(navigated);
        navigated = false;
      }, ms);
    };
    // Switching to a page that's already open: nothing more is coming, so only long enough to pass over tabs quickly.
    const onActivated = async ({ tabId }: { tabId: number }) => {
      const open = await browser.tabs.get(tabId).then((t) => t.status === 'complete', () => false);
      settled(!open, open ? 150 : 600);
    };
    // onUpdated fires for EVERY tab (background tabs too) — only react to the active one.
    const onUpdated = async (tabId: number, info: { status?: string; url?: string }) => {
      if (!(info.status === 'complete' || info.url)) return;
      const active = await getActiveTab();
      if (active?.id === tabId) settled(true);
    };
    browser.tabs.onActivated.addListener(onActivated);
    browser.tabs.onUpdated.addListener(onUpdated);
    return () => {
      clearTimeout(debounce);
      browser.tabs.onActivated.removeListener(onActivated);
      browser.tabs.onUpdated.removeListener(onUpdated);
    };
  }, [hasToken, loadPage]);

  // ---------- ask about selection (context menu → background → storage.session → here)
  /** Sends the selection as its own small page (no embeddings: free). Returns its page id, or null. */
  const sendSelection = async (sel: PendingSelection): Promise<string | null> => {
    const seq = ++selSeq.current;
    const set = (v: SelectionView | null) => seq === selSeq.current && setSelection(v);
    set({ ...sel, status: 'loading' });
    try {
      const res = await ingestPage(
        {
          url: selectionPageUrl(sel.url),
          title: `Selection · ${sel.title || 'page'}`.slice(0, 1000),
          markdown: sel.text,
          content_hash: await sha256(sel.text),
          source_type: 'selection',
          metadata: { truncated: sel.truncated, chars: sel.text.length },
        },
        false,
      );
      set({ ...sel, status: 'ready', pageId: res.page_id });
      return res.page_id;
    } catch (e) {
      if (e instanceof UnauthorizedError) setHasToken(false);
      set({ ...sel, status: 'error', error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };

  const clearSelection = () => {
    selSeq.current++; // ignore a send still in flight
    setSelection(null);
  };

  useEffect(() => {
    if (!hasToken) return;
    const take = (p: PendingSelection | undefined) => {
      if (!p || p.at <= lastPendingAt.current || Date.now() - p.at > PENDING_TTL_MS) return;
      lastPendingAt.current = p.at; // the get() below and onChanged can both deliver the same one
      void browser.storage.session.remove(PENDING_KEY);
      void sendSelection(p);
    };
    void browser.storage.session.get(PENDING_KEY).then((r) => take(r[PENDING_KEY] as PendingSelection | undefined));
    const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area === 'session' && changes[PENDING_KEY]) take(changes[PENDING_KEY].newValue as PendingSelection | undefined);
    };
    browser.storage.onChanged.addListener(onChanged);
    return () => browser.storage.onChanged.removeListener(onChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasToken]);

  // A selection belongs to one tab and document: switching tabs or navigating ends it.
  // Depends on `tab` only, so a selection that arrives before the panel's tab state catches up survives.
  useEffect(() => {
    const sel = selectionRef.current;
    if (sel && tab && (tab.id !== sel.tabId || !sameDocument(tab.url, sel.url))) clearSelection();
  }, [tab]);

  // Ctrl/Cmd+K focuses the question box from anywhere in the panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---------- chat
  const lastQuestionId = [...messages].reverse().find((m) => m.role === 'user')?.id;
  const lastAnswerId = [...messages].reverse().find((m) => m.role === 'assistant')?.id;
  const choices = providers.catalog
    ? answerChoices(providers.catalog, providers.keys, providers.prefs, providers.models.answer, {
        available: health?.installation_roles?.answer === true,
        cloud: mode === 'cloud',
        model: health?.installation_answer,
      })
    : null;
  const convModel = choices ? conversationModel(choices, chatKey ? picks[chatKey] : undefined) : null;
  // web search set up: the user's Tavily key, or this backend's own, and not switched off in Settings
  const webModel = providers.models.web;
  const webAvailable = webModel !== 'off' && (!!webModel || health?.installation_roles?.web === true);
  // The model failed (rate limit, outage, retired model), or a rate limit is being waited out: offer another
  // model, to answer now. While waiting, the waiting request is stopped first (switchNow).
  const switchFor = (m: Msg) => {
    if (!choices || m.id !== lastAnswerId || m.web) return undefined;
    const waiting = m.streaming && busy ? m.statusWaitingFor : undefined;
    const failed = !busy && m.error ? m.errorCode ?? '' : '';
    if (!waiting && !['rate_limited', 'provider_unavailable', 'model_not_found'].includes(failed)) return undefined;
    const role = waiting ? waiting.role : m.errorRole;
    if (role && role !== 'answer' && role !== 'fallback') return undefined; // another job's limit: another model won't help
    const provider = waiting ? waiting.provider : m.errorProvider;
    const current = convModel?.option ?? null;
    const currentProvider = current ? (current.provider ?? current.via) : null;
    const alt = alternativeTo(choices, {
      value: current?.value ?? null,
      // the backup failed too: neither its provider nor the answer model's
      providers: role === 'fallback' ? [provider, currentProvider] : [provider ?? currentProvider],
      sameProviderOk: failed === 'model_not_found',
    });
    if (!alt) return undefined;
    return {
      label: alt.provider ? shortModel(alt.model) : alt.model,
      provider: alt.providerName,
      onClick: () => (waiting ? switchNow(m, alt.value) : retry(m, false, alt.value)),
    };
  };
  // Stop the request that's waiting out a limit; once it has stopped, ask again with the other model
  const pendingSwitch = useRef<{ id: number; model: string } | null>(null);
  const switchNow = (m: Msg, model: string) => {
    pendingSwitch.current = { id: m.id, model };
    abortRef.current?.abort();
  };
  // the X-Model-Answer header for this conversation's questions (nothing when it's the default)
  const answerFor = (key: string, pick?: string) => {
    if (!choices) return undefined;
    const m = conversationModel(choices, pick ?? picks[key]);
    return answerHeader(m.option, choices.defaultValue);
  };
  // A one-time tip: no reranker anywhere (no Jina key of the user's, none on this backend) and not turned off on purpose
  const rerankModel = providers.models.rerank;
  const rerankTipDue =
    providers.ready &&
    health !== null &&
    rerankModel !== 'off' &&
    !rerankModel &&
    health.installation_roles?.rerank !== true &&
    !(providers.prefs.dismissed ?? []).includes('rerank-tip');
  const dismissRerankTip = () =>
    void updatePrefs((p) => ({ ...p, dismissed: [...new Set([...(p.dismissed ?? []), 'rerank-tip'])] })); // the storage listener re-reads it

  /** Retry a failed answer, or regenerate the last one: drop the question/answer pair and ask again. */
  const retry = (failed: Msg, regenerate = false, model?: string) => {
    if (!chatKey) return;
    const list = chats[chatKey] ?? [];
    const i = list.findIndex((m) => m.id === failed.id);
    const prev = list[i - 1];
    if (prev?.role !== 'user') return;
    setChats((c) => ({ ...c, [chatKey]: (c[chatKey] ?? []).filter((m) => m.id !== failed.id && m.id !== prev.id) }));
    const question = prev.text;
    const withImages = prev.images?.length ? { images: prev.images } : {}; // the same images again
    const withModel = model ? { model } : {};
    void ask(question, regenerate ? { fresh: true, regenerate: true, ...withImages, ...withModel } : { ...withImages, ...withModel });
  };
  // "Answer with … instead of waiting": the waiting request has stopped (busy is off) → ask again with that model
  useEffect(() => {
    const pending = pendingSwitch.current;
    if (busy || !pending || !chatKey) return;
    pendingSwitch.current = null;
    const msg = (chats[chatKey] ?? []).find((m) => m.id === pending.id);
    if (msg) retry(msg, false, pending.model);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the stopped request has finished
  }, [busy]);
  /** A stopped answer: its question back in the input (and the answer gone), to change and send again. */
  const editQuestion = (stopped: Msg) => {
    if (!chatKey) return;
    const list = chats[chatKey] ?? [];
    const i = list.findIndex((m) => m.id === stopped.id);
    const prev = list[i - 1];
    if (prev?.role !== 'user') return;
    setChats((c) => ({ ...c, [chatKey]: (c[chatKey] ?? []).filter((m) => m.id !== stopped.id && m.id !== prev.id) }));
    setInput(prev.text);
    if (prev.images?.length) {
      // its images back too, ready to send again (already prepared)
      const again = prev.images.map((url) => ({ id: nextId++, url }));
      imagesRef.current = again;
      setImages(again);
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  /** Send a new question (typed, a quick action or a suggestion), with the attached images if any. */
  const send = (question: string) => {
    if (!tab || busy) return;
    const ready = images.flatMap((i) => (i.url ? [i.url] : []));
    if (ready.length !== images.length) return; // still preparing one (the composer waits too)
    if (chatKey) void ask(question, ready.length ? { images: ready } : {});
    // the page can't answer yet: keep the question, with a reply saying what to do (lib/held.ts)
    else setHeld((h) => [...h, { id: nextId++, text: question, images: ready, tabId: tab.id, url: tab.url }]);
    setImages([]);
    setImageNote(null);
  };

  /** Attach images (up to MAX_IMAGES per question): each is prepared (scaled, re-encoded) before it can be sent. */
  const addImages = (files: File[]) => {
    if (!canType) return; // nothing to ask about (the input is disabled too)
    setImageNote(null);
    if (!files.length) return;
    if (providers.models.vision === 'off') return setImageNote('Images are off in Settings (Models → Images): turn them on to ask about pictures.');
    const room = MAX_IMAGES - imagesRef.current.length;
    if (room <= 0) return setImageNote(`Up to ${MAX_IMAGES} images per question.`);
    const take = files.slice(0, room);
    if (files.length > room) setImageNote(`Up to ${MAX_IMAGES} images per question: ${files.length - room} not attached.`);
    const slots = take.map(() => ({ id: nextId++, url: null }));
    imagesRef.current = [...imagesRef.current, ...slots]; // a second paste right away counts these too
    setImages(imagesRef.current);
    take.forEach((file, i) => {
      const id = slots[i]!.id;
      prepareImage(file).then(
        (url) => setImages((cur) => cur.map((a) => (a.id === id ? { ...a, url } : a))),
        (e) => {
          setImages((cur) => cur.filter((a) => a.id !== id));
          setImageNote(e instanceof ImageError ? e.message : "This image couldn't be read. Try a PNG or JPEG.");
        },
      );
    });
  };
  const removeImage = (id: number) => {
    setImages((cur) => cur.filter((a) => a.id !== id));
    setImageNote(null);
  };

  // paste an image anywhere in the panel (a snip with Win+Shift+S, a copied picture); pasted text is left alone
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = e.clipboardData ? imagesInPaste(e.clipboardData) : [];
      if (!files.length) return;
      e.preventDefault();
      addImagesRef.current(files);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, []);
  const addImagesRef = useRef(addImages);
  addImagesRef.current = addImages;
  const updateLast = (key: string, patch: (m: Msg) => Msg) =>
    setChats((c) => {
      const list = [...(c[key] ?? [])];
      const last = list[list.length - 1];
      if (!last) return c;
      list[list.length - 1] = patch(last);
      return { ...c, [key]: list };
    });

  // fresh: skip the answer cache. regenerate: replace the conversation's last turn (the backend branches from
  // the checkpoint before it, so memory never holds the question twice). images: prepared data URLs sent with this
  // question only (lib/images.ts).
  // model: answer with this one ("Try with another model"), which then answers the rest of the conversation
  const ask = async (question: string, opts: { fresh?: boolean; regenerate?: boolean; images?: string[]; model?: string } = {}) => {
    if (!chatKey || !tab || busy) return;
    const key = chatKey;
    if (opts.model) setPicks((s) => ({ ...s, [key]: opts.model! }));
    const forSelection = selectionId !== null;
    setChats((c) => ({
      ...c,
      [key]: [
        // a new question discards any search offer still waiting (the backend does the same)
        ...(c[key] ?? []).map((m) =>
          m.approval?.status === 'pending' ? { ...m, approval: { ...m.approval, status: 'expired' as const } } : m,
        ),
        { id: nextId++, role: 'user', text: question, ...(opts.images?.length ? { images: opts.images } : {}) },
        { id: nextId++, role: 'assistant', text: '', streaming: true, status: 'Thinking…' },
      ],
    }));
    setBusy(true);
    ripple('send');
    const ac = new AbortController();
    abortRef.current = ac;

    const run = async (pageId: string, retried: boolean): Promise<void> => {
      let needsRetry = false;
      await streamChat(
        {
          page_id: pageId,
          question,
          ...(opts.images?.length ? { images: opts.images } : {}),
          ...(threads[key] ? { thread_id: threads[key] } : {}),
          ...(opts.fresh ? { fresh: true } : {}),
          ...(opts.regenerate ? { regenerate: true } : {}),
          ...(pageOnly[key] ? { page_only: true } : {}),
          ...(!forSelection && page.kind === 'ready' && page.little ? { little_text: page.little } : {}),
        },
        {
          onStatus: (s, waitS, waitingFor) =>
            updateLast(key, (m) => ({
              ...m,
              status: s,
              statusUntil: waitS ? Date.now() + waitS * 1000 : undefined,
              statusWaitingFor: waitingFor,
            })),
          onToken: (t) =>
            updateLast(key, (m) => ({ ...m, text: m.text + t, status: undefined, statusUntil: undefined, statusWaitingFor: undefined })),
          // the checker found the first draft unsupported → a better answer replaces it
          onAnswerReset: () => updateLast(key, (m) => ({ ...m, text: '', citations: undefined, status: 'Double-checking…' })),
          onCitations: (c) => updateLast(key, (m) => ({ ...m, citations: c })),
          onApproval: (a) =>
            updateLast(key, (m) => ({
              ...m,
              status: undefined,
              approval: {
                kind: a.kind,
                query: a.query ?? '',
                url: a.url,
                reason: a.reason,
                threadId: a.thread_id,
                status: 'pending',
              },
            })),
          onWarning: (w) => updateLast(key, (m) => ({ ...m, warnings: [...(m.warnings ?? []), w] })),
          onDone: (d) => {
            setThreads((t) => ({ ...t, [key]: d.thread_id }));
            updateLast(key, (m) => ({ ...m, done: d, streaming: false, status: undefined }));
            if (!d.awaiting_approval) ripple('done');
          },
          onError: (err) => {
            if (err.code === 'page_not_found' && !retried) {
              needsRetry = true;
              return;
            }
            const wait = err.retry_after_s ?? undefined;
            updateLast(key, (m) => ({
              ...m,
              error: err.message,
              errorCode: err.code,
              errorProvider: err.provider,
              errorRole: err.role,
              retryAfterS: wait,
              retryAt: wait ? Date.now() + wait * 1000 : undefined,
              streaming: false,
              status: undefined,
              statusUntil: undefined,
            }));
          },
        },
        ac.signal,
        answerFor(key, opts.model),
      );
      if (needsRetry) {
        // the stored page was deleted (e.g. "Re-index"): send it again, then retry once
        updateLast(key, (m) => ({ ...m, status: forSelection ? 'Re-sending the selection…' : 'Re-reading the page…' }));
        const sel = selectionRef.current;
        const newId = forSelection && sel ? await sendSelection(sel) : await loadPage(tab, true);
        if (newId) await run(newId, true);
        else updateLast(key, (m) => ({ ...m, status: undefined, error: 'The page needs to be indexed again (see above).' }));
      }
    };

    try {
      await run(key, false);
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      if (e instanceof UnauthorizedError) setHasToken(false);
      updateLast(key, (m) => ({
        ...m,
        streaming: false,
        status: undefined,
        error: aborted ? undefined : e instanceof Error ? e.message : String(e),
        note: aborted ? 'Stopped.' : m.note,
        stopped: aborted || m.stopped,
      }));
    } finally {
      updateLast(key, (m) => ({ ...m, streaming: false }));
      setBusy(false);
      abortRef.current = null;
    }
  };

  // Held questions: ask them, one after the other, as soon as the page (or the selection) can answer
  useEffect(() => {
    const next = held[0];
    if (!next || !chatKey || needsKeys || busy || selection?.status === 'loading') return;
    if (!tab || tab.id !== next.tabId || !sameDocument(tab.url, next.url)) return; // another page: see below
    setHeld((h) => h.slice(1));
    void ask(next.text, next.images.length ? { images: next.images } : {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the page becomes ready, or the last answer ends
  }, [held, chatKey, needsKeys, busy, selection?.status]);
  // They were about that page: on another tab or page they go back into the box, never to a page they weren't meant for
  useEffect(() => {
    const away = tab ? held.filter((h) => h.tabId !== tab.id || !sameDocument(h.url, tab.url)) : held;
    if (!away.length) return;
    setHeld((h) => h.filter((x) => !away.includes(x)));
    setInput((cur) => [...away.map((h) => h.text), cur].filter((t) => t.trim()).join('\n'));
    const back = away.flatMap((h) => h.images).slice(0, MAX_IMAGES - imagesRef.current.length);
    if (back.length) setImages((cur) => [...cur, ...back.map((url) => ({ id: nextId++, url }))]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the tab or its page changes
  }, [tab]);

  /** Delete the open page (or selection) and its conversation from the server, then show it as new. */
  const forget = async () => {
    if (!chatKey || busy) return;
    const key = chatKey;
    try {
      await deletePage(key, threads[key]);
    } catch (e) {
      if (e instanceof UnauthorizedError) setHasToken(false);
      console.warn('[AskThePage] forget failed', e);
      return;
    }
    setChats(({ [key]: _gone, ...rest }) => rest);
    setThreads(({ [key]: _gone, ...rest }) => rest);
    setPicks(({ [key]: _gone, ...rest }) => rest);
    kept.current.delete(key);
    void removeConversation(key);
    if (selectionId === key) clearSelection();
    else void loadPage(tab, true); // the page now needs your OK again before anything is sent
  };

  /** The user's answer to a web-search offer. Approve streams the web answer into a new message. */
  const decide = async (msg: Msg, action: 'approve' | 'reject', query: string) => {
    const appr = msg.approval;
    if (!chatKey || busy || !appr || appr.status !== 'pending') return;
    const key = chatKey;
    const setApproval = (status: NonNullable<Msg['approval']>['status'], searchedFor?: string) =>
      setChats((c) => ({
        ...c,
        [key]: (c[key] ?? []).map((m) => (m.id === msg.id && m.approval ? { ...m, approval: { ...m.approval, status, searchedFor } } : m)),
      }));
    setApproval('sending');
    if (action === 'approve') {
      setChats((c) => ({
        ...c,
        [key]: [
          ...(c[key] ?? []),
          {
            id: nextId++,
            role: 'assistant',
            text: '',
            streaming: true,
            web: true,
            status: appr.kind === 'fetch_link' ? 'Reading the link…' : 'Searching the web…',
          },
        ],
      }));
    }
    setBusy(true);
    const ac = new AbortController();
    abortRef.current = ac;
    let outcome: NonNullable<Msg['approval']>['status'] = action === 'approve' ? 'approved' : 'rejected';
    const onWeb = (patch: (m: Msg) => Msg) => action === 'approve' && updateLast(key, patch);
    try {
      await resumeChat(
        { page_id: key, thread_id: appr.threadId, action, ...(appr.kind === 'web_search' ? { query } : {}) },
        {
          onStatus: (s, waitS) =>
            onWeb((m) => ({ ...m, status: s, statusUntil: waitS ? Date.now() + waitS * 1000 : undefined })),
          onToken: (t) => onWeb((m) => ({ ...m, text: m.text + t, status: undefined, statusUntil: undefined })),
          onCitations: (c) => onWeb((m) => ({ ...m, citations: c })),
          onWarning: (w) => onWeb((m) => ({ ...m, warnings: [...(m.warnings ?? []), w] })),
          onDone: (d) => {
            setThreads((t) => ({ ...t, [key]: d.thread_id }));
            onWeb((m) => ({ ...m, done: d, streaming: false, status: undefined }));
            if (action === 'approve') ripple('done');
          },
          onError: (err) => {
            if (err.code === 'nothing_pending') outcome = 'expired';
            const wait = err.retry_after_s ?? undefined;
            onWeb((m) => ({
              ...m,
              error: err.code === 'nothing_pending' ? 'This search offer has expired. Ask the question again.' : err.message,
              errorCode: err.code,
              retryAfterS: wait,
              retryAt: wait ? Date.now() + wait * 1000 : undefined,
              streaming: false,
              status: undefined,
            }));
          },
        },
        ac.signal,
        answerFor(key),
      );
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      if (e instanceof UnauthorizedError) setHasToken(false);
      if (!aborted && action === 'reject') outcome = 'pending'; // let the user decide again
      onWeb((m) => ({
        ...m,
        streaming: false,
        status: undefined,
        error: aborted ? undefined : e instanceof Error ? e.message : String(e),
        note: aborted ? 'Stopped.' : m.note,
        stopped: aborted || m.stopped,
      }));
    } finally {
      setApproval(outcome, outcome === 'approved' ? query : undefined);
      onWeb((m) => ({ ...m, streaming: false }));
      setBusy(false);
      abortRef.current = null;
    }
  };

  /** Opens a source: a web result or a repository's file in a new tab, anything else at its place on the page. What the
   *  source is decides, not how the answer came about: a search the agent ran by itself has web sources too. */
  const showCitation = async (msg: Msg, cite: Citation) => {
    if (cite.kind === 'web' || cite.kind === 'code') {
      const safe = cite.kind === 'web' ? /^https?:\/\//i : /^https:\/\//i;
      if (cite.url && safe.test(cite.url)) await browser.tabs.create({ url: cite.url, active: true });
      return;
    }
    if (!tab || !chatKey) return;
    const setNote = (note: string | undefined) =>
      setChats((c) => ({ ...c, [chatKey]: (c[chatKey] ?? []).map((m) => (m.id === msg.id ? { ...m, note } : m)) }));
    const pdfPage = !selectionId && page.kind === 'ready' && page.pdf ? pdfPageOf(cite.heading_path) : null;
    const videoAt =
      !selectionId && page.kind === 'ready' && page.video && !page.video.fallback ? timeOfSection(cite.heading_path) : null;
    if (videoAt !== null) {
      try {
        const ok = await seekVideo(tab.id, videoAt);
        setNote(ok ? `Playing from ${fmtTime(videoAt)}.` : `This is at ${fmtTime(videoAt)} in the video.`);
      } catch (e) {
        console.warn('[AskThePage] video seek failed', e);
        setNote(`This is at ${fmtTime(videoAt)} in the video.`);
      }
      return;
    }
    if (pdfPage !== null) {
      // Chrome's PDF viewer can't be scripted or highlighted, and it reads #page=N only when it loads
      // (changing the fragment alone doesn't move it: tested week 5). So set the page, then reload;
      // the PDF comes from the cache.
      try {
        const current = (await browser.tabs.get(tab.id)).url ?? tab.url;
        const target = `${current.split('#')[0]}#page=${pdfPage}`;
        if (current !== target) await browser.tabs.update(tab.id, { url: target });
        await browser.tabs.reload(tab.id);
        setNote(`Showing page ${pdfPage} of the PDF.`);
      } catch (e) {
        console.warn('[AskThePage] PDF page jump failed', e);
        setNote(`This is on page ${pdfPage} of the PDF.`);
      }
      return;
    }
    try {
      const r = await highlightInTab(tab.id, cite.quote);
      const note = r.found ? undefined : "Couldn't find that passage on the page (it may be hidden or collapsed).";
      setChats((c) => ({ ...c, [chatKey]: (c[chatKey] ?? []).map((m) => (m.id === msg.id ? { ...m, note } : m)) }));
    } catch (e) {
      console.warn('[AskThePage] highlight failed', e);
      setNote("This page can't be highlighted (Chrome doesn't let extensions mark up this kind of page).");
    }
  };

  const giveFeedback = async (msg: Msg, value: 0 | 1) => {
    if (!msg.done?.trace_id || !chatKey) return;
    const mark = (feedback: 0 | 1 | undefined) =>
      setChats((c) => ({ ...c, [chatKey]: (c[chatKey] ?? []).map((m) => (m.id === msg.id ? { ...m, feedback } : m)) }));
    mark(value);
    try {
      await sendFeedback(msg.done.trace_id, value);
    } catch (e) {
      console.warn('[AskThePage] feedback failed', e);
      mark(undefined);
    }
  };

  // ---------- render
  if (hasToken === false || switching)
    return (
      <ConnectScreen
        onCancel={hasToken ? () => setSwitching(false) : undefined}
        onConnected={() => {
          loadedKey.current = null;
          setSwitching(false);
          setHasToken(true);
          void getConnection().then((c) => setMode(c?.mode ?? null));
          void checkBackend();
        }}
      />
    );

  // where data goes: the user's choice per job; a job with no choice runs on the backend's own keys, if it has them
  const flowModels: Record<string, string | undefined> = {};
  for (const role of ['answer', 'helper', 'vision', 'fallback', 'embed', 'rerank', 'web'] as const)
    flowModels[role] = providers.models[role] ?? (health?.installation_roles?.[role] === false ? 'off' : undefined);

  const repoTarget = tab ? repoFromUrl(tab.url) : null;

  // What the next answer will read, shown at the input (scope visible where you type).
  const composerContext: ComposerContext | null = selection
    ? {
        kind: selection.pasted ? 'pasted' : 'selection',
        title: selection.pasted ? 'Pasted text' : 'Selection',
        detail: `${wordCount(selection.text).toLocaleString()} words${selection.truncated ? ' (trimmed)' : ''}`,
        text: selection.text,
        status: selection.status,
        error: selection.error,
        onRemove: clearSelection,
        onRetry: () => void sendSelection(selection),
      }
    : page.kind === 'ready'
      ? {
          kind: page.pdf ? 'pdf' : page.video && !page.video.fallback ? 'video' : 'page',
          title: page.title || 'This page',
          // facts people care about in the chip; how it's searched only in the tooltip
          detail: page.pdf
            ? `${page.pdf.pages} page${page.pdf.pages === 1 ? '' : 's'}`
            : page.video?.durationS
              ? fmtTime(page.video.durationS)
              : page.repo
                ? `code · ${page.repo.files} files`
                : page.conversation
                  ? `${page.conversation.messages.toLocaleString()} messages`
                  : undefined,
          about: page.strategy === 'stuff' ? 'read whole' : page.keywordOnly ? 'keyword search' : 'semantic search',
        }
      : null;

  const pageTitle = page.kind === 'ready' ? page.title : page.kind === 'needs_index' ? page.body.title : (tab?.title ?? '');
  const refresh = () => void loadPage(tab, true);

  // Before the first question the input sits in the middle of the panel; it glides down when the chat starts. Not
  // while a notice (permission, indexing choice, error) needs the room.
  const notice = !selection && ['needs_permission', 'needs_file_access', 'needs_index', 'error'].includes(page.kind);
  const centered = messages.length === 0 && !held.length && !notice;

  const suggestions = selectionId
    ? starters('selection')
    : page.kind === 'ready'
      ? starters(page.conversation ? 'chat' : page.pdf ? 'pdf' : page.video && !page.video.fallback ? 'video' : 'page', page.headings)
      : starters('page');

  // questions waiting for the page, with one reply: what to do, or that it's on its way (none while answering another)
  const heldMessages = held.length > 0 && (
    <>
      {held.map((h) => (
        <UserMessage key={h.id} text={h.text} images={h.images} />
      ))}
      {!busy && (
        <div role="status">
          <AssistantMessage
            msg={{
              id: 0,
              role: 'assistant',
              text: heldReply(page, {
                reading: chatRun?.busy,
                selection: selection && selection.status !== 'ready' ? selection.status : undefined,
              }),
            }}
            own
            onCite={() => {}}
            onFeedback={() => {}}
          />
        </div>
      )}
    </>
  );

  return (
    <main
      className="relative flex h-screen flex-col"
      // Settings covers the chat: what's behind it is hidden (no edges through the glass, nothing reachable by Tab)
      data-settings-open={settings ? '' : undefined}
      // drop images anywhere on the panel; other drops are refused (never opened in the panel)
      onDragEnter={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = canType ? 'copy' : 'none';
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        if (canType && !settings) addImages([...e.dataTransfer.files]); // not into a hidden chat
      }}
    >
      {dragging && canType && (
        <div className="pointer-events-none absolute inset-2 z-50 grid place-items-center rounded-2xl border-2 border-dashed border-brand/50 bg-background/80 backdrop-blur-sm">
          <p className="text-sm font-medium text-brand">Drop images to ask about them (up to {MAX_IMAGES})</p>
        </div>
      )}
      <SceneCanvas theme={theme} calm={messages.length > 0 || held.length > 0} activity={activity} />
      <Header
        page={
          tab ? (
            <PageButton
              title={pageTitle}
              favicon={tab.favIconUrl}
              url={tab.url}
              status={<PageStatus page={page} />}
              statusText={pageStatusText(page)}
              tone={pageTone(page)}
              onRefresh={page.kind === 'ready' || page.kind === 'error' ? refresh : undefined}
            />
          ) : undefined
        }
        theme={theme}
        onTheme={chooseTheme}
        onSettings={() => openSettings()}
        flows={dataFlows(flowModels, mode ?? 'self')}
        backendOk={backendOk}
        onForget={chatKey && !busy ? () => void forget() : undefined}
        canReset={messages.length > 0 && !busy}
        onNewChat={() => {
          if (!chatKey) return;
          setChats((c) => ({ ...c, [chatKey]: [] }));
          setThreads(({ [chatKey]: _old, ...rest }) => rest); // next question starts a fresh memory thread
          setPicks(({ [chatKey]: _old, ...rest }) => rest); // and with the default model
          setPageOnly(({ [chatKey]: _old, ...rest }) => rest); // and web search when needed
        }}
      />

      {backendOk === false && (
        <Banner>
          <span>
            {mode === 'cloud' ? (
              "AskThePage Cloud can't be reached right now."
            ) : (
              <>
                Your backend isn't reachable. Start it: <code>docker compose up -d</code> (or <code>uv run python run.py</code> in{' '}
                <code>backend</code>).
              </>
            )}
          </span>
          <Button variant="outline" size="xs" onClick={() => void checkBackend().then(() => loadPage(tab, true))}>
            Retry
          </Button>
        </Banner>
      )}

      {!selection && page.kind === 'ready' && (page.keywordOnly || page.stale) && page.strategy !== 'stuff' && (
        <Banner>
          <span className="flex-1">
            {page.keywordOnly
              ? 'This page uses keyword search only. Semantic search answers reworded questions better.'
              : 'This page was indexed before the improved cleaning (about half the chunks now).'}
          </span>
          <Button variant="outline" size="xs" disabled={busy} onClick={() => void loadPage(tab, true, true)}>
            {page.keywordOnly ? 'Upgrade' : 'Re-index'}
          </Button>
        </Banner>
      )}

      {!selection && page.kind === 'ready' && page.little && (
        <Banner>
          <span className="flex-1">
            {LITTLE_TEXT[page.little].title}. {LITTLE_TEXT[page.little].hint}
          </span>
          <Button variant="outline" size="xs" disabled={busy} onClick={refresh}>
            Read again
          </Button>
        </Banner>
      )}

      {!selection && page.kind === 'ready' && page.video?.fallback && (
        <Banner>
          <span className="flex-1">
            {page.video.fallback === 'no_transcript'
              ? "This video has no captions, so answers use only the page's text (title and description)."
              : "YouTube didn't return the captions just now, so answers use only the page's text. Try ↻ in a minute."}
          </span>
        </Banner>
      )}

      {!selection && page.kind === 'ready' && page.pdf && (page.pdf.truncated || page.pdf.pagesWithText < page.pdf.pagesRead) && (
        <Banner>
          <span>
            {page.pdf.truncated
              ? `Only the first ${page.pdf.pagesRead.toLocaleString()} of ${page.pdf.pages.toLocaleString()} pages were read. `
              : ''}
            {page.pdf.pagesWithText < page.pdf.pagesRead
              ? `${(page.pdf.pagesRead - page.pdf.pagesWithText).toLocaleString()} page(s) have no text (probably scanned), so answers can't use them.`
              : ''}
          </span>
        </Banner>
      )}



      {/* Message Scroller (shadcn AI Elements): follows a streaming answer, stops following when the user
          scrolls up, and shows a jump-to-latest button. No scroll anchors: pinning the question to the top
          stopped following long answers (week 4 test). */}
      <MessageScrollerProvider autoScroll key={chatKey ?? 'none'}>
        <MessageScroller className="flex-1">
          <MessageScrollerViewport aria-label="Conversation">
            <MessageScrollerContent className="scene-text reading-column-padded gap-5 px-4 py-4">
        {needsKeys &&
          (providers.lock === 'locked' ? <UnlockCard /> : <SetupCard state={providers} onOpenSettings={() => openSettings()} />)}
        {!chatKey && heldMessages}
        {!selection && page.kind === 'needs_permission' && (
          <Notice
            title="Allow AskThePage to read pages"
            description="Chrome asks once. Pages are still only sent when you click."
            action={
              <Button size="sm" onClick={async () => (await requestPageAccess()) && void loadPage(tab, true)}>
                Allow reading pages
              </Button>
            }
          />
        )}
        {!selection && page.kind === 'needs_file_access' && (
          <Notice
            title="Allow access to local files"
            description="To read files opened from your computer (file://), Chrome needs one setting: on the extension's details page, turn on “Allow access to file URLs”, then come back and press Try again."
            action={
              <div className="flex gap-2">
                <Button
                  size="sm"
                  onClick={() => void browser.tabs.create({ url: `chrome://extensions/?id=${browser.runtime.id}` })}
                >
                  Open extension settings
                </Button>
                <Button size="sm" variant="outline" onClick={refresh}>
                  Try again
                </Button>
              </div>
            }
          />
        )}
        {!needsKeys && !selection && repoTarget && !(page.kind === 'ready' && page.repo) && (
          <RepoCard
            path={repoTarget.path}
            host={repoTarget.host}
            refName={repoTarget.ref}
            run={repoRun}
            onIndex={() => void askAboutCode()}
            onCancel={repoRun?.busy ? cancelRepo : undefined}
          />
        )}
        {!selection && page.kind === 'chat' && (
          <ChatCard hint={page.hint} run={chatRun} onRead={() => void readChat()} onCancel={chatRun?.busy ? cancelChat : undefined} />
        )}
        {!selection && page.kind === 'ready' && page.chat && !page.repo && (
          <Banner>
            <span className="flex-1">
              This page looks like a conversation ({page.chat.visible} messages). Read it as one to ask who said what.
            </span>
            <Button variant="outline" size="xs" onClick={() => page.chat && readAsChat(page.chat)}>
              Read as a conversation
            </Button>
          </Banner>
        )}
        {!needsKeys && !selection && page.kind === 'needs_index' && (
          <IndexCard
            onSettings={() => openSettings('gemini')}
            body={page.body}
            estimate={page.estimate}
            usage={page.usage}
            reindex={page.reindex}
            little={page.extra?.little}
            onReadAgain={refresh}
            onIndex={(embed) => void indexPage(embed)}
          />
        )}
        {!selection && page.kind === 'error' && (
          <Notice
            title="Couldn't read this page"
            description={page.message}
            destructive
            action={
              <div className="flex gap-2">
                {page.keyProvider !== undefined && (
                  <Button size="sm" onClick={() => openSettings(page.keyProvider ?? null)}>
                    Fix in Settings
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={refresh}>
                  Try again
                </Button>
              </div>
            }
          />
        )}

        {/* animated themes keep the empty panel for the art: the suggestions live in the input instead */}
        {!needsKeys && chatKey && messages.length === 0 && theme === 'plain' && (
          <EmptyState
            className={centered ? 'mt-auto mb-1' : undefined}
            suggestions={suggestions}
            title={selectionId ? 'Ask about the selected text' : undefined}
            disabled={busy}
            onPick={send}
          />
        )}

        {messages.map((m) => (
          <MessageScrollerItem key={m.id} messageId={String(m.id)}>
            {m.role === 'user' ? (
              <UserMessage text={m.text} images={m.images} />
            ) : (
              <AssistantMessage
                msg={m}
                onCite={(c) => void showCitation(m, c)}
                onFeedback={(v) => void giveFeedback(m, v)}
                onRetry={(m.error || m.stopped) && !busy && !m.web ? () => retry(m) : undefined}
                onEdit={m.stopped && !busy ? () => editQuestion(m) : undefined}
                onRegenerate={
                  !busy && m.done && !m.web && !m.error && m.id === lastAnswerId ? () => retry(m, true) : undefined
                }
                onDecide={!busy && m.approval?.status === 'pending' ? (a, q) => void decide(m, a, q) : undefined}
                pageUrl={page.kind === 'ready' ? page.url : tab?.url}
                onSettings={() => openSettings((m.errorProvider as ProviderId | undefined) ?? null)}
                onOpenSettings={openSettings}
                switchTo={switchFor(m)}
                tryAnother={
                  choices && !busy && m.done && !m.web && !m.error && m.id === lastAnswerId ? (
                    <TryAnotherModel
                      choices={choices}
                      current={convModel?.option?.value ?? null}
                      answeredWith={m.done.model}
                      onPick={(value) => retry(m, true, value)}
                      onSettings={openSettings}
                    />
                  ) : undefined
                }
                rerankTip={
                  rerankTipDue && m.id === lastAnswerId && !m.error && !m.web && searched(m.done?.context.strategy)
                    ? { onAdd: () => openSettings('jina'), onDismiss: dismissRerankTip }
                    : undefined
                }
              />
            )}
          </MessageScrollerItem>
        ))}
        {chatKey && heldMessages}
        <JumpToNewQuestion id={lastQuestionId} />
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton className={cn(glass, 'rounded-full hover:bg-muted')} />
        </MessageScroller>
      </MessageScrollerProvider>

      <Composer
        web={
          chatKey
            ? {
                mode: pageOnly[chatKey] ? 'page' : 'auto',
                available: webAvailable,
                ifAsked: page.kind === 'ready' && !!page.conversation,
                onToggle: () => setPageOnly((s) => ({ ...s, [chatKey]: !s[chatKey] })),
                onSetup: () => openSettings('tavily'),
              }
            : undefined
        }
        modelPicker={
          choices &&
          convModel && (
            <ModelPicker
              choices={choices}
              current={convModel}
              disabled={busy || !chatKey}
              side={centered ? 'bottom' : 'top'}
              onPick={(value) => chatKey && setPicks((s) => ({ ...s, [chatKey]: value }))}
              onSettings={openSettings}
            />
          )
        }
        value={input}
        onChange={setInput}
        onSubmit={send}
        images={{ items: images, note: imageNote, onAdd: addImages, onRemove: removeImage }}
        onStop={() => abortRef.current?.abort()}
        busy={busy}
        disabled={!canType}
        inputRef={inputRef}
        context={composerContext}
        lastQuestion={held.at(-1)?.text ?? [...messages].reverse().find((m) => m.role === 'user')?.text}
        hints={chatKey && messages.length === 0 ? suggestions : undefined}
        onPasteLong={(text) => {
          const n = tab ? normalizeSelection(text) : null;
          if (!tab || !n) return;
          void sendSelection({ tabId: tab.id, url: tab.url, title: 'Pasted text', text: n.text, truncated: n.truncated, at: Date.now(), pasted: true });
        }}
        placeholder={
          needsKeys
            ? providers.lock === 'locked'
              ? 'Unlock your keys to ask…'
              : 'Add an AI provider key to start…'
            : selection?.status === 'loading'
            ? 'Preparing the text…'
            : images.length && canType
              ? images.length > 1
                ? 'Ask about these images, or just send…'
                : 'Ask about this image, or just send…'
            : selectionId
              ? selection?.pasted
                ? 'Ask about the pasted text…'
                : 'Ask about the selected text…'
              : page.kind === 'ready'
                ? `Ask about “${page.title.length > 40 ? `${page.title.slice(0, 38)}…` : page.title || 'this page'}”…`
                : waitingPlaceholder(page)
        }
      />
      {/* the space under the input while there's no chat, none once it starts. Animated themes: the input lands near
          the middle of the panel (the space under it is larger than the empty area above, which starts below the
          header). Plain: an even split, so the welcome card above has room. */}
      <div
        aria-hidden
        className="basis-0 transition-[flex-grow] duration-500 ease-out motion-reduce:transition-none"
        style={{ flexGrow: centered ? (theme === 'plain' ? 1 : 1.6) : 0 }}
      />
      {settings && (
        <SettingsView
          state={providers}
          focus={settings.focus}
          installation={health?.installation_roles}
          cloud={mode === 'cloud'}
          onClose={() => setSettings(null)}
          onDisconnected={() => {
            setSettings(null);
            setHasToken(false);
          }}
          onSwitch={() => {
            setSettings(null);
            setSwitching(true);
          }}
        />
      )}
    </main>
  );
}

/** How the page stands, as the page button's dot: ready, working on it, waiting for you, or failed. */
function pageTone(page: PageState): PageTone {
  switch (page.kind) {
    case 'ready':
      return 'ready';
    case 'loading':
      return 'busy';
    case 'error':
      return 'error';
    case 'idle':
      return 'none';
    default:
      return 'attention'; // a choice or a permission is needed, or the page can't be read here
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The page's status in words (for screen readers; the button shows PageStatus). */
function pageStatusText(page: PageState): string {
  switch (page.kind) {
    case 'idle':
      return 'No page';
    case 'loading':
      return page.step;
    case 'restricted':
      return page.reason;
    case 'needs_permission':
      return 'Permission needed';
    case 'needs_file_access':
      return 'Local file: one setting needed';
    case 'needs_index':
      return 'Not sent yet: choose below';
    case 'chat':
      return 'A private conversation: not read yet';
    case 'error':
      return "Couldn't read this page";
    case 'ready':
      return page.repo
        ? `Code ready, ${page.repo.files.toLocaleString()} files`
        : page.conversation
          ? `Chat ready, ${page.conversation.messages.toLocaleString()} messages`
          : `Ready, ${page.nTokens.toLocaleString()} tokens`;
  }
}

function PageStatus({ page }: { page: PageState }) {
  switch (page.kind) {
    case 'idle':
      return <span>No page</span>;
    case 'loading':
      return <Elapsed label={page.step} startedAt={page.startedAt} estSeconds={page.estSeconds} />;
    case 'restricted':
      return <span>{page.reason}</span>;
    case 'needs_permission':
      return <span>Permission needed</span>;
    case 'needs_file_access':
      return <span>Local file: one setting needed</span>;
    case 'needs_index':
      return <span>Not sent yet: choose below</span>;
    case 'chat':
      return <span>{SITE_NAMES[page.hint.site]} · not read until you ask</span>;
    case 'error':
      return <span className="text-destructive">Couldn't read this page</span>;
    case 'ready': {
      if (page.conversation) {
        const c = page.conversation;
        return (
          <span>
            <span className="font-medium text-success">{SITE_NAMES[c.site]}</span> · {c.messages.toLocaleString()} messages ·{' '}
            {c.people} {c.people === 1 ? 'person' : 'people'}
            {c.oldestReached ? '' : ' · newest only'} · {page.keywordOnly ? 'keyword search' : page.strategy === 'stuff' ? 'whole chat' : 'semantic search'}
            {c.graph?.status === 'building' && ` · building the graph${c.graph.step ? ` (${c.graph.step} sessions)` : ''}…`}
            {c.graph?.status === 'ready' && ` · graph: ${plural(c.graph.topics ?? 0, 'topic')}, ${plural(c.graph.decisions ?? 0, 'decision')}`}
            {c.graph?.status === 'failed' && ' · graph unavailable'}
          </span>
        );
      }
      if (page.repo)
        return (
          <span>
            <span className="font-medium text-success">Code</span> · {page.repo.files.toLocaleString()} files · commit{' '}
            {page.repo.commit.slice(0, 7)} · {page.keywordOnly ? 'keyword + symbol search' : 'semantic + symbol search'}
          </span>
        );
      const v = page.video;
      const pdf = page.pdf
        ? `PDF · ${page.pdf.pages.toLocaleString()} page${page.pdf.pages === 1 ? '' : 's'} · `
        : v && !v.fallback
          ? `Video · ${fmtTime(v.durationS ?? 0)} · ${v.language} captions${v.generated ? ' (auto)' : ''} · `
          : v
            ? 'Video · no captions · '
            : '';
      const mode =
        page.strategy === 'stuff'
          ? 'whole page'
          : page.keywordOnly || !page.embedModel
            ? 'keyword search'
            : `semantic search · ${MODEL_NAMES[page.embedModel] ?? page.embedModel}`;
      return (
        <span>
          <span className="font-medium text-success">Ready</span> · {pdf}
          {page.nTokens.toLocaleString()} tokens · {mode}
        </span>
      );
    }
  }
}

type PdfInfo = { pages: number; pagesRead: number; pagesWithText: number; truncated: boolean };
/** fallback: no transcript was available, so the page's own text (title, description) is used. */
type VideoInfo = { durationS?: number; language?: string; generated?: boolean; fallback?: 'no_transcript' | 'blocked' };
type PageExtra = { pdf?: PdfInfo; video?: VideoInfo; headings?: string[]; chat?: ChatHint; little?: LittleText };
type PageRead = { body: PageBody; method: string; extra?: PageExtra };

/** Transcript via the backend; the title comes from YouTube (oEmbed), the tab title can lag behind. */
async function readYoutube(t: ActiveTab, step: (s: string) => void): Promise<PageRead> {
  step('Getting the video transcript…');
  const tr = await getYoutubeTranscript(t.url, [navigator.language]);
  const body: PageBody = {
    url: tr.canonical_url,
    title: tr.title || cleanVideoTitle(t.title) || 'YouTube video',
    markdown: tr.markdown,
    content_hash: await sha256(tr.markdown),
    source_type: 'youtube',
    metadata: {
      method: 'youtube-transcript',
      video_id: tr.video_id,
      channel: tr.channel,
      language: tr.language_code,
      is_generated: tr.is_generated,
      duration_s: tr.duration_s,
    },
  };
  return {
    body,
    method: 'youtube',
    extra: { video: { durationS: tr.duration_s, language: tr.language, generated: tr.is_generated } },
  };
}

/** Download the PDF in the panel and have the backend turn it into Markdown (nothing stored yet). */
async function readPdf(t: ActiveTab, step: (s: string) => void): Promise<PageRead> {
  step('Downloading the PDF…');
  const bytes = await fetchPdf(t.url);
  step('Reading the PDF…');
  let pdf;
  try {
    pdf = await extractPdf(bytes, pdfFilename(t.url));
  } catch (e) {
    if (e instanceof ApiError && e.code) throw new Error(e.message); // already a clear, user-facing message
    throw e;
  }
  const url = t.url.split('#')[0] ?? t.url;
  const body: PageBody = {
    url,
    title: pdf.title || t.title,
    markdown: pdf.markdown,
    content_hash: await sha256(pdf.markdown),
    source_type: 'pdf',
    metadata: {
      method: 'pypdf',
      n_pages: pdf.n_pages,
      pages_read: pdf.pages_read,
      pages_with_text: pdf.pages_with_text,
      truncated: pdf.truncated,
    },
  };
  const info = { pages: pdf.n_pages, pagesRead: pdf.pages_read, pagesWithText: pdf.pages_with_text, truncated: pdf.truncated };
  return { body, method: 'pdf', extra: { pdf: info } };
}
