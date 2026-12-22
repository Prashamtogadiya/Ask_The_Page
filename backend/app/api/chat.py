"""Chat endpoint: retrieve → answer with [c#] citations → stream as Server-Sent Events.

Week 2: stuff (small pages) or vector retrieval + budget fill, then citations.
Week 3 moves this flow into a LangGraph graph (route → retrieve → answer → verify → finalize).

SSE events: status · token · citations · warning · done · error   (contract: PROJECT_PLAN.md §10)
"""

import asyncio
import logging
import time
from collections.abc import AsyncIterable

import groq
from fastapi import APIRouter, Depends
from fastapi.sse import EventSourceResponse, ServerSentEvent
from pydantic import BaseModel, Field

from app.agent.citations import as_dicts, extract_citations
from app.agent.llm import get_chat_model
from app.agent.prompts import PROMPT_VERSION, build_messages
from app.api.deps import verify_token
from app.config import get_settings
from app.ingestion.embed import QuotaExhaustedError
from app.repository import get_repository
from app.retrieval.context import build_context

log = logging.getLogger("askthepage.chat")
router = APIRouter(prefix="/v1", tags=["chat"], dependencies=[Depends(verify_token)])
MAX_RATE_LIMIT_WAITS = 2
MAX_WAIT_S = 65.0


class ChatRequest(BaseModel):
    page_id: str = Field(max_length=64)
    question: str = Field(min_length=1, max_length=2000)
    thread_id: str | None = Field(default=None, max_length=128)  # used from week 3 (memory)


def _error(code: str, message: str, **extra) -> ServerSentEvent:
    return ServerSentEvent(event="error", data={"code": code, "message": message, **extra})


def _status(message: str, node: str) -> ServerSentEvent:
    return ServerSentEvent(event="status", data={"node": node, "message": message})


@router.post("/chat", response_class=EventSourceResponse)
async def chat(req: ChatRequest) -> AsyncIterable[ServerSentEvent]:
    s = get_settings()
    t0 = time.perf_counter()
    page = await get_repository().get_page(req.page_id)
    if page is None:
        yield _error("page_not_found", "Page is not indexed on the server. Re-sending it.")
        return

    yield _status(
        "Finding the relevant parts of the page…" if page.strategy == "rag" else "Reading the page…", "retrieve"
    )
    try:
        ctx = await build_context(page, req.question)
    except QuotaExhaustedError as e:
        yield _error("embedding_quota", str(e))
        return
    except Exception as e:
        log.exception("retrieval failed")
        yield _error("retrieval_error", f"Couldn't search the page ({type(e).__name__}).")
        return
    retrieve_ms = round((time.perf_counter() - t0) * 1000)

    messages = build_messages(
        url=page.url, title=page.title, chunks=ctx.chunks, strategy=ctx.strategy, question=req.question
    )
    yield _status(f"Answering from {len(ctx.chunks)} excerpt(s)…", "answer")

    t1 = time.perf_counter()
    ttft: float | None = None
    usage: dict = {}
    answer = ""
    for attempt in range(MAX_RATE_LIMIT_WAITS + 1):
        try:
            async for chunk in get_chat_model(s.answer_model).astream(messages):
                text = chunk.content if isinstance(chunk.content, str) else ""
                if text:
                    if ttft is None:
                        ttft = time.perf_counter() - t0
                    answer += text
                    yield ServerSentEvent(event="token", data={"text": text})
                if getattr(chunk, "usage_metadata", None):
                    usage = dict(chunk.usage_metadata)
            break
        except groq.RateLimitError as e:
            header = e.response.headers.get("retry-after") if e.response is not None else None
            wait = float(header) if header else 10.0
            # Groq's free tier allows 8K tokens/minute; one question uses ~3.5K, so bursts hit it.
            if answer or attempt == MAX_RATE_LIMIT_WAITS or wait > MAX_WAIT_S:
                yield _error("rate_limited", "Groq free-tier limit reached. Try again shortly.", retry_after_s=wait)
                return
            yield _status(f"Free-tier rate limit reached — waiting {wait:.0f}s…", "answer")
            await asyncio.sleep(wait + 0.5)
        except Exception as e:  # never leak a stack trace to the client
            log.exception("chat failed")
            yield _error("llm_error", f"The model call failed ({type(e).__name__}).")
            return

    cites, invalid = extract_citations(answer, ctx.chunks)
    yield ServerSentEvent(event="citations", data=as_dicts(cites))
    if invalid:
        log.warning("model cited ids not in context: %s", invalid)
        yield ServerSentEvent(
            event="warning", data={"type": "invalid_citations", "message": f"Ignored unknown citations: {invalid}"}
        )

    yield ServerSentEvent(
        event="done",
        data={
            "latency_ms": round((time.perf_counter() - t0) * 1000),
            "retrieve_ms": retrieve_ms,
            "llm_ms": round((time.perf_counter() - t1) * 1000),
            "ttft_ms": round(ttft * 1000) if ttft is not None else None,
            "tokens": {"in": usage.get("input_tokens"), "out": usage.get("output_tokens")},
            "context": {"strategy": ctx.strategy, "chunks": [c.chunk_no for c in ctx.chunks], "tokens": ctx.tokens},
            "model": s.answer_model,
            "prompt_version": PROMPT_VERSION,
        },
    )
