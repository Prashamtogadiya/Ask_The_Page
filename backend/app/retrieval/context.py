"""Choose which chunks go into the prompt (PROJECT_PLAN.md §12.5).

- stuff: small page → every chunk.
- rag: embed the question with the SAME model that embedded the page → pgvector top-20 → budget fill.
- keyword: if the question can't be embedded (that model's daily quota is used up), fall back to BM25
  over the page's chunks, so answering still works. (Week 4 combines both: hybrid search + RRF.)
"""

import asyncio
import dataclasses
import logging
import re
from dataclasses import dataclass

from rank_bm25 import BM25Okapi

from app.agent.providers import ProviderError
from app.config import get_settings
from app.ingestion.embed import QuotaExhaustedError, get_embedder
from app.ingestion.quota import today_pt, usage_key
from app.repository import ChunkRecord, PageRecord, get_repository
from app.retrieval.rerank import rerank, rerank_available
from app.tokens import count_tokens

log = logging.getLogger("askthepage.retrieval")
_pending: set[asyncio.Task] = set()


def _background(coro) -> None:
    """Run bookkeeping off the critical path; errors are logged, never raised to the user."""

    async def run() -> None:
        try:
            await coro
        except Exception:
            log.exception("background task failed")

    task = asyncio.create_task(run())
    _pending.add(task)
    task.add_done_callback(_pending.discard)


TOP_K = 20
_TOKEN = re.compile(r"[A-Za-z0-9]+")
_CAMEL = re.compile(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+")


def search_tokens(text: str) -> list[str]:
    """Words for keyword search, code-aware: `getUserById` also gives get, user, by, id (and `get_user_by_id`
    splits at the underscores), so "get user by id" finds it. Prose is unchanged: a plain word is one token."""
    out: list[str] = []
    for w in _TOKEN.findall(text):
        parts = _CAMEL.findall(w)
        out.extend(p.lower() for p in parts)
        if len(parts) > 1:
            out.append(w.lower())  # the whole identifier too: an exact name scores highest
    return out


@dataclass
class Context:
    chunks: list[ChunkRecord]  # in page order
    strategy: str  # stuff | rag | keyword
    tokens: int
    candidates: int  # how many chunks retrieval looked at


def budget_fill(ranked: list[ChunkRecord], budget: int, lead: ChunkRecord | None = None) -> list[ChunkRecord]:
    """Take chunks best-first until the token budget is used; skip ones that don't fit.
    `lead`: the page's opening chunk, always included (articles and docs usually define/summarize
    the topic there — keyword search misses it for "what is X?" questions, verified week 3)."""
    picked, used = [], 0
    if lead is not None and lead.token_count <= budget // 3:
        picked, used = [lead], lead.token_count
        ranked = [c for c in ranked if c.chunk_no != lead.chunk_no]
    for c in ranked:
        if used + c.token_count > budget:
            continue
        picked.append(c)
        used += c.token_count
    return sorted(picked, key=lambda c: c.chunk_no)  # page order reads better for the model


def bm25_rank(chunks: list[ChunkRecord], question: str, k: int = TOP_K) -> list[ChunkRecord]:
    def tok(t: str) -> list[str]:
        # No stop-word removal: tried in week 3 and it LOWERED Hit@5 0.96 → 0.89 on the eval set
        # (it dropped words like "can"/"be" that matter in questions such as "Can it be replicated?").
        return search_tokens(t)

    if not chunks:
        return []
    bm25 = BM25Okapi([tok(f"{c.heading_path} {c.content}") for c in chunks])
    scores = bm25.get_scores(tok(question))
    order = sorted(range(len(chunks)), key=lambda i: scores[i], reverse=True)[:k]
    return [dataclasses.replace(chunks[i], score=float(scores[i])) for i in order]


_IDENT = re.compile(
    r"`([^`\s]{2,80})`"  # `anything in backticks`
    r"|\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+"  # dotted: PageStore.get_page
    r"|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+"  # snake_case
    r"|[a-z]+[A-Z][A-Za-z0-9]*"  # camelCase
    r"|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)\b"  # PascalCase with two humps
)
_OVERVIEW = re.compile(
    r"\b(structure|structured|architecture|organi[sz]ed|overview|layout|folders?|directories|modules|"
    r"entry ?points?|where (do|should) i start|what does (this|the) (repo|repository|project|code(base)?) do)\b",
    re.I,
)


def identifiers(question: str, limit: int = 6) -> list[str]:
    seen: list[str] = []
    for m in _IDENT.finditer(question):
        name = (m.group(1) or m.group(2) or "").strip("().:")
        if name and name not in seen:
            seen.append(name)
    return seen[:limit]


_STOP = set(
    "a an the of to in on for and or is are was be it this that these those what which who how why when where does do "
    "did can could would should function method class file code repo repository with from by about me my please "
    "explain show tell work works working".split()
)


def name_keys(question: str) -> list[str]:
    """Plain words that may name a symbol: "upload documents function" → "uploaddocuments" (matches
    uploadDocuments and upload_documents). Runs of 2–3 consecutive non-common words, joined."""
    words = [w.lower() for w in re.findall(r"[A-Za-z][A-Za-z0-9]*", question)]
    keys: list[str] = []
    for n in (3, 2):
        for i in range(len(words) - n + 1):
            run = words[i : i + n]
            if not any(w in _STOP for w in run):
                key = "".join(run)
                if key not in keys:
                    keys.append(key)
    return keys[:12]


async def symbol_ranking(page: PageRecord, question: str, chunks: list[ChunkRecord]) -> list[ChunkRecord]:
    """Chunks holding the definitions of the identifiers the question names (exactly, or in plain words: "upload
    documents" → uploadDocuments), best (shortest name) first."""
    repo_id = page.metadata.get("repo_id")
    names = identifiers(question)
    keys = name_keys(question)
    if not repo_id or not (names or keys):
        return []
    repo = get_repository()
    found: list[dict] = []
    for name in names:
        hits = await repo.find_symbols(repo_id, name, limit=3)
        if not hits and "." in name:  # obj.method: try the last part
            hits = await repo.find_symbols(repo_id, name.rsplit(".", 1)[1], limit=3)
        found.extend(hits)
    if keys:
        found.extend(await repo.find_symbols_by_key(repo_id, keys, limit=5))
    out: list[ChunkRecord] = []
    for h in found:
        for c in chunks:
            m = c.meta or {}
            if (
                m.get("path") == h["path"]
                and m.get("start_line", 0) <= h["end_line"]
                and m.get("end_line", 0) >= h["start_line"]
                and c not in out
            ):
                out.append(c)
    return out[:8]


async def _repo_map_chunk(page: PageRecord, max_tokens: int = 1500) -> ChunkRecord:
    """The repository's outline as one excerpt (numbered after the real chunks, so it can be cited)."""
    text = await get_repository().page_text(page.id)
    while text and count_tokens(text) > max_tokens:
        text = text[: int(len(text) * 0.8)].rsplit("\n", 1)[0] + "\n- …"
    return ChunkRecord(page.n_chunks, "Repository map (files and their main symbols)", text, count_tokens(text))


def rrf_merge(*rankings: list[ChunkRecord], k: int = 60) -> list[ChunkRecord]:
    """Reciprocal Rank Fusion: score = Σ 1/(k + rank). Merges rankings without tuning weights."""
    score: dict[int, float] = {}
    by_no: dict[int, ChunkRecord] = {}
    for ranking in rankings:
        for rank, c in enumerate(ranking):
            score[c.chunk_no] = score.get(c.chunk_no, 0.0) + 1 / (k + rank + 1)
            by_no.setdefault(c.chunk_no, c)
    return [by_no[n] for n in sorted(score, key=lambda n: score[n], reverse=True)]


def spread_for_summary(chunks: list[ChunkRecord], budget: int) -> list[ChunkRecord]:
    """For "summarize": cover the whole page instead of one topic — the first chunk of every section,
    then evenly spaced chunks, until the budget is used."""
    firsts, seen = [], set()
    for c in chunks:
        if c.heading_path not in seen:
            seen.add(c.heading_path)
            firsts.append(c)
    picked = budget_fill(firsts, budget)
    used = sum(c.token_count for c in picked)
    if used < budget * 0.8:
        step = max(1, len(chunks) // 12)
        rest = [c for c in chunks[::step] if c not in picked]
        picked = budget_fill(picked + rest, budget)
    return sorted(picked, key=lambda c: c.chunk_no)


async def build_context(
    page: PageRecord, question: str, *, mode: str = "qa", top_k: int = TOP_K, hybrid: bool = True
) -> Context:
    """mode "qa": candidates (hybrid BM25 + vector via RRF, or BM25 on keyword-only pages) → Jina rerank →
    budget fill with the page's opening chunk pinned. mode "summary": chunks spread over the page.
    Configuration chosen from the week-4 retrieval eval (see evals/results)."""
    s = get_settings()
    repo = get_repository()
    is_code = page.source_type == "repo"  # a repository snapshot (§25.2)
    if page.strategy == "stuff":
        chunks = await repo.all_chunks(page.id)
        return Context(chunks, "stuff", sum(c.token_count for c in chunks), len(chunks))

    if mode == "summary":
        chunks = await repo.all_chunks(page.id)
        if is_code:  # an overview of a repository: its map, then its README
            readme = [c for c in chunks if (c.meta or {}).get("path", "").lower().endswith("readme.md")]
            chosen = budget_fill([await _repo_map_chunk(page), *readme], s.context_budget_tokens)
            return Context(chosen, "summary", sum(c.token_count for c in chosen), len(chunks))
        chosen = spread_for_summary(chunks, s.context_budget_tokens)
        return Context(chosen, "summary", sum(c.token_count for c in chosen), len(chunks))

    if page.embed_model is None:  # keyword-only page (user chose free indexing)
        all_chunks = await repo.all_chunks(page.id)
        candidates = bm25_rank(all_chunks, question, k=top_k)
        strategy = "keyword"
    else:
        # Embedding the question (API) and loading chunks for BM25 (Postgres) run in parallel.
        chunks_task = asyncio.create_task(repo.all_chunks(page.id))
        try:
            embedder = get_embedder(page.embed_model)
            # code=True only for repositories: other embedders (and plain pages) keep the one-argument call
            qvec = await (embedder.embed_query(question, code=True) if is_code else embedder.embed_query(question))
            _background(repo.add_usage(today_pt(), usage_key(page.embed_model), 1, count_tokens(question)))
            vector = await repo.vector_search(page.id, qvec, top_k)
            all_chunks = await chunks_task
            if hybrid:
                candidates = rrf_merge(vector, bm25_rank(all_chunks, question, k=top_k))[:top_k]
                strategy = "hybrid"
            else:
                candidates, strategy = vector, "rag"
        except QuotaExhaustedError as e:
            log.warning("%s → keyword (BM25) retrieval for this question", e)
            await repo.mark_exhausted(today_pt(), usage_key(page.embed_model))
            all_chunks = await chunks_task
            candidates, strategy = bm25_rank(all_chunks, question, k=top_k), "keyword"
        except ProviderError as e:
            # The page was embedded with a model this request has no (working) key for, e.g. indexed with Gemini
            # and the user now only has a Jina key: keyword search still answers; the panel offers a re-index.
            log.warning("question embedding unavailable (%s) → keyword (BM25) retrieval", e)
            all_chunks = await chunks_task
            candidates, strategy = bm25_rank(all_chunks, question, k=top_k), "keyword"

    if is_code:
        # the identifiers the question names (`get_page`, PageStore.get_page, getUserById): their definitions
        # first, from the symbol index (exact names: neither BM25 nor vectors guarantee them)
        symbols = await symbol_ranking(page, question, all_chunks)
        if symbols:
            candidates = rrf_merge(symbols, candidates)[:top_k]
            strategy += "+symbols"

    reranked = False
    if rerank_available() and len(candidates) > 1:
        ordered = await rerank(question, candidates)
        reranked = ordered is not candidates  # rerank() returns the input unchanged if the API failed
        candidates = ordered
    # a page's opening chunk often defines its topic; a repository's first file (a CI config) doesn't
    lead = all_chunks[0] if all_chunks and not is_code else None
    if is_code and _OVERVIEW.search(question):  # "how is this structured?": the repo map helps
        lead = await _repo_map_chunk(page, max_tokens=s.context_budget_tokens // 3)
    chosen = budget_fill(candidates, s.context_budget_tokens, lead)
    return Context(
        chosen, strategy + ("+rerank" if reranked else ""), sum(c.token_count for c in chosen), len(candidates)
    )
