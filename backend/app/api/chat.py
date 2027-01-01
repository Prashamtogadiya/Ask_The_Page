"""Chat endpoints: run the LangGraph agent and stream its progress as Server-Sent Events.

SSE events:
  status · token · answer_reset · approval_required · citations · warning · done · error
`done` carries thread_id (send it back for follow-ups: conversation memory), trace_id (for feedback)
and awaiting_approval (true when the agent paused for a web-search approval → POST /v1/chat/resume).
"""

import asyncio
import base64
import binascii
import dataclasses
import logging
import time
import uuid
from collections.abc import AsyncGenerator, AsyncIterable
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Request
from fastapi.sse import EventSourceResponse, ServerSentEvent
from langchain_core.messages import AIMessage, HumanMessage
from langgraph.types import Command
from pydantic import BaseModel, Field, field_validator

from app import free, observability
from app.agent import answer_cache
from app.agent.citations import strip_all_citations
from app.agent.graph import (
    STREAM_TAG,
    RateLimitedError,
    RequestTooLargeError,
    attach_images,
    detach_images,
    get_graph,
)
from app.agent.llm import chunk_text
from app.agent.prompts import PROMPT_VERSION
from app.agent.providers import ProviderError
from app.api.deps import provider_error_body, verify_token
from app.config import get_settings
from app.ingestion.embed import QuotaExhaustedError
from app.principal import scoped_thread
from app.repository import get_repository
from app.tools.web_search import MAX_QUERY_CHARS

log = logging.getLogger("askthepage.chat")
router = APIRouter(prefix="/v1", tags=["chat"], dependencies=[Depends(verify_token)])


# the image types the panel sends (it re-encodes every image as JPEG; PNG and WebP are accepted too), and how
# each file starts
_IMAGE_MAGIC = {"jpeg": (b"\xff\xd8\xff",), "png": (b"\x89PNG\r\n\x1a\n",), "webp": (b"RIFF",)}
_DATA_URL_PREFIX = "data:image/"


def check_image(value: str) -> str:
    """An image must be a base64 data URL of a JPEG, PNG or WebP image under the size limit, whose bytes really
    are that kind of image. Returns it unchanged; raises ValueError (→ 422) otherwise. A URL is refused: the
    backend never fetches an image on a client's behalf."""
    head, sep, data = value.partition(";base64,")
    kind = head.removeprefix(_DATA_URL_PREFIX)
    if not sep or not head.startswith(_DATA_URL_PREFIX) or kind not in _IMAGE_MAGIC:
        raise ValueError("an image must be a base64 data URL of a JPEG, PNG or WebP image")
    if len(data) > get_settings().max_image_bytes * 4 // 3 + 4:  # cheap check before decoding
        raise ValueError("an image is too large")
    try:
        raw = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("an image is not valid base64") from None
    if not raw or len(raw) > get_settings().max_image_bytes:
        raise ValueError("an image is empty or too large")
    if not raw.startswith(_IMAGE_MAGIC[kind]) or (kind == "webp" and raw[8:12] != b"WEBP"):
        raise ValueError(f"an image is not a {kind.upper()} image")
    return value


class ChatRequest(BaseModel):
    page_id: str = Field(max_length=64)
    question: str = Field(min_length=1, max_length=2000)
    thread_id: str | None = Field(default=None, max_length=128)  # conversation memory; new one if omitted
    fresh: bool = False  # skip the answer cache (the user asked for a fresh answer)
    regenerate: bool = False  # replace the conversation's last turn (branch from the checkpoint before it)
    ask_before_web: bool = False  # the user's setting: approve each web search / link read before it runs
    page_only: bool = False  # this conversation is set to "Page only" in the composer: never search the web
    # the panel could hardly read the page: almost no text on it, or it's drawn as a picture (a canvas)
    little_text: Literal["empty", "drawn"] | None = None
    # images the user attached (pasted, dropped or uploaded), as data URLs; at most `max_images`
    images: list[Annotated[str, Field(max_length=5_000_000)]] | None = Field(default=None, max_length=5)

    @field_validator("images")
    @classmethod
    def _valid_images(cls, v: list[str] | None) -> list[str] | None:
        if not v:
            return None
        if len(v) > get_settings().max_images:
            raise ValueError(f"at most {get_settings().max_images} images per question")
        return [check_image(i) for i in v]


class ResumeRequest(BaseModel):
    page_id: str = Field(max_length=64)
    thread_id: str = Field(min_length=1, max_length=128)
    action: Literal["approve", "reject"]
    query: str | None = Field(default=None, max_length=MAX_QUERY_CHARS)  # the user may edit the query


def _error(code: str, message: str, **extra) -> ServerSentEvent:
    return ServerSentEvent(event="error", data={"code": code, "message": message, **extra})


def _config(thread_id: str, page_id: str, trace_name: str, traced: bool = True) -> tuple[dict, str | None]:
    """traced=False: no Langfuse trace for this run (questions with images: the Langfuse SDK uploads images it
    finds in prompts as media, before any masking, and the user's images must not be stored anywhere)."""
    handler, trace_id = observability.new_trace_handler() if traced else (None, None)
    thread_id = scoped_thread(thread_id)  # the checkpointer's key: namespaced by owner on a hosted backend
    return {
        "configurable": {"thread_id": thread_id},
        "recursion_limit": 25,
        "callbacks": [handler] if handler else [],
        "metadata": {
            "langfuse_session_id": thread_id,
            "langfuse_trace_name": trace_name,
            "langfuse_tags": ["askthepage", PROMPT_VERSION],
            "page_id": page_id,
        },
    }, trace_id


async def _run(
    graph_input: Any,
    config: dict,
    thread_id: str,
    trace_id: str | None,
    cache: tuple[str, str] | None = None,
    run_config: dict | None = None,  # e.g. a checkpoint to branch from (regenerate); state is read from `config`
    images: list[str] | None = None,
) -> AsyncIterable[ServerSentEvent]:
    """Stream one graph run (a new question, or a resume after an approval) as SSE events. Attached images are
    held for this run only (it runs inside the conversation's lock) and dropped when it ends, however it ends."""
    if images:
        attach_images(scoped_thread(thread_id), images)
    try:
        async for ev in _run_graph(graph_input, config, thread_id, trace_id, cache, run_config):
            yield ev
    finally:
        detach_images(scoped_thread(thread_id))


async def _run_graph(
    graph_input: Any,
    config: dict,
    thread_id: str,
    trace_id: str | None,
    cache: tuple[str, str] | None,
    run_config: dict | None,
) -> AsyncIterable[ServerSentEvent]:
    s = get_settings()
    t0 = time.perf_counter()
    graph = get_graph()
    ttft: float | None = None
    wrote: str | None = None  # the node whose words were sent last: another one starts a new paragraph
    this_run: dict = {}  # updates from THIS run only (citations/warnings of earlier runs aren't repeated)
    try:
        async for part in graph.astream(
            graph_input, run_config or config, stream_mode=["messages", "updates", "custom"], version="v2"
        ):
            kind, data = part["type"], part["data"]
            if kind == "messages":
                msg, meta = data
                text = chunk_text(msg.content)  # Groq: str; Gemini fallback: list of content blocks
                if text and STREAM_TAG in (meta.get("tags") or []):  # answers only, never helper models
                    if ttft is None:
                        ttft = time.perf_counter() - t0
                    node = meta.get("langgraph_node")
                    if wrote and node != wrote:  # "This page doesn't say." and then the answer from the web
                        yield ServerSentEvent(event="token", data={"text": "\n\n"})
                    wrote = node
                    yield ServerSentEvent(event="token", data={"text": text})
            elif kind == "custom":
                if data.get("type") == "status":
                    yield ServerSentEvent(
                        event="status",
                        data={
                            "node": data["node"],
                            "message": data["message"],
                            "wait_s": data.get("wait_s"),
                            **({"waiting_for": data["waiting_for"]} if data.get("waiting_for") else {}),
                        },
                    )
                elif data.get("type") == "text":
                    if wrote and wrote != "text":
                        yield ServerSentEvent(event="token", data={"text": "\n\n"})
                    wrote = "text"
                    yield ServerSentEvent(event="token", data={"text": data["text"]})
                elif data.get("type") == "answer_reset":
                    wrote = None
                    yield ServerSentEvent(event="answer_reset", data={"reason": "unsupported_first_answer"})
            elif kind == "updates":
                for node, update in data.items():
                    if node == "__interrupt__":
                        for it in update:
                            yield ServerSentEvent(event="approval_required", data={**it.value, "thread_id": thread_id})
                    elif isinstance(update, dict):
                        this_run.update({k: v for k, v in update.items() if k != "messages"})
    except RateLimitedError as e:
        err = ProviderError(e.provider, "rate_limit", 429, e.retry_after, "answer")
        yield _error("rate_limited", err.message(), retry_after_s=e.retry_after, provider=e.provider)
        return
    except RequestTooLargeError as e:
        yield _error("too_large", ProviderError(e.provider, "too_large").message(), provider=e.provider)
        return
    except ProviderError as e:  # a missing or rejected key, no credit, an unknown model…: say which and how to fix
        body = provider_error_body(e)
        yield _error(body.pop("code"), body.pop("message"), **body)
        return
    except QuotaExhaustedError as e:
        yield _error("embedding_quota", str(e))
        return
    except Exception as e:  # never leak a stack trace to the client
        log.exception("chat graph failed")
        yield _error("llm_error", f"Answering failed ({type(e).__name__}).")
        return

    snap = await graph.aget_state(config)
    state = {**snap.values, **this_run}
    if cache and not snap.interrupts and answer_cache.cacheable(state):
        key, page_id = cache
        try:
            await get_repository().put_cached_answer(key, page_id, answer_cache.entry(state))
        except Exception as e:  # caching is an optimisation: never fail the answer for it
            log.warning("answer cache write failed (%s)", type(e).__name__)
    if "citations" in this_run:
        yield ServerSentEvent(event="citations", data=this_run["citations"])
    for w in this_run.get("warnings", []):
        yield ServerSentEvent(event="warning", data=w)
    usage = this_run.get("usage") or {}
    yield ServerSentEvent(
        event="done",
        data={
            "thread_id": thread_id,
            "trace_id": trace_id,
            "route": state.get("route"),
            "verdict": this_run.get("verdict"),
            "links": this_run.get("links", []),
            "attempts": this_run.get("attempts", 0),
            "latency_ms": round((time.perf_counter() - t0) * 1000),
            "ttft_ms": round(ttft * 1000) if ttft is not None else None,
            "tokens": {"in": usage.get("input_tokens"), "out": usage.get("output_tokens")},
            "context": {
                "strategy": this_run.get("strategy", "none"),
                "chunks": [c["chunk_no"] for c in this_run.get("chunks", [])],
                "tokens": this_run.get("ctx_tokens", 0),
                "search_query": state.get("web_query") if this_run.get("web_results") else state.get("search_query"),
            },
            "model": this_run.get("model") or s.answer_model,
            **({"auto": this_run["auto"]} if this_run.get("auto") else {}),  # Auto's pick, and why
            # the backup model wrote it (the answer model hit a limit or was down); images have their own model
            "backup": bool(
                this_run.get("model")
                and state.get("route") != "visual"
                and this_run["model"] not in answer_cache.intended_model_ids({**state, **this_run})
            ),
            "prompt_version": PROMPT_VERSION,
            "awaiting_approval": bool(snap.interrupts),
            "cached": False,
            "web_decision": this_run.get("web_decision"),
        },
    )


LEASE_TTL_S = 60.0  # renewed every LEASE_TTL_S / 3 while the answer streams; a crashed instance's lease expires


async def _disconnected(request: Request) -> None:
    """Returns when the client goes away. The body was read already, so the next message is the disconnect."""
    while (await request.receive())["type"] != "http.disconnect":
        pass


_END = object()


async def _locked(
    thread_id: str, events: AsyncGenerator[ServerSentEvent], request: Request | None = None
) -> AsyncIterable[ServerSentEvent]:
    """One answer per conversation at a time, across every backend instance: a lease in Postgres (a double-clicked
    "Search" must not search twice, even if the two clicks reach two instances).

    The run streams from its own task, and the client's connection is watched: when the panel stops (Stop, or
    "Answer with … instead of waiting"), the run is cancelled at once and the conversation freed. Otherwise the
    server would notice only at its next write, up to 15 s later in a quiet step (a rate-limit wait), and the
    panel's next question would be refused as "still answering"."""
    thread_id = scoped_thread(thread_id)
    name, holder = f"thread:{thread_id}", uuid.uuid4().hex
    repo = get_repository()
    if not await repo.acquire_lease(name, holder, LEASE_TTL_S):
        await events.aclose()  # never started: nothing to clean up, but don't leave it pending
        yield _error("busy", "This conversation is still answering; wait for it to finish.")
        return

    async def renew() -> None:
        while True:
            await asyncio.sleep(LEASE_TTL_S / 3)
            if not await repo.renew_lease(name, holder, LEASE_TTL_S):
                log.warning("lost the lease on a conversation while answering")
                return

    renewer = asyncio.create_task(renew())
    # unbounded, so the end marker never waits for room (a cancelled run must finish its cleanup, not block)
    queue: asyncio.Queue = asyncio.Queue()

    async def pump() -> None:  # the run, in its own task: cancelling it is clean (its finally blocks run there)
        try:
            async for ev in events:
                queue.put_nowait(ev)
        finally:
            queue.put_nowait(_END)

    runner = asyncio.create_task(pump())
    gone = asyncio.create_task(_disconnected(request)) if request is not None else None
    try:
        while True:
            nxt = asyncio.create_task(queue.get())
            done, _ = await asyncio.wait({nxt, *([gone] if gone else [])}, return_when=asyncio.FIRST_COMPLETED)
            if nxt not in done:  # the client went away
                nxt.cancel()
                log.info("client disconnected mid-answer: stopping the run")
                break
            ev = nxt.result()
            if ev is _END:
                break
            yield ev
    finally:
        if gone is not None:
            gone.cancel()
        runner.cancel()
        try:
            await runner
        except asyncio.CancelledError:
            if not runner.cancelled():
                raise
        except Exception as e:  # the run's own errors were sent as events already
            log.warning("answer run ended with %s", type(e).__name__)
        renewer.cancel()
        # the client went away mid-answer: close the run now (its cleanup, e.g. dropping the images, runs here,
        # still holding the lease, not whenever the garbage collector gets to it)
        await events.aclose()
        try:
            await repo.release_lease(name, holder)
        except Exception as e:  # the lease expires on its own; never fail the answer for it
            log.warning("couldn't release a conversation lease (%s)", type(e).__name__)


@router.post("/chat", response_class=EventSourceResponse)
async def chat(req: ChatRequest, request: Request) -> AsyncIterable[ServerSentEvent]:
    page = await get_repository().get_page(req.page_id)
    if page is None:
        yield _error("page_not_found", "Page is not indexed on the server. Re-sending it.")
        return
    thread_id = req.thread_id or str(uuid.uuid4())
    traced = not req.images
    config, trace_id = _config(thread_id, req.page_id, "chat", traced)
    s = get_settings()
    run_config = None
    if req.regenerate and req.thread_id:
        fork = await _checkpoint_before_last_turn(config)
        if fork is not None:
            run_config = {**config, "configurable": {**config["configurable"], **fork}}
        else:  # the last turn was the first one: regenerate it in a new conversation
            thread_id = str(uuid.uuid4())
            config, trace_id = _config(thread_id, req.page_id, "chat", traced)
    cache = None
    if s.answer_cache_enabled and not req.images:  # an answer about images is never cached or replayed
        first = req.thread_id is None or not (await get_graph().aget_state(config)).values.get("messages")
        if first:  # follow-ups depend on the conversation: never cached
            key = answer_cache.cache_key(page, req.question)
            cache = (key, page.id)
            skip = req.fresh or req.regenerate
            hit = None if skip else await get_repository().get_cached_answer(key, s.answer_cache_days)
            if hit:
                async for ev in _locked(thread_id, _replay(hit, page, req.question, config, thread_id), request):
                    yield ev
                return
    if free.uses_our_keys():  # hosted, and the user's own keys don't cover this question: a free one, if any left
        try:
            await free.take_free_question()
        except free.FreeLimitError as e:
            body = e.body()
            yield _error(body.pop("code"), body.pop("message"), **body)
            return
    graph_input = {
        "page_id": req.page_id,
        "page": dataclasses.asdict(page),
        "question": req.question,
        "web_auto": not req.ask_before_web,  # search the web without asking first, unless the user wants to approve
        "page_only": req.page_only,  # set on every question: "Page only" is this conversation's choice, now
        "little_text": req.little_text,
    }
    run = _run(graph_input, config, thread_id, trace_id, cache, run_config, images=req.images)
    async for ev in _locked(thread_id, run, request):
        yield ev


async def _checkpoint_before_last_turn(config: dict) -> dict | None:
    """The configurable (with checkpoint_id) of the last completed state before the final question/answer
    pair, so a new run branches from there and memory never holds the question twice. None if the last
    turn was the conversation's first (there's nothing to branch from)."""
    graph = get_graph()
    current = await graph.aget_state(config)
    n = len(current.values.get("messages", []))
    if n < 4:
        return None
    async for snap in graph.aget_state_history(config):
        if len(snap.values.get("messages", [])) == n - 2 and not snap.next:
            return dict(snap.config["configurable"])
    return None


async def _replay(hit: dict, page, question: str, config: dict, thread_id: str) -> AsyncIterable[ServerSentEvent]:
    """Serve a cached answer: no model call. The Q&A still goes into conversation memory for follow-ups."""
    t0 = time.perf_counter()
    await get_graph().aupdate_state(
        config,
        {
            "page_id": page.id,
            "page": dataclasses.asdict(page),
            "question": question,
            "route": hit["route"],
            "answer": hit["answer"],
            "messages": [HumanMessage(question), AIMessage(strip_all_citations(hit["answer"]))],
        },
        as_node="remember",  # the last node of a turn: the conversation ends complete (nothing pending)
    )
    text = hit["answer"]
    for i in range(0, len(text), 400):  # a few chunks, so the panel renders it like a streamed answer
        yield ServerSentEvent(event="token", data={"text": text[i : i + 400]})
    yield ServerSentEvent(event="citations", data=hit.get("citations", []))
    for w in hit.get("warnings", []):
        yield ServerSentEvent(event="warning", data=w)
    ms = round((time.perf_counter() - t0) * 1000)
    yield ServerSentEvent(
        event="done",
        data={
            "thread_id": thread_id,
            "trace_id": None,
            "route": hit.get("route"),
            "verdict": hit.get("verdict"),
            "links": hit.get("links", []),
            "attempts": 0,
            "latency_ms": ms,
            "ttft_ms": ms,
            "tokens": {"in": None, "out": None},
            "context": {
                "strategy": hit.get("strategy"),
                "chunks": hit.get("chunks", []),
                "tokens": hit.get("ctx_tokens", 0),
            },
            "model": hit.get("model"),
            **({"auto": hit["auto"]} if hit.get("auto") else {}),
            "prompt_version": PROMPT_VERSION,
            "awaiting_approval": False,
            "cached": True,
        },
    )


@router.post("/chat/resume", response_class=EventSourceResponse)
async def resume(req: ResumeRequest, request: Request) -> AsyncIterable[ServerSentEvent]:
    """Continue a conversation paused for approval: approve (optionally with an edited query) or reject."""
    config, trace_id = _config(req.thread_id, req.page_id, "chat_resume")
    snap = await get_graph().aget_state(config)
    kinds = {"web_search", "fetch_link"}
    pending = [it for it in snap.interrupts if isinstance(it.value, dict) and it.value.get("kind") in kinds]
    if not pending or snap.values.get("page_id") != req.page_id:
        yield _error("nothing_pending", "There is nothing waiting for approval (it may have been answered already).")
        return
    query = (req.query or "").strip() or pending[0].value.get("query", "")
    if req.action == "approve" and pending[0].value["kind"] == "web_search" and not query:
        yield _error("invalid_query", "The search query is empty.")
        return
    command = Command(resume={"action": req.action, "query": query})
    async for ev in _locked(req.thread_id, _run(command, config, req.thread_id, trace_id), request):
        yield ev


class FeedbackIn(BaseModel):
    trace_id: str = Field(min_length=8, max_length=64)
    value: int = Field(ge=0, le=1)  # 1 = 👍, 0 = 👎
    comment: str | None = Field(default=None, max_length=1000)


@router.post("/feedback")
async def feedback(req: FeedbackIn) -> dict:
    return {"recorded": observability.score_feedback(req.trace_id, req.value, req.comment)}
