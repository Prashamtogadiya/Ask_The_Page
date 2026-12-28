"""Ingest a page: hash → cache check → chunk → (embed if needed) → store.

- Concurrent requests for the same content share ONE ingestion job.
- Embedding model: the first model in the chain with enough daily quota left; if an API says its
  daily quota is used up mid-page, the page is re-embedded with the next model (one model per page).
- At most `max_embed_chunks` chunks are embedded per page; the rest are stored without vectors and
  remain keyword-searchable.
"""

import asyncio
import dataclasses
import hashlib
import logging
import time
from dataclasses import dataclass

from app.agent.providers import ProviderError
from app.config import get_settings
from app.ingestion.chunk import CHUNKER_VERSION, Chunk, chunk_markdown, clean_markdown, embedding_text
from app.ingestion.embed import QuotaExhaustedError, chain, get_embedder
from app.ingestion.quota import estimate_seconds, plan_models, today_pt, usage_key
from app.repository import PageRecord, get_repository
from app.tokens import count_tokens

log = logging.getLogger("askthepage.ingest")


@dataclass
class IngestResult:
    page: PageRecord
    cached: bool
    embed_ms: int | None = None


@dataclass
class Estimate:
    n_tokens: int
    n_chunks: int
    strategy: str  # stuff | rag
    chunks_to_embed: int
    planned_model: str | None
    est_seconds: int
    partial: bool  # page bigger than the per-page embedding cap
    no_embed_key: bool = False  # no embedding provider has a key: keyword search only, until the user adds one


def content_hash_of(markdown: str) -> str:
    return hashlib.sha256(markdown.encode("utf-8")).hexdigest()


def _prepare(markdown: str) -> tuple[int, list[Chunk], str, int]:
    s = get_settings()
    n_tokens = count_tokens(clean_markdown(markdown))  # what the model would actually read
    chunks = chunk_markdown(markdown)
    strategy = "stuff" if n_tokens <= s.stuff_limit_tokens else "rag"
    n_embed = min(len(chunks), s.max_embed_chunks) if strategy == "rag" else 0
    return n_tokens, chunks, strategy, n_embed


async def estimate(markdown: str, title: str) -> Estimate:
    """What indexing this page would cost — shown to the user before they decide (human-in-the-loop)."""
    n_tokens, chunks, strategy, n_embed = _prepare(markdown)
    models = await plan_models(n_embed) if n_embed else []
    model = models[0] if models else None
    no_key = bool(n_embed) and not chain()
    tokens = sum(count_tokens(embedding_text(c, title)) for c in chunks[:n_embed])
    return Estimate(
        n_tokens,
        len(chunks),
        strategy,
        n_embed,
        model,
        estimate_seconds(model, tokens),
        n_embed < len(chunks) and strategy == "rag",
        no_key,
    )


_inflight: dict[str, asyncio.Task[IngestResult]] = {}


async def ingest_page(
    *,
    url: str,
    title: str,
    markdown: str,
    source_type: str,
    metadata: dict,
    embed: bool = True,
    replace: bool = False,
) -> IngestResult:
    """replace=True: re-index an already indexed page (upgrade keyword-only → embeddings, or apply a
    newer chunker). The old version is deleted only now, after the user chose how to re-index."""
    # Identity = hash of the content we actually store (never trust a client-supplied hash).
    content_hash = content_hash_of(markdown)
    if existing := await get_repository().get_page_by_hash(content_hash):
        if not replace:
            return IngestResult(existing, cached=True)
        await get_repository().delete_page(existing.id)
        log.info("re-indexing %s (embed=%s)", url, embed)

    task = _inflight.get(content_hash)
    joined = task is not None
    if task is None:
        task = asyncio.create_task(_ingest(content_hash, url, title, markdown, source_type, metadata, embed))
        _inflight[content_hash] = task
        task.add_done_callback(lambda _t: _inflight.pop(content_hash, None))
    else:
        log.info("joining in-flight ingestion of %s", url)
    # shield: if this HTTP request is cancelled (client gave up), the shared job keeps running
    result = await asyncio.shield(task)
    return dataclasses.replace(result, cached=True) if joined else result


async def _embed_with_fallback(texts: list[str], url: str) -> tuple[list[list[float]], str]:
    repo = get_repository()
    tokens = sum(count_tokens(t) for t in texts)
    candidates = await plan_models(len(texts))
    if not candidates and not chain():
        raise ProviderError("gemini", "missing_key", role="embed")
    if not candidates:
        raise QuotaExhaustedError("All embedding models' free quotas are used up for today. Try again tomorrow.")
    for model in candidates:
        t0 = time.perf_counter()

        def progress(done: int, total: int, model: str = model, t0: float = t0) -> None:
            log.info("embedding %s with %s: %d/%d chunks (%.0fs)", url, model, done, total, time.perf_counter() - t0)

        try:
            vectors = await get_embedder(model).embed_documents(texts, progress)
        except QuotaExhaustedError as e:
            log.warning("%s; trying the next model", e)
            await repo.mark_exhausted(today_pt(), usage_key(model))
            continue
        await repo.add_usage(today_pt(), usage_key(model), len(texts), tokens)
        return vectors, model
    raise QuotaExhaustedError("All embedding models' free quotas are used up for today. Try again tomorrow.")


async def _scan_chunks(chunks) -> dict:
    """Injection scan of every chunk (week 6). Stored as {"flagged": {chunk_no: [sentences]}} in page metadata;
    {"error": True} when the scanner was unavailable (questions then fall back to the regex heuristics)."""
    from app.security.scanner import scan_texts

    found = await scan_texts([c.content for c in chunks])
    if found is None:
        return {"error": True}
    return {"flagged": {str(chunks[i].chunk_no): q for i, q in found.items()}}


async def _ingest(
    content_hash: str, url: str, title: str, markdown: str, source_type: str, metadata: dict, embed_on: bool = True
) -> IngestResult:
    n_tokens, chunks, strategy, n_embed = _prepare(markdown)
    metadata = {**metadata, "chunker": CHUNKER_VERSION}
    if strategy == "rag" and not embed_on:  # user chose free keyword-only indexing
        n_embed, metadata = 0, {**metadata, "keyword_only": True}
    if not chunks:
        raise ValueError("No readable text found on the page")

    vectors, embed_ms, embed = None, None, None
    scan_task = asyncio.create_task(_scan_chunks(chunks)) if get_settings().defense_guard else None
    if strategy == "rag" and n_embed:
        t0 = time.perf_counter()
        try:
            part, model = await _embed_with_fallback([embedding_text(c, title) for c in chunks[:n_embed]], url)
        except BaseException:
            if scan_task:
                scan_task.cancel()
            raise
        vectors = part + [None] * (len(chunks) - n_embed)
        embed_ms = round((time.perf_counter() - t0) * 1000)
        embed = (model, get_embedder(model).dim)
        if n_embed < len(chunks):
            metadata = {**metadata, "embedded_chunks": n_embed}

    if scan_task:
        metadata = {**metadata, "injection_scan": await scan_task}
    page = PageRecord(
        id="",
        url=url,
        title=title,
        content_hash=content_hash,
        source_type=source_type,
        markdown=markdown,
        n_tokens=n_tokens,
        n_chunks=len(chunks),
        strategy=strategy,
        metadata=metadata,
    )
    stored = await get_repository().insert_page(page, chunks, vectors, embed)
    log.info(
        "ingested %s: %d tokens, %d chunks, %s, model %s, embed %s ms",
        url,
        n_tokens,
        len(chunks),
        strategy,
        embed and embed[0],
        embed_ms,
    )
    return IngestResult(stored, cached=False, embed_ms=embed_ms)
