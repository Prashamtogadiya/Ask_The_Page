"""Choose which chunks go into the prompt (PROJECT_PLAN.md §12.5).

- stuff: small page → every chunk.
- rag: embed the question with the SAME model that embedded the page → pgvector top-20 → budget fill.
- keyword: if the question can't be embedded (that model's daily quota is used up), fall back to BM25
  over the page's chunks, so answering still works. (Week 4 combines both: hybrid search + RRF.)
"""

import logging
import re
from dataclasses import dataclass

from rank_bm25 import BM25Okapi

from app.config import get_settings
from app.ingestion.embed import QuotaExhaustedError, get_embedder
from app.ingestion.quota import today_pt
from app.repository import ChunkRecord, PageRecord, get_repository
from app.tokens import count_tokens

log = logging.getLogger("askthepage.retrieval")
TOP_K = 20
_TOKEN = re.compile(r"[a-z0-9]+")


@dataclass
class Context:
    chunks: list[ChunkRecord]  # in page order
    strategy: str  # stuff | rag | keyword
    tokens: int
    candidates: int  # how many chunks retrieval looked at


def budget_fill(ranked: list[ChunkRecord], budget: int) -> list[ChunkRecord]:
    """Take chunks best-first until the token budget is used; skip ones that don't fit."""
    picked, used = [], 0
    for c in ranked:
        if used + c.token_count > budget:
            continue
        picked.append(c)
        used += c.token_count
    return sorted(picked, key=lambda c: c.chunk_no)  # page order reads better for the model


def bm25_rank(chunks: list[ChunkRecord], question: str, k: int = TOP_K) -> list[ChunkRecord]:
    def tok(t: str) -> list[str]:
        return _TOKEN.findall(t.lower())

    if not chunks:
        return []
    bm25 = BM25Okapi([tok(f"{c.heading_path} {c.content}") for c in chunks])
    scores = bm25.get_scores(tok(question))
    order = sorted(range(len(chunks)), key=lambda i: scores[i], reverse=True)[:k]
    return [
        ChunkRecord(
            chunks[i].chunk_no, chunks[i].heading_path, chunks[i].content, chunks[i].token_count, float(scores[i])
        )
        for i in order
    ]


async def build_context(page: PageRecord, question: str) -> Context:
    s = get_settings()
    repo = get_repository()
    if page.strategy == "stuff":
        chunks = await repo.all_chunks(page.id)
        return Context(chunks, "stuff", sum(c.token_count for c in chunks), len(chunks))

    if page.embed_model is None:  # keyword-only page (user chose free indexing)
        ranked = bm25_rank(await repo.all_chunks(page.id), question)
        chosen = budget_fill(ranked, s.context_budget_tokens)
        return Context(chosen, "keyword", sum(c.token_count for c in chosen), len(ranked))

    try:
        qvec = await get_embedder(page.embed_model).embed_query(question)
        try:
            await repo.add_usage(today_pt(), page.embed_model or "", 1, count_tokens(question))
        except Exception:  # bookkeeping must never break answering
            log.exception("could not record query embedding usage")
        ranked = await repo.vector_search(page.id, qvec, TOP_K)
        strategy = "rag"
    except QuotaExhaustedError as e:
        log.warning("%s → keyword (BM25) retrieval for this question", e)
        await repo.mark_exhausted(today_pt(), page.embed_model or "")
        ranked = bm25_rank(await repo.all_chunks(page.id), question)
        strategy = "keyword"
    chosen = budget_fill(ranked, s.context_budget_tokens)
    return Context(chosen, strategy, sum(c.token_count for c in chosen), len(ranked))
