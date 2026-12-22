"""Chat endpoint: runs the LangGraph agent and streams its progress as Server-Sent Events.

SSE events (contract: PROJECT_PLAN.md §10):
  status · token · answer_reset · citations · warning · done · error
`done` carries thread_id (send it back for follow-ups: conversation memory) and trace_id (for feedback).
"""

import dataclasses
import logging
import time
import uuid
from collections.abc import AsyncIterable

from fastapi import APIRouter, Depends
from fastapi.sse import EventSourceResponse, ServerSentEvent
from pydantic import BaseModel, Field

from app import observability
from app.agent.graph import RateLimitedError, get_graph
from app.agent.llm import chunk_text
from app.agent.prompts import PROMPT_VERSION
from app.api.deps import verify_token
from app.config import get_settings
from app.ingestion.embed import QuotaExhaustedError
from app.repository import get_repository

log = logging.getLogger("askthepage.chat")
router = APIRouter(prefix="/v1", tags=["chat"], dependencies=[Depends(verify_token)])
STREAMED_NODES = {"answer", "direct_reply"}


class ChatRequest(BaseModel):
    page_id: str = Field(max_length=64)
    question: str = Field(min_length=1, max_length=2000)
    thread_id: str | None = Field(default=None, max_length=128)  # conversation memory; new one if omitted


def _error(code: str, message: str, **extra) -> ServerSentEvent:
    return ServerSentEvent(event="error", data={"code": code, "message": message, **extra})


@router.post("/chat", response_class=EventSourceResponse)
async def chat(req: ChatRequest) -> AsyncIterable[ServerSentEvent]:
    s = get_settings()
    t0 = time.perf_counter()
    page = await get_repository().get_page(req.page_id)
    if page is None:
        yield _error("page_not_found", "Page is not indexed on the server. Re-sending it.")
        return

    thread_id = req.thread_id or str(uuid.uuid4())
    handler, trace_id = observability.new_trace_handler()
    config = {
        "configurable": {"thread_id": thread_id},
        "recursion_limit": 25,
        "callbacks": [handler] if handler else [],
        "metadata": {
            "langfuse_session_id": thread_id,
            "langfuse_trace_name": "chat",
            "langfuse_tags": ["askthepage", PROMPT_VERSION],
            "page_id": req.page_id,
        },
    }
    ttft: float | None = None
    final: dict = {}
    try:
        async for part in get_graph().astream(
            {"page_id": req.page_id, "page": dataclasses.asdict(page), "question": req.question},
            config,
            stream_mode=["messages", "updates", "custom"],
            version="v2",
        ):
            kind, data = part["type"], part["data"]
            if kind == "messages":
                msg, meta = data
                text = chunk_text(msg.content)  # Groq: str; Gemini fallback: list of content blocks
                if text and meta.get("langgraph_node") in STREAMED_NODES:
                    if ttft is None:
                        ttft = time.perf_counter() - t0
                    yield ServerSentEvent(event="token", data={"text": text})
            elif kind == "custom":
                if data.get("type") == "status":
                    yield ServerSentEvent(
                        event="status",
                        data={"node": data["node"], "message": data["message"], "wait_s": data.get("wait_s")},
                    )
                elif data.get("type") == "answer_reset":
                    yield ServerSentEvent(event="answer_reset", data={"reason": "unsupported_first_answer"})
            elif kind == "updates":
                for update in data.values():
                    if isinstance(update, dict):
                        final.update({k: v for k, v in update.items() if k != "messages"})
    except RateLimitedError as e:
        yield _error("rate_limited", "Groq's free usage limit is reached.", retry_after_s=e.retry_after)
        return
    except QuotaExhaustedError as e:
        yield _error("embedding_quota", str(e))
        return
    except Exception as e:  # never leak a stack trace to the client
        log.exception("chat graph failed")
        yield _error("llm_error", f"Answering failed ({type(e).__name__}).")
        return

    yield ServerSentEvent(event="citations", data=final.get("citations", []))
    for w in final.get("warnings", []):
        yield ServerSentEvent(event="warning", data=w)
    usage = final.get("usage") or {}
    yield ServerSentEvent(
        event="done",
        data={
            "thread_id": thread_id,
            "trace_id": trace_id,
            "route": final.get("route"),
            "verdict": final.get("verdict"),
            "attempts": final.get("attempts", 0),
            "latency_ms": round((time.perf_counter() - t0) * 1000),
            "ttft_ms": round(ttft * 1000) if ttft is not None else None,
            "tokens": {"in": usage.get("input_tokens"), "out": usage.get("output_tokens")},
            "context": {
                "strategy": final.get("strategy", "none"),
                "chunks": [c["chunk_no"] for c in final.get("chunks", [])],
                "tokens": final.get("ctx_tokens", 0),
                "search_query": final.get("search_query"),
            },
            "model": final.get("model") or s.answer_model,
            "prompt_version": PROMPT_VERSION,
        },
    )


class FeedbackIn(BaseModel):
    trace_id: str = Field(min_length=8, max_length=64)
    value: int = Field(ge=0, le=1)  # 1 = 👍, 0 = 👎
    comment: str | None = Field(default=None, max_length=1000)


@router.post("/feedback")
async def feedback(req: FeedbackIn) -> dict:
    return {"recorded": observability.score_feedback(req.trace_id, req.value, req.comment)}
