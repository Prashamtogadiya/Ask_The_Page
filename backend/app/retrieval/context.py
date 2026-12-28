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
    if page.strategy == "stuff":
        chunks = await repo.all_chunks(page.id)
        return Context(chunks, "stuff", sum(c.token_count for c in chunks), len(chunks))

    if mode == "summary":
        chunks = await repo.all_chunks(page.id)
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
            qvec = await get_embedder(page.embed_model).embed_query(question)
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

    reranked = False
    if rerank_available() and len(candidates) > 1:
        ordered = await rerank(question, candidates)
        reranked = ordered is not candidates  # rerank() returns the input unchanged if the API failed
        candidates = ordered
    lead = all_chunks[0] if all_chunks else None
    chosen = budget_fill(candidates, s.context_budget_tokens, lead)
    return Context(
        chosen, strategy + ("+rerank" if reranked else ""), sum(c.token_count for c in chosen), len(candidates)
    )
