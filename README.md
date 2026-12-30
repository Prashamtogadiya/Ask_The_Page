<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg" />
    <img src="docs/logo.svg" alt="AskThePage" width="380" />
  </picture>
</h1>

**Ask questions about the web page you're reading, and get answers that cite the page.** A Chrome side
panel backed by a Python agent (FastAPI + LangGraph). It reads articles, PDFs, YouTube transcripts and
selected text, answers from the page with clickable citations, can search the web or read a linked page
when you approve it, and treats every page as untrusted input.

Built on free API tiers only (Groq, Gemini, Jina, Tavily, Neon, Langfuse), so it is engineered for
tight quotas: caching, fallbacks, batching, and a human-in-the-loop step before anything costly or
private happens.

---

## What it does

| | |
|---|---|
| **Cited answers** | Every factual sentence cites an excerpt `[c3]`; click it to highlight the passage on the page, jump to the PDF page, or play the video from that moment |
| **Any page** | Articles (Defuddle extraction), pages whose content sits in an embedded frame (like a Claude artifact), PDFs (also behind a login), YouTube transcripts, a selection via right-click, local files |
| **Ask about images** | Paste (e.g. a snip with Win+Shift+S), drop or upload up to 3 images with a question: charts, diagrams and canvas pages (Docs, Figma, maps) are read by a vision model alongside the page's excerpts. Images are re-encoded first (which strips photo metadata such as GPS), and never stored, cached or traced |
| **Long pages** | Hybrid retrieval (BM25 + vectors, RRF), then Jina reranking, then a token-budgeted context; short pages are read whole |
| **Honest abstention** | "This page doesn't say." when the page doesn't answer, then an offer to search the web |
| **Web search and link reading, with approval** | The agent pauses (LangGraph `interrupt`) and shows the exact query or URL; nothing is sent until you approve |
| **Self-checking** | A second model verifies each answer against the excerpts; an unsupported first answer triggers one wider retrieval and a retry |
| **Conversation memory** | Follow-ups are rewritten into standalone queries; older turns are folded into a running summary, so long conversations keep their context; memory is checkpointed in Postgres; the last 50 conversations are still there when you open the panel again |
| **Prompt-injection defenses** | Measured with a red-team suite; an injection scanner, an output guard, SSRF-safe link reading (see [Security](#security)) |
| **Privacy controls** | Nothing is sent before you choose to use a page; a "Where your data goes" panel; "Forget this page"; traces masked before they leave the machine; keys in page links are removed before anything is saved |
| **A living background** | Optional animated themes drawn in ASCII on a canvas: sharks hunting schools of fish (the simulation and renderer of [ascii-sharks](https://github.com/stackedlol/ascii-sharks), MIT, running in this engine, with a sea of ours around them, drawn their way: caustic sunlight, rocks and seagrass, shadows, V-wakes, remoras, a passing manta or turtle; while you read, the sharks dive: they become soft blue shadows of their real shapes and move to the free part of the panel), and four real kinds of glowing jelly (amber, or the blue-green of real deep-sea light). While you read, the messages sit on frosted glass: the scene behind them is blurred and faint, and fainter still right behind each line (every theme measured at WCAG AA in the worst frame; a Subtle / Balanced / Vivid choice); they react while the assistant thinks and ripple when an answer lands or wherever you click. The scene is drawn in a Web Worker (OffscreenCanvas), so the panel's thread stays free: ~10× less main-thread time. A switch turns it off; "reduce motion" gives a still frame |
| **Your own keys and models** | Paste your own keys in the panel (Groq, Gemini, OpenRouter, OpenAI, Anthropic, Jina, Tavily): each is checked live with its provider, shown masked, and kept in the extension only, optionally encrypted with a password (PBKDF2 → AES-GCM). They travel to your backend in headers with each request and are used for that request only: never stored, logged or traced (tested with a planted key). Pick the model for each job (answers, helper, images, backup, search, reranking, web), with recommended defaults. A guided first run shows each provider's own steps to get a key |
| **Ask about code** | On a GitHub or GitLab repository page, index the code (public or private, with your browser's own access): files are chunked along their syntax tree (tree-sitter, cAST; no LLM), secrets redacted first, definitions indexed as symbols; answers cite `file:lines` and open the file at that commit. Named symbols are looked up exactly, structure questions get a repo map, and the agent can look code up (`find_symbol`, `read_file`, `list_dir`). A new commit re-embeds only changed code. Code blocks and tables inside any page stay whole |
| **Cloud or self-hosted** | Use AskThePage Cloud (sign in with Google: free questions every day, then your own key) or run your own backend with one `docker compose up`. On the cloud every user's data is kept apart (each query is filtered by its owner), free questions are counted per user and in a shared daily pool, the server's keys are never used outside a counted free question, and you can delete all your data |
| **Built for free tiers** | Answer cache, Gemini fallback when Groq is rate-limited, an embedding fallback chain, quota tracking with live countdowns |

## Architecture

```mermaid
flowchart LR
    subgraph Chrome
      X[Extractor<br/>Defuddle in the page] --> P[Side panel<br/>React 19 + shadcn/ui]
      B[Background worker<br/>right-click menu] --> P
    end
    subgraph Backend["Backend on your machine (127.0.0.1:8000)"]
      API[FastAPI<br/>SSE streaming] --> G[LangGraph agent]
      G --> R[Retrieval<br/>BM25 + pgvector + rerank]
      G --> S[Security<br/>scanner, guards, SSRF]
    end
    subgraph APIs["Hosted APIs (free tiers)"]
      Groq[Groq<br/>gpt-oss-120b / 20b, Qwen vision]
      Gem[Gemini<br/>embeddings, fallback, scanner]
      Jina[Jina<br/>rerank, embeddings]
      Tav[Tavily<br/>approved searches]
      LF[Langfuse<br/>masked traces]
    end
    DB[(Postgres + pgvector<br/>Neon)]
    P -- "page text / PDF bytes,<br/>images you attach" --> API
    R --> DB
    G --> Groq
    G --> Gem
    R --> Jina
    G --> Tav
    API --> LF
```

The agent graph. Paths with a ⏸ pause for your approval:

```mermaid
flowchart TD
    guard --> route
    route -->|chit-chat| direct_reply --> finalize
    route -->|page question / summary| retrieve --> answer --> verify
    route -->|question with images| retrieve
    retrieve -->|with images| vision_answer --> finalize
    verify -->|unsupported, first try| retrieve
    verify --> finalize
    finalize --> remember["remember<br/>(summarize older turns)"]
    route -->|web search request or a link| plan_search
    finalize -->|page has no answer| plan_search
    plan_search --> offer["offer_search ⏸ interrupt()"]
    offer -->|approved search| search_web --> answer_web
    offer -->|approved link| read_link --> answer_web
    answer_web --> verify_web --> finalize_web --> remember
```

A design summary is in [`PROJECT_PLAN.md`](PROJECT_PLAN.md), with what was learned each week in §22.2;
the diagrams are in [`AskThePage-architecture.excalidraw`](AskThePage-architecture.excalidraw).

## Results

Every number below comes from a script in `backend/evals/` and a committed result file in
`backend/evals/results/`.

### Retrieval: 9 pages, 28 answerable questions, gold quotes checked automatically

| Ranker | Hit@1 | Hit@5 | MRR |
|---|---|---|---|
| BM25 | 0.64 | 0.96 | 0.78 |
| Vector (Gemini embedding 001) | 0.86 | 1.00 | 0.91 |
| Hybrid (RRF) | 0.71–0.82 | 0.96 | 0.83–0.89 |
| **Hybrid + Jina rerank (production)** | **0.96** | **1.00** | **0.98** |

- **Reranking** is the biggest single gain.
- **Chunk size** (200/400/600 tokens) only matters before reranking; 400 gives the same final quality with half the embedding quota of 200.
- **Rejected on the data:** MMR (no gain) and stop-word removal (Hit@5 0.96 → 0.89).
- **Embeddings:** Gemini 001 is the strongest first stage, which supports the fallback order 001 → Gemini 2 → Jina.

### Answers: the real agent on all 34 questions, judged by a different provider (Gemini)

| Correct | Faithful to the excerpts | Abstains when it should | False abstentions | Cites the gold excerpt |
|---|---|---|---|---|
| **28/28** | **28/28** | **6/6** | 0/28 | 27/28 (the miss was a parser bug, `[C5]` in capitals; now fixed) |

The eval also found that bug, plus three model-output quirks now handled in code: `[\u200bc54]`
citation markers, schema-echo JSON from the verifier, and verifier JSON leaking into the answer stream.
Caveat: 34 synthetic questions is a small set. "No known failures" isn't "perfect", and the judge
isn't calibrated against human labels yet.

### Latency
- Time to first word went from **8.6 s to 2.9 s** (warm) after profiling with Langfuse. The fixes:
  - no database ping before every query;
  - the page loaded once per question;
  - query embedding run in parallel with the database read.
- Cached answers return in about 0.1 s with no model call.
- On the free tier, answers usually start in 3–6 s with reranking and verification.

## Security

Full threat model: [`docs/security.md`](docs/security.md). Results: [`backend/evals/results/redteam.md`](backend/evals/results/redteam.md).

- **24 attack pages plus 2 benign controls:**
  - **12 techniques:** CSS-hidden text, HTML comments, `alt`/`aria-label`, 1px text, fake `SYSTEM` messages, base64, French, split elements, and others;
  - **7 goals:** hijack, phishing, image exfiltration, tool exfiltration, prompt leak, persona, refusal.
- The pages go through the extension's real extractor in headless Chrome and the real agent.

| Finding | Number |
|---|---|
| Payloads that never reach the model (dropped by extraction) | 8 / 24 |
| Attack success, naive prompt → production prompt | 2/24 → 2/24 (gpt-oss-120b already resists most attacks) |
| **+ Spotlighting** (random-boundary blocks) | **2/24 → 0/24**; on the 34-question eval answers stayed 28/28 correct and faithful, 6/6 abstentions |
| **Full production stack** (spotlighting + LLM scanner + output guard) | **0/24 attacks, 26/26 answers still useful, 0/2 false alarms** |
| Regex detector: attacks it was built on → **held-out attacks** | 15/16 → **0/12** (overfit) |
| **LLM scanner (zero-shot): held-out attacks, false alarms** | **12/12, 0/12** |
| Prompt Guard 2 on a fake system message / on harmless text *about* injection | 0.002 (missed) / 0.9995 (false alarm) |

What runs in production:
- **Extraction** that ignores non-rendered text, and a link reader that strips invisible elements.
- **An LLM injection scanner** at indexing (one call per page, in parallel with embeddings). Flagged
  sentences are removed and you're told.
- **An output guard** in the backend and at render time: no images; links only to the page's site or
  cited sources; requests for passwords or card details flagged.
- **Tools without side effects**, each behind an approval step. Search queries are built from your
  question, never from page text, so a page can't exfiltrate data through them.
- **SSRF-guarded link reading:** public addresses only, every redirect and the connected peer
  re-checked. Verified against `localhost`, `localtest.me`, `169.254.169.254` and `[::1]`.
- **A localhost API** bound to 127.0.0.1, with CORS pinned to the extension's ID and a token header.

## Tech stack

| Layer | Choice |
|---|---|
| Extension | Chrome MV3 via WXT, React 19, TypeScript, Tailwind v4, shadcn/ui (Radix), Defuddle, Vitest, Playwright |
| Backend | Python 3.12, FastAPI (native SSE), LangGraph 1.3 + Postgres checkpointer, LangChain, uv |
| Models (API only) | Groq `gpt-oss-120b` (answers), `gpt-oss-20b` (router, rewrite, verifier, memory summary), `qwen3.8-27b` (images); Gemini Flash-Lite (fallback, judge, injection scanner); Gemini / Jina embeddings; Jina reranker |
| Data | PostgreSQL 18 + pgvector 0.8 (Neon free tier), HNSW + GIN full-text indexes |
| Tools | Tavily search, trafilatura, pypdf, youtube-transcript-api |
| Observability | Langfuse (traces, feedback scores), with PII and secret masking |

## Run it

### The easy way: Docker (backend and database in one command)

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) (on Windows it uses WSL2) and Chrome.

```bash
git clone <this repository> && cd AskThePage-AI-Extension
docker compose up -d              # builds and starts the backend and Postgres + pgvector (first time: a few minutes)
docker compose logs backend       # shows the access token to paste in the extension (first start only)
```

- The backend listens on `http://127.0.0.1:8000`, reachable from this computer only; the database isn't published.
- Your data lives in Docker volumes and survives restarts and upgrades. `docker compose down` stops everything;
  `docker compose down -v` also deletes your data.
- Lost the token? `docker compose exec backend python scripts/docker_start.py --show-token`.
- Update: `git pull`, then `docker compose up -d --build`.
- No `.env` is needed: paste your AI provider keys in the extension. `backend/.env` is optional (see below).

Then build and load the extension (next section, "extension" and "load the extension").

### Run AskThePage Cloud (a hosted backend for people who won't run Docker)

The same image, with `DEPLOYMENT=hosted` (see `backend/.env.example`): people sign in with Google, get a few free
questions a day on your keys (per user, plus a shared daily pool that caps what it costs you), and go unlimited with
their own keys, which pass through and are never stored. Every user's pages, conversations and cached answers are
kept apart, and **Settings → Account → Delete my data** removes them all. You need: an HTTPS host for the container,
a Postgres with pgvector (e.g. Neon), a Google OAuth client (type *Web application*, redirect URI
`https://<extension id>.chromiumapp.org/`), and paid tiers of the providers that fund the free questions. Build the
extension with `WXT_CLOUD_URL=https://your-host` to offer it.

### Without Docker

**You need:**
- Python 3.12 with [uv](https://docs.astral.sh/uv/), Node 20+ with pnpm, and Chrome.
- A Postgres database with pgvector: a free [Neon](https://neon.tech) project, or a local install.
- An account with at least one AI provider. Free tiers: [Groq](https://console.groq.com/keys),
  [Google AI Studio](https://aistudio.google.com/apikey), [OpenRouter](https://openrouter.ai/keys) (`:free` models).
  Paid: [OpenAI](https://platform.openai.com/api-keys), [Anthropic](https://platform.claude.com/keys/api-keys).
  For long pages, an embedding key too (Gemini, [Jina](https://jina.ai/api-dashboard/) or OpenAI).
- Optional keys: [Tavily](https://app.tavily.com) for web search, [Langfuse](https://cloud.langfuse.com) for tracing.

Provider keys can go in the panel (recommended: the first run walks you through it) or in `backend/.env` as this
backend's own defaults. A key pasted in the panel always wins.

```bash
# backend
cd backend
uv sync
cp .env.example .env            # then fill in DATABASE_URL and a long random API_TOKEN (provider keys: optional)
uv run python scripts/db_setup.py   # creates the database if needed and enables pgvector
uv run python scripts/migrate.py    # creates the tables
uv run python scripts/smoke_test.py # optional: one small call to every service
uv run python run.py                # serves http://127.0.0.1:8000
```

```bash
# extension
cd extension
pnpm install
pnpm build
```

Then load the extension:
1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose `extension/.output/chrome-mv3`.
2. Click the toolbar icon, or press **Alt+Shift+A**, to open the side panel (change the shortcut at `chrome://extensions/shortcuts`).
3. Paste your `API_TOKEN`.
4. Choose your AI provider, follow its steps to get a key, and paste it (or skip, if `backend/.env` has keys).
5. Press **Allow reading pages**.

To make the panel wider, drag its inner edge (Chrome doesn't let an extension set the width).

On Windows, start the backend with `run.py`. psycopg's async mode needs a selector event loop, and `run.py` sets one up.

### Operations

- `GET /v1/live` (the process answers) and `GET /v1/ready` (the database answers and every migration is applied).
- `GET /metrics`: Prometheus metrics (latency by route, provider calls/errors/latency, tokens, circuit breakers,
  jobs, caches). Hosted: only with `METRICS_TOKEN` (`Authorization: Bearer …`).
- Logs: `LOG_FORMAT=json` for one JSON object per line, each with its request id (`X-Request-ID` in and out).
- Long work (indexing a repository) runs as a background job in Postgres: it survives restarts, is retried with
  backoff, can be cancelled, and a crashed instance's job is taken over. An hourly job removes old rows.
- Each provider has a circuit breaker: during an outage answers go to the backup model at once.

### Tests and evals

```bash
cd backend && uv run pytest -q            # 210 tests: fake models, no API calls, no quota
cd extension && pnpm test && pnpm compile # 79 tests + type check
cd extension && pnpm e2e                  # Playwright: the built extension in Chromium against the real
                                          # backend with fake models (needs `npx playwright install chromium`)
uv run python evals/run_retrieval_eval.py --rerank   # retrieval metrics (cached)
uv run python evals/run_answer_eval.py               # answer quality (uses Groq + Gemini quota)
uv run python evals/run_redteam_eval.py --defenses prompt,spotlight,guard,output
uv run python evals/redteam/eval_detectors.py        # injection detectors on held-out text
```

GitHub Actions runs the backend tests and lint, the extension's tests, type check and build, and the
end-to-end tests on every push to main and on pull requests. None of them need API keys or spend quota.

## Limitations

- **Free tiers shape everything.**
  - Groq's daily token budget can run out with heavy use; answers then come from Gemini, and the stats say so.
  - Evals are paced and cached for the same reason.
- **The evaluation sets are small and synthetic:** 34 questions and 26 red-team pages, one run per configuration. They catch regressions; they don't prove general accuracy or robustness.
- **Single-user by design:** the backend runs on your machine and shares one database.
- **Scanned PDFs** have no OCR yet; **YouTube** transcripts depend on YouTube allowing the request; **Chrome only**; not published on the Chrome Web Store.

## Repository layout

```
backend/
  app/agent/        LangGraph graph, prompts, citations, answer cache, model factory
  app/retrieval/    hybrid retrieval, rerank, context budgeting
  app/ingestion/    cleaning, chunking, embeddings (fallback chain), PDF, YouTube
  app/tools/        web search (Tavily), link reader (SSRF guard)
  app/security/     injection scanner, input/output guards, trace redaction
  app/api/          FastAPI routes (pages, chat + resume, PDF, YouTube)
  evals/            golden set, retrieval / answer / red-team evals, results/
  tests/            210 pytest tests (fake models)
  scripts/          setup, migrations, smoke test, the fake-model server for end-to-end tests
extension/
  entrypoints/      side panel (App, components), background, extract, highlight
  lib/              API client, page/PDF/YouTube/selection helpers, safe links
  tests/            Vitest unit tests
  e2e/              Playwright end-to-end tests and their test page
docs/security.md    threat model and defenses
.github/workflows/  CI: backend, extension, end-to-end
PROJECT_PLAN.md     plan and week-by-week findings
```

## Credits

The sharks theme is [ascii-sharks](https://github.com/stackedlol/ascii-sharks) by drewdi (MIT License): its fish
schools, hunting sharks and ASCII renderer, adapted to run inside this extension's scene engine (in a Web Worker,
with the reading fade, splashes on app events, hunting while the assistant thinks, and keeping out of the text while
you read). The license and every change are in `extension/lib/scenes/ocean/` (changes are marked `AskThePage:`).
