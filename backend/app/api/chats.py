"""Chat threads in (PROJECT_PLAN.md §24.7, Phase C): POST /v1/chats/ingest with a conversation the panel read.
It becomes a page (source_type "chat"): asked about, cited, kept per user and forgotten like any page."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app import free
from app.agent.providers import ProviderError
from app.api.deps import provider_http_error, verify_token
from app.api.pages import IngestResponse, _out
from app.chat.ingest import MAX_MESSAGES, IncomingMessage, ingest_chat
from app.graph import build  # noqa: F401  (registers the "chat.graph" jobs)
from app.graph.store import get_graph_store
from app.ingestion.embed import QuotaExhaustedError
from app.jobs import enqueue
from app.security.links import PageUrl

router = APIRouter(prefix="/v1", tags=["chats"], dependencies=[Depends(verify_token)])


class ReplyIn(BaseModel):
    sender: str | None = Field(default=None, max_length=200)
    text: str = Field(default="", max_length=2000)


class MessageIn(BaseModel):
    id: str = Field(min_length=1, max_length=300)
    sender: str = Field(min_length=1, max_length=200)
    text: str = Field(default="", max_length=20_000)
    time: str | None = Field(default=None, max_length=40)  # ISO 8601
    time_text: str = Field(default="", max_length=100)
    from_me: bool = False
    reply_to: ReplyIn | None = None
    mentions: list[str] = Field(default_factory=list, max_length=20)
    attachments: list[str] = Field(default_factory=list, max_length=10)


class ChatIn(BaseModel):
    url: PageUrl
    title: str = Field(default="", max_length=1000)
    site: Literal["whatsapp", "slack", "telegram", "gmail", "generic"]
    messages: list[MessageIn] = Field(min_length=1, max_length=MAX_MESSAGES)
    timezone: str | None = Field(default=None, max_length=64)  # the user's, e.g. "Asia/Kolkata": times as they saw them
    oldest_reached: bool = False
    truncated: bool = False
    embed: bool = True  # False: keyword search only (no embedding quota)


@router.post("/chats/ingest", response_model=IngestResponse)
async def ingest(req: ChatIn) -> IngestResponse:
    if free.uses_our_keys(("embed", "helper")):  # hosted, on this backend's keys: counts as a free page
        try:
            await free.take_free_page()
        except free.FreeLimitError as e:
            raise HTTPException(429, e.body()) from None
    try:
        res = await ingest_chat(
            url=req.url,
            title=req.title,
            site=req.site,
            messages=[
                IncomingMessage(
                    **m.model_dump(exclude={"reply_to"}), reply_to=m.reply_to.model_dump() if m.reply_to else None
                )
                for m in req.messages
            ],
            timezone=req.timezone,
            oldest_reached=req.oldest_reached,
            truncated=req.truncated,
            embed=req.embed,
        )
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    except QuotaExhaustedError as e:
        raise HTTPException(429, str(e)) from None
    except ProviderError as e:
        raise provider_http_error(e) from None
    out = _out(res.page, res.cached, res.embed_ms)
    if get_graph_store() is not None:  # the graph is built in the background; questions work meanwhile
        job = await enqueue(
            "chat.graph", {"page_id": res.page.id}, idempotency_key=f"graph:{res.page.id}", max_attempts=3
        )
        out.graph_job = job.id
    return out
