"""Page ingestion. Week 1: store the extracted Markdown in memory and count its tokens."""

import hashlib
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.api.deps import verify_token
from app.config import get_settings
from app.store import Page, store
from app.tokens import count_tokens

router = APIRouter(prefix="/v1/pages", tags=["pages"], dependencies=[Depends(verify_token)])


class IngestRequest(BaseModel):
    url: str = Field(max_length=4096)
    title: str = Field(default="", max_length=1000)
    markdown: str = Field(min_length=1)
    content_hash: str | None = Field(default=None, max_length=128)
    source_type: Literal["html", "pdf", "youtube", "selection"] = "html"
    metadata: dict = Field(default_factory=dict)


class IngestResponse(BaseModel):
    page_id: str
    cached: bool
    n_tokens: int
    strategy: Literal["stuff", "truncate"]  # week 2 adds "rag"


@router.post("/ingest", response_model=IngestResponse)
async def ingest(req: IngestRequest) -> IngestResponse:
    s = get_settings()
    if len(req.markdown) > s.max_page_chars:
        raise HTTPException(413, f"Page too large ({len(req.markdown)} chars > {s.max_page_chars})")
    if not req.markdown.strip():
        raise HTTPException(422, "Page has no readable text")

    # Never trust the client's hash for identity: recompute it from the content.
    content_hash = hashlib.sha256(req.markdown.encode("utf-8")).hexdigest()
    page_id = "pg_" + content_hash[:24]
    if existing := store.get(page_id):
        return IngestResponse(page_id=page_id, cached=True, n_tokens=existing.n_tokens, strategy=_strategy(existing))

    page = Page(
        page_id=page_id,
        url=req.url,
        title=req.title,
        markdown=req.markdown,
        content_hash=content_hash,
        source_type=req.source_type,
        n_tokens=count_tokens(req.markdown),
        metadata=req.metadata,
    )
    store.put(page)
    return IngestResponse(page_id=page_id, cached=False, n_tokens=page.n_tokens, strategy=_strategy(page))


def _strategy(page: Page) -> Literal["stuff", "truncate"]:
    return "stuff" if page.n_tokens <= get_settings().context_budget_tokens else "truncate"
