"""Chat endpoint: streams the answer as Server-Sent Events.

Week 1 = "stuff" strategy: the page (cut to the token budget) goes straight into the prompt.
Week 2 replaces this with retrieval + citations; week 3 moves it into a LangGraph graph.

SSE events: status · token · done · error   (contract: PROJECT_PLAN.md §10)
"""

import logging
import time
from collections.abc import AsyncIterable

import groq
from fastapi import APIRouter, Depends
from fastapi.sse import EventSourceResponse, ServerSentEvent
from pydantic import BaseModel, Field

from app.agent.llm import get_chat_model
from app.agent.prompts import PROMPT_VERSION, build_messages
from app.api.deps import verify_token
from app.config import get_settings
from app.store import store
from app.tokens import truncate_to_tokens

log = logging.getLogger("askthepage.chat")
router = APIRouter(prefix="/v1", tags=["chat"], dependencies=[Depends(verify_token)])


class ChatRequest(BaseModel):
    page_id: str = Field(max_length=64)
    question: str = Field(min_length=1, max_length=2000)
    thread_id: str | None = Field(default=None, max_length=128)  # used from week 3 (memory)


def _error(code: str, message: str, **extra) -> ServerSentEvent:
    return ServerSentEvent(event="error", data={"code": code, "message": message, **extra})


@router.post("/chat", response_class=EventSourceResponse)
async def chat(req: ChatRequest) -> AsyncIterable[ServerSentEvent]:
    s = get_settings()
    page = store.get(req.page_id)
    if page is None:
        # e.g. the backend restarted (week-1 store is in memory) → the extension re-ingests and retries
        yield _error("page_not_found", "Page is not indexed on the server. Re-sending it.")
        return

    page_text, truncated = truncate_to_tokens(page.markdown, s.context_budget_tokens)
    messages = build_messages(
        url=page.url, title=page.title, page_text=page_text, truncated=truncated, question=req.question
    )
    yield ServerSentEvent(
        event="status",
        data={"node": "answer", "message": "Reading the page…" + (" (truncated to fit)" if truncated else "")},
    )

    t0 = time.perf_counter()
    ttft: float | None = None
    usage: dict = {}
    try:
        async for chunk in get_chat_model(s.answer_model).astream(messages):
            text = chunk.content if isinstance(chunk.content, str) else ""
            if text:
                if ttft is None:
                    ttft = time.perf_counter() - t0
                yield ServerSentEvent(event="token", data={"text": text})
            if getattr(chunk, "usage_metadata", None):
                usage = dict(chunk.usage_metadata)
    except groq.RateLimitError as e:
        retry_after = e.response.headers.get("retry-after") if e.response is not None else None
        yield _error(
            "rate_limited",
            "Groq free-tier limit reached. Try again shortly.",
            retry_after_s=float(retry_after) if retry_after else None,
        )
        return
    except Exception as e:  # never leak a stack trace to the client
        log.exception("chat failed")
        yield _error("llm_error", f"The model call failed ({type(e).__name__}).")
        return

    yield ServerSentEvent(
        event="done",
        data={
            "latency_ms": round((time.perf_counter() - t0) * 1000),
            "ttft_ms": round(ttft * 1000) if ttft is not None else None,
            "tokens": {"in": usage.get("input_tokens"), "out": usage.get("output_tokens")},
            "model": s.answer_model,
            "prompt_version": PROMPT_VERSION,
            "truncated": truncated,
        },
    )
