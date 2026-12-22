"""Page endpoints.

Human-in-the-loop indexing: the extension first calls /check (free: no embeddings) to learn whether
the page is already indexed and what indexing would cost; it only calls /ingest when the page is
free to index (small) or the user clicks "Index this page".
"""

import asyncio
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from app.api.deps import verify_token
from app.config import get_settings
from app.ingestion.chunk import CHUNKER_VERSION
from app.ingestion.embed import QuotaExhaustedError
from app.ingestion.pdf import MAX_PDF_BYTES, PdfError, pdf_to_markdown
from app.ingestion.quota import today_pt, usage_snapshot
from app.ingestion.service import content_hash_of, estimate, ingest_page
from app.repository import PageRecord, get_repository

router = APIRouter(prefix="/v1", tags=["pages"], dependencies=[Depends(verify_token)])


class PageIn(BaseModel):
    url: str = Field(max_length=4096)
    title: str = Field(default="", max_length=1000)
    markdown: str = Field(min_length=1)
    content_hash: str | None = Field(default=None, max_length=128)  # informational; the server recomputes it
    source_type: Literal["html", "pdf", "youtube", "selection"] = "html"
    metadata: dict = Field(default_factory=dict)
    embed: bool = True  # False = keyword-only indexing (free, no embedding quota)
    reindex: bool = False  # /check: estimate re-indexing even if indexed; /ingest: replace the old version


class IngestResponse(BaseModel):
    page_id: str
    cached: bool
    n_tokens: int
    n_chunks: int
    strategy: Literal["stuff", "rag"]
    embed_model: str | None = None
    embedded_chunks: int | None = None
    keyword_only: bool = False
    stale: bool = False  # indexed with an older cleaning/chunking version → offer re-index
    embed_ms: int | None = None


class EstimateOut(BaseModel):
    n_tokens: int
    n_chunks: int
    strategy: Literal["stuff", "rag"]
    chunks_to_embed: int
    planned_model: str | None  # None + chunks_to_embed > 0 → all quotas used up today
    est_seconds: int
    partial: bool


class CheckResponse(BaseModel):
    indexed: IngestResponse | None  # already indexed → ready immediately
    estimate: EstimateOut | None  # not indexed yet → what indexing would cost
    auto_index: bool  # free to index (no embeddings) and allowed by settings


def _validate(req: PageIn) -> None:
    s = get_settings()
    if len(req.markdown) > s.max_page_chars:
        raise HTTPException(413, f"Page too large ({len(req.markdown):,} chars > {s.max_page_chars:,})")
    if not req.markdown.strip():
        raise HTTPException(422, "Page has no readable text")


def _out(p: PageRecord, cached: bool, embed_ms: int | None = None) -> IngestResponse:
    return IngestResponse(
        page_id=p.id,
        cached=cached,
        n_tokens=p.n_tokens,
        n_chunks=p.n_chunks,
        strategy=p.strategy,  # type: ignore[arg-type]
        embed_model=p.embed_model,
        embedded_chunks=p.metadata.get("embedded_chunks"),
        keyword_only=bool(p.metadata.get("keyword_only")),
        stale=p.metadata.get("chunker", 1) < CHUNKER_VERSION,
        embed_ms=embed_ms,
    )


@router.post("/pages/check", response_model=CheckResponse)
async def check(req: PageIn) -> CheckResponse:
    _validate(req)
    existing = await get_repository().get_page_by_hash(content_hash_of(req.markdown))
    if existing and not req.reindex:
        return CheckResponse(indexed=_out(existing, True), estimate=None, auto_index=False)
    est = await estimate(req.markdown, req.title)
    return CheckResponse(
        indexed=None,
        estimate=EstimateOut(**est.__dict__),
        auto_index=est.chunks_to_embed == 0 and get_settings().auto_index_small_pages,
    )


@router.post("/pages/ingest", response_model=IngestResponse)
async def ingest(req: PageIn) -> IngestResponse:
    _validate(req)
    try:
        res = await ingest_page(
            url=req.url,
            title=req.title,
            markdown=req.markdown,
            source_type=req.source_type,
            metadata=req.metadata,
            embed=req.embed,
            replace=req.reindex,
        )
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    except QuotaExhaustedError as e:
        raise HTTPException(429, str(e)) from None
    return _out(res.page, res.cached, res.embed_ms)


PDF_EXTRACT_TIMEOUT_S = 90


class PdfOut(BaseModel):
    title: str
    markdown: str
    n_pages: int
    pages_read: int
    pages_with_text: int
    truncated: bool  # more than MAX_PDF_PAGES pages: only the first ones were read


def _pdf_error(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, detail={"code": code, "message": message})


@router.post("/pdf/extract", response_model=PdfOut)
async def extract_pdf(request: Request, filename: str = Query(default="", max_length=500)) -> PdfOut:
    """Raw PDF bytes in (Content-Type: application/pdf) → Markdown with "## Page N" sections out.
    Nothing is stored: the panel then runs the usual check → (ask the user) → ingest flow."""
    too_large = _pdf_error(413, "pdf_too_large", f"This PDF is larger than {MAX_PDF_BYTES // (1024 * 1024)} MB.")
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_PDF_BYTES:
        raise too_large
    body = bytearray()
    async for part in request.stream():  # enforce the cap while reading, whatever Content-Length said
        body += part
        if len(body) > MAX_PDF_BYTES:
            raise too_large
    if not body:
        raise _pdf_error(422, "not_pdf", "The PDF download was empty.")
    try:
        result = await asyncio.wait_for(
            run_in_threadpool(pdf_to_markdown, bytes(body), filename), PDF_EXTRACT_TIMEOUT_S
        )
    except PdfError as e:
        raise _pdf_error(413 if e.code == "pdf_too_large" else 422, e.code, e.message) from e
    except TimeoutError as e:
        raise _pdf_error(422, "pdf_timeout", "Reading this PDF took too long.") from e
    return PdfOut(**result.__dict__)


@router.delete("/pages/{page_id}")
async def delete_page(page_id: str) -> dict:
    """Forget a page (and its chunks). Conversation memory is kept by thread id."""
    return {"deleted": await get_repository().delete_page(page_id)}


@router.get("/usage")
async def usage() -> dict:
    return {"day_pacific": today_pt().isoformat(), "embedding": await usage_snapshot()}
