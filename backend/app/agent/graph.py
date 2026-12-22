"""The AskThePage agent as a LangGraph state machine (PROJECT_PLAN.md §7).

    START → guard → route ─┬─ chitchat ─────────────→ direct_reply ──────────────┐
                           └─ page_qa / summarize → retrieve → answer → verify ─┬→ finalize → END
                                             ▲                                  │
                                             └── unsupported & first attempt ───┘  (wider, hybrid search)

Conversation memory: `messages` (question/answer pairs) is persisted per thread_id by the checkpointer
(Postgres in production), so follow-ups like "explain it again" work.

Quota care (Groq free tier: 100 requests/day per model): the router uses rules first and calls the
small model only for short ambiguous messages; follow-up rewriting only runs when there is history;
the verifier skips small whole-page answers and abstentions.
"""

import asyncio
import logging
import re
import time
from dataclasses import asdict
from typing import Annotated, Any, TypedDict

import groq
from langchain_core.messages import AIMessage, AnyMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages

from app.agent import llm as llm_helpers
from app.agent.citations import CITE_RE, clean_invisible, extract_citations
from app.agent.prompts import build_chitchat_messages, build_messages, format_context
from app.config import get_settings
from app.repository import ChunkRecord, PageRecord
from app.retrieval.context import build_context

log = logging.getLogger("askthepage.graph")

MAX_RATE_LIMIT_WAITS = 2
MAX_WAIT_S = 65.0
QUICK_WAIT_S = 10.0  # Groq asks to wait longer than this → answer with the fallback model instead
MAX_SKIP_S = 3600.0
# While Groq has told us to wait, skip it and go straight to the fallback: asking again only to hear
# "429, retry in 849 s" cost every question a round trip (week 5). Per process; the answer model only.
_groq_skip_until = 0.0


def groq_skip_remaining() -> float:
    return max(0.0, _groq_skip_until - time.monotonic())


class RateLimitedError(RuntimeError):
    def __init__(self, retry_after: float) -> None:
        super().__init__(f"Groq rate limit; retry after {retry_after:.0f}s")
        self.retry_after = retry_after


class AgentState(TypedDict, total=False):
    messages: Annotated[list[AnyMessage], add_messages]  # conversation memory (checkpointed)
    page_id: str
    page: dict  # the page record, loaded once by the endpoint (no DB round trip per node)
    question: str
    search_query: str
    route: str  # page_qa | summarize | chitchat
    route_source: str  # rules | llm | fallback
    chunks: list[dict]  # retrieved excerpts (serializable for the checkpointer)
    strategy: str  # stuff | rag | hybrid | keyword | summary
    ctx_tokens: int
    answer: str
    usage: dict
    model: str  # which model wrote the answer (the fallback when Groq was rate-limited)
    verdict: str | None  # supported | partial | unsupported | skipped | unchecked
    unsupported_claims: list[str]
    attempts: int
    retry: bool
    citations: list[dict]
    warnings: list[dict]


# ---------------------------------------------------------------- routing rules
_CHITCHAT = re.compile(
    r"^\s*(hi|hello|hey|thanks|thank you|thx|ty|ok(ay)?|cool|great|nice|awesome|bye"
    r"|good (morning|evening|night))\b[\s!.?]*$",
    re.I,
)
_SUMMARY = re.compile(r"\b(summari[sz]e|summary|tl;?dr|overview|key (points|takeaways|ideas)|main points|gist)\b", re.I)
_META = re.compile(r"\b(next page|move on|you|your|this chat|anything else|what (else|more)|help me)\b", re.I)
_FOLLOWUP = re.compile(r"\b(it|its|that|this|they|them|those|these|again|more|why|simpler|elaborate|explain)\b", re.I)
_ABSTAIN = re.compile(r"this page doesn['’]t say", re.I)


def rule_route(question: str) -> str | None:
    """None = ambiguous → ask the small model."""
    if _CHITCHAT.match(question):
        return "chitchat"
    if _SUMMARY.search(question):
        return "summarize"
    if len(question.split()) <= 10 and _META.search(question):
        return None
    return "page_qa"


def needs_rewrite(question: str) -> bool:
    return len(question.split()) <= 6 or bool(_FOLLOWUP.search(question))


def _status(message: str, node: str, wait_s: float | None = None) -> None:
    """wait_s: the client shows a live countdown after the message (the text itself stays fixed)."""
    get_stream_writer()({"type": "status", "node": node, "message": message, "wait_s": wait_s})


async def _consume(model, messages, config: RunnableConfig) -> tuple[str, dict]:
    text, usage = "", {}
    async for chunk in model.astream(messages, config):
        text += llm_helpers.chunk_text(chunk.content)
        llm_helpers.add_usage(usage, getattr(chunk, "usage_metadata", None))
    return text, usage


async def _stream_llm(model, messages, config: RunnableConfig, node: str) -> tuple[str, dict, str]:
    """Stream one answer (tokens reach the client via the graph's 'messages' stream) → (text, usage, model).
    A Groq 429 before any token: a short wait is waited out; a longer one (or a repeat) switches to the
    fallback model (Gemini) so the user isn't stuck; without a fallback, wait (bounded) or give up."""
    global _groq_skip_until
    s = get_settings()
    if groq_skip_remaining() > 0 and llm_helpers.fallback_available():
        return await _stream_fallback(messages, config, node, groq_skip_remaining(), None)
    for attempt in range(MAX_RATE_LIMIT_WAITS + 1):
        try:
            text, usage = await _consume(model, messages, config)
            return text, usage, s.answer_model
        except groq.RateLimitError as e:
            header = e.response.headers.get("retry-after") if e.response is not None else None
            wait = float(header) if header else 10.0
            last = attempt == MAX_RATE_LIMIT_WAITS
            if (wait > QUICK_WAIT_S or last) and llm_helpers.fallback_available():
                _groq_skip_until = time.monotonic() + min(wait, MAX_SKIP_S)
                return await _stream_fallback(messages, config, node, wait, e)
            if last or wait > MAX_WAIT_S:
                raise RateLimitedError(wait) from e
            _status("Groq's free per-minute limit reached. Retrying automatically", node, wait_s=wait)
            await asyncio.sleep(wait + 0.5)
    raise RuntimeError("unreachable")


async def _stream_fallback(messages, config: RunnableConfig, node: str, groq_wait: float, cause: Exception | None):
    s = get_settings()
    log.warning("Groq rate-limited (retry after %.0fs) → answering with %s", groq_wait, s.fallback_model)
    _status("Groq's free limit is reached, so Gemini is answering instead", node)
    try:
        text, usage = await _consume(llm_helpers.get_fallback_model(), messages, config)
    except Exception as e:  # Gemini's own free limit, network…: report Groq's wait, as before
        log.warning("fallback model failed too (%s: %s)", type(e).__name__, str(e)[:200])
        raise RateLimitedError(groq_wait) from cause
    return text, usage, s.fallback_model


def _page(state: AgentState) -> PageRecord:
    return PageRecord(**state["page"])


# ---------------------------------------------------------------- nodes
async def guard(state: AgentState) -> dict:
    """Validate and reset the per-question fields (the checkpointer keeps state between turns)."""
    q = state["question"].strip()
    return {
        "question": q,
        "search_query": q,
        "attempts": 0,
        "retry": False,
        "verdict": None,
        "unsupported_claims": [],
        "warnings": [],
        "citations": [],
        "answer": "",
        "usage": {},
        "model": "",
        "chunks": [],
    }


async def route(state: AgentState) -> dict:
    q, history = state["question"], state.get("messages", [])
    decision, source = rule_route(q), "rules"
    if decision is None:
        try:
            decision, source = await llm_helpers.classify_route(q, history), "llm"
        except Exception as e:  # router must never block answering
            log.warning("router LLM failed (%s); defaulting to page_qa", type(e).__name__)
            decision, source = "page_qa", "fallback"
    return {"route": decision, "route_source": source}


async def retrieve(state: AgentState) -> dict:
    page = _page(state)
    retry = state.get("attempts", 0) > 0
    query = state.get("search_query") or state["question"]
    history = state.get("messages", [])
    if not retry and state["route"] == "page_qa" and history and needs_rewrite(state["question"]):
        _status("Understanding the follow-up…", "retrieve")
        try:
            query = await llm_helpers.rewrite_query(state["question"], history)
        except Exception as e:
            log.warning("query rewrite failed (%s); using the question as is", type(e).__name__)
    if retry:
        _status("Double-checking with a wider search…", "retrieve")
    elif page.strategy != "stuff":
        _status("Finding the relevant parts of the page…", "retrieve")
    mode = "summary" if state["route"] == "summarize" else "qa"
    ctx = await build_context(page, query, mode=mode, top_k=30 if retry else 20)
    return {
        "search_query": query,
        "chunks": [asdict(c) for c in ctx.chunks],
        "strategy": ctx.strategy,
        "ctx_tokens": ctx.tokens,
    }


async def answer(state: AgentState, config: RunnableConfig) -> dict:
    page = _page(state)
    chunks = [ChunkRecord(**c) for c in state["chunks"]]
    if state.get("attempts", 0) > 0:
        get_stream_writer()({"type": "answer_reset"})  # the client clears the first, unsupported answer
    _status(f"Answering from {len(chunks)} excerpt(s)…", "answer")
    msgs = build_messages(
        url=page.url,
        title=page.title,
        chunks=chunks,
        strategy=state["strategy"],
        question=state["question"],
        history=state.get("messages", []),
    )
    text, usage, model = await _stream_llm(
        llm_helpers.get_chat_model(get_settings().answer_model), msgs, config, "answer"
    )
    return {"answer": text, "usage": usage, "model": model}


async def verify(state: AgentState) -> dict:
    s = get_settings()
    text = state.get("answer", "")
    if not s.verify_answers or state["strategy"] == "stuff" or _ABSTAIN.search(text) or not text.strip():
        return {"verdict": "skipped", "retry": False}
    _status("Checking the answer against the page…", "verify")
    chunks = [ChunkRecord(**c) for c in state["chunks"]]
    try:
        v = await llm_helpers.verify_answer(state["question"], text, format_context(chunks))
    except Exception as e:  # e.g. the small model's quota is used up — answer stays, just unchecked
        log.warning("verifier failed (%s: %s); answer left unchecked", type(e).__name__, str(e)[:200])
        return {"verdict": "unchecked", "retry": False}
    if v.verdict == "unsupported" and state.get("attempts", 0) == 0:
        return {"verdict": v.verdict, "unsupported_claims": v.unsupported_claims, "attempts": 1, "retry": True}
    warnings = list(state.get("warnings", []))
    if v.verdict != "supported":
        warnings.append(
            {
                "type": "low_confidence",
                "message": "Parts of this answer may not be supported by the page."
                if v.verdict == "partial"
                else "This answer may not be supported by the page; check the sources.",
            }
        )
    return {"verdict": v.verdict, "unsupported_claims": v.unsupported_claims, "retry": False, "warnings": warnings}


async def direct_reply(state: AgentState, config: RunnableConfig) -> dict:
    page = _page(state)
    msgs = build_chitchat_messages(title=page.title, question=state["question"], history=state.get("messages", []))
    text, usage, model = await _stream_llm(
        llm_helpers.get_chat_model(get_settings().answer_model), msgs, config, "direct_reply"
    )
    return {"answer": text, "usage": usage, "model": model, "strategy": "none", "chunks": [], "verdict": "skipped"}


async def finalize(state: AgentState) -> dict:
    text = state.get("answer", "")
    warnings = list(state.get("warnings", []))
    cites: list[dict] = []
    if state["route"] != "chitchat":
        found, invalid = extract_citations(text, [ChunkRecord(**c) for c in state.get("chunks", [])])
        cites = [asdict(c) for c in found]
        if invalid:
            warnings.append({"type": "invalid_citations", "message": f"Ignored unknown citations: {invalid}"})
    # memory: store the plain answer (old [c#] ids mean nothing in later turns)
    memory_answer = CITE_RE.sub("", clean_invisible(text)).strip()
    return {
        "citations": cites,
        "warnings": warnings,
        "messages": [HumanMessage(state["question"]), AIMessage(memory_answer)],
    }


def _after_route(state: AgentState) -> str:
    return "direct_reply" if state["route"] == "chitchat" else "retrieve"


def _after_verify(state: AgentState) -> str:
    return "retrieve" if state.get("retry") else "finalize"


def build_graph(checkpointer: Any):
    g = StateGraph(AgentState)
    g.add_node("guard", guard)
    g.add_node("route", route)
    g.add_node("retrieve", retrieve)
    g.add_node("answer", answer)
    g.add_node("verify", verify)
    g.add_node("direct_reply", direct_reply)
    g.add_node("finalize", finalize)
    g.add_edge(START, "guard")
    g.add_edge("guard", "route")
    g.add_conditional_edges("route", _after_route, {"direct_reply": "direct_reply", "retrieve": "retrieve"})
    g.add_edge("retrieve", "answer")
    g.add_edge("answer", "verify")
    g.add_conditional_edges("verify", _after_verify, {"retrieve": "retrieve", "finalize": "finalize"})
    g.add_edge("direct_reply", "finalize")
    g.add_edge("finalize", END)
    return g.compile(checkpointer=checkpointer)


_graph = None


def init_graph(checkpointer: Any) -> None:
    global _graph
    _graph = build_graph(checkpointer)


def get_graph():
    if _graph is None:
        raise RuntimeError("Agent graph is not initialized")
    return _graph
