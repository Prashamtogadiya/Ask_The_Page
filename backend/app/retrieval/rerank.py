"""Cross-encoder reranking via the Jina Reranker API (API only — no local models).

A reranker reads the question and each candidate chunk TOGETHER, so it judges relevance better than
comparing two separately computed vectors — at the cost of one API call per question.
Verified in week 0: POST https://api.jina.ai/v1/rerank → results[{index, relevance_score}].
"""

import logging

import httpx

from app.credentials import current
from app.repository import ChunkRecord
from app.resilience import guarded
from app.telemetry import ProviderTimer

log = logging.getLogger("askthepage.rerank")
URL = "https://api.jina.ai/v1/rerank"


class RerankError(RuntimeError):
    def __init__(self, status: int, retry_after: float | None) -> None:
        super().__init__(f"Jina rerank HTTP {status}")
        self.status, self.retry_after = status, retry_after
        self.status_code = status  # read by providers.classify


def rerank_available() -> bool:
    """A reranker is chosen (by the user, or this installation's default when enabled) and has a key."""
    return current().usable("rerank") is not None


async def rerank(
    question: str, chunks: list[ChunkRecord], top_n: int | None = None, *, raise_errors: bool = False
) -> list[ChunkRecord]:
    """Return chunks ordered by the reranker (scores replaced). On an API problem, keep the input order —
    unless raise_errors=True (evals must never silently count a fallback as a rerank result)."""
    if len(chunks) < 2:
        return chunks
    creds = current()
    choice = creds.usable("rerank")
    key = creds.key("jina")
    if choice is None or not key:
        return chunks
    docs = [f"{c.heading_path}\n{c.content}" if c.heading_path else c.content for c in chunks]
    try:
        async with guarded("jina"), httpx.AsyncClient(timeout=20) as client:
            with ProviderTimer("jina", "rerank"):
                r = await client.post(
                    URL,
                    headers={"Authorization": f"Bearer {key}"},
                    json={"model": choice.model, "query": question, "documents": docs, "top_n": top_n or len(docs)},
                )
                if r.status_code != 200:  # inside the guard: a 5xx counts toward Jina's circuit breaker
                    ra = r.headers.get("retry-after")
                    raise RerankError(r.status_code, float(ra) if ra else None)
        results = r.json()["results"]
    except Exception as e:  # reranking is an optimisation: never fail the question because of it
        if raise_errors:
            raise
        log.warning("rerank failed (%s); keeping retrieval order", e)
        return chunks
    return [
        ChunkRecord(
            chunks[x["index"]].chunk_no,
            chunks[x["index"]].heading_path,
            chunks[x["index"]].content,
            chunks[x["index"]].token_count,
            float(x["relevance_score"]),
        )
        for x in results
    ]
