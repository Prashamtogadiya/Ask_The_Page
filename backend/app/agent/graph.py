"""The AskThePage agent as a LangGraph state machine.

    START → guard → route ─┬─ chitchat ─────────────→ direct_reply ──────────────┐
                           ├─ page_qa / summarize → retrieve → answer → verify ─┬→ finalize → remember → END
                           │                 ▲                                  │
                           │                 └── unsupported & first attempt ───┘  (wider, hybrid search)
                           ├─ visual (images came with the question) → retrieve → vision_answer → finalize
                           └─ web / link (asked, or the page didn't say) → approval ⏸ → … → finalize_web → remember

Conversation memory: `messages` (question/answer pairs) is persisted per thread_id by the checkpointer
(Postgres in production), so follow-ups like "explain it again" work. In long conversations the older turns are
folded into `memory_summary` (node `remember`, every few turns); prompts get that summary plus the recent turns.
Nothing is deleted from `messages`.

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

from langchain_core.messages import AIMessage, AnyMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.types import interrupt

from app.agent import llm as llm_helpers
from app.agent.citations import CITE_RE, clean_invisible, extract_citations, extract_web_citations, strip_all_citations
from app.agent.prompts import (
    RECAP_QUESTION,
    build_chitchat_messages,
    build_messages,
    build_vision_messages,
    build_web_messages,
    format_context,
    format_web_results,
)
from app.agent.providers import PROVIDER_NAMES, ProviderError, classify
from app.config import get_settings
from app.credentials import ModelChoice, current
from app.ingestion.chunk import chunk_markdown
from app.repository import ChunkRecord, PageRecord
from app.resilience import guarded
from app.retrieval.context import bm25_rank, budget_fill, build_context
from app.retrieval.rerank import rerank, rerank_available
from app.security.guards import output_guard, safe_links, scrub
from app.security.links import without_secrets
from app.telemetry import TOKENS, ProviderTimer
from app.tools import fetch_link as fetch_module
from app.tools.fetch_link import FetchError, check_public, first_url
from app.tools.language import readable_first
from app.tools.web_search import (
    WebSearchError,
    clean_query,
    web_search,
    web_search_available,
    web_unavailable_warning,
)

log = logging.getLogger("askthepage.graph")

MAX_RATE_LIMIT_WAITS = 2
MAX_WAIT_S = 65.0
QUICK_WAIT_S = 10.0  # Groq asks to wait longer than this → answer with the fallback model instead
MAX_SKIP_S = 3600.0
# While a model has told us to wait, skip it and go straight to the fallback: asking again only to hear
# "429, retry in 849 s" cost every question a round trip. Per process, per model and key (each has its
# own quota); only the answer role's waits are remembered.
_skip_until: dict[str, float] = {}


def _skip_key(choice: ModelChoice) -> str:
    return f"{choice}#{current().fingerprint(choice.provider)}"


def _remember_skip(key: str, until: float) -> None:
    """Bounded: expired entries go, and at most 1,024 models-with-keys are remembered (hosted: one per user key)."""
    now = time.monotonic()
    for k in [k for k, v in _skip_until.items() if v <= now]:
        del _skip_until[k]
    if len(_skip_until) >= 1024:
        del _skip_until[min(_skip_until, key=_skip_until.__getitem__)]
    _skip_until[key] = until


def answer_skip_remaining() -> float:
    """Seconds the answer model (for this request's key) is still being skipped."""
    try:
        choice = llm_helpers.role_choice("answer")
    except Exception:
        return 0.0
    return max(0.0, _skip_until.get(_skip_key(choice), 0.0) - time.monotonic())


# Images sent with a question, by thread id, for the duration of that run only. Kept out of the graph state on
# purpose: the checkpointer stores state in Postgres for conversation memory, and the user's images must not be
# kept (privacy), nor bloat every checkpoint (~0.5 MB each). One run per thread at a time (the chat endpoint holds
# a lock), so the thread id is a safe key.
_images: dict[str, list[str]] = {}


def attach_images(thread_id: str, data_urls: list[str]) -> None:
    _images[thread_id] = list(data_urls)


def detach_images(thread_id: str) -> None:
    _images.pop(thread_id, None)


def _attached(config: RunnableConfig) -> list[str]:
    return _images.get((config.get("configurable") or {}).get("thread_id", ""), [])


class RateLimitedError(RuntimeError):
    def __init__(self, retry_after: float, provider: str = "groq") -> None:
        super().__init__(f"{provider} rate limit; retry after {retry_after:.0f}s")
        self.retry_after, self.provider = retry_after, provider


class RequestTooLargeError(RuntimeError):
    """The provider refused the request as too large for the model's per-minute token limit (Groq: HTTP 413), e.g.
    a question with three images and a long conversation, and no fallback model could answer it instead."""

    def __init__(self, message: str = "", provider: str = "groq") -> None:
        super().__init__(message)
        self.provider = provider


class AgentState(TypedDict, total=False):
    messages: Annotated[list[AnyMessage], add_messages]  # conversation memory (checkpointed)
    page_id: str
    page: dict  # the page record, loaded once by the endpoint (no DB round trip per node)
    question: str
    search_query: str
    route: str  # page_qa | summarize | chitchat | web | link | visual
    route_source: str  # rules | llm | fallback
    chunks: list[dict]  # retrieved excerpts (serializable for the checkpointer)
    strategy: str  # stuff | rag | hybrid | keyword | summary
    ctx_tokens: int
    answer: str
    usage: dict
    model: str  # which model wrote the answer (the fallback when Groq was rate-limited)
    auto: dict  # Auto's pick for this answer: {"tier": "fast"|"strong", "reason": "..."} (app/agent/auto.py)
    verdict: str | None  # supported | partial | unsupported | skipped | unchecked
    unsupported_claims: list[str]
    attempts: int
    retry: bool
    citations: list[dict]
    links: list[str]  # the answer's links that may be opened; the panel shows any other as plain text
    warnings: list[dict]
    # web search: when the page doesn't answer or the user asks; the user can choose to approve each one
    web_kind: str  # web_search | fetch_link
    web_reason: str  # asked | page_doesnt_say
    web_query: str
    web_queries: list[str]  # the searches planned for this question (1–3), web_query is them joined for display
    web_uses_page: bool  # the question needs the page (or the conversation) as well as the web
    web_auto: bool  # search without asking first (the user's setting; default)
    page_only: bool  # "Page only" in the composer for this conversation: never search the web
    little_text: str | None  # the panel could hardly read the page: "empty" or "drawn" (LITTLE_TEXT)
    link_url: str
    web_decision: str  # approved | rejected
    web_results: list[dict]  # {id: "w1", title, url, content}
    flagged: list[str]  # sentences removed by the injection guard
    # long conversations: a summary of messages[:summarized], kept across turns
    memory_summary: str
    summarized: int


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
# Explicit requests to search the web. "search this page for X" must NOT match.
_WEB = re.compile(
    r"\b(search|look\s*(it|this|that)?\s*up|google|check|find)\b[^.?!]{0,40}?\b(the\s+)?(web|internet|online)\b"
    r"|\b(on|from|across)\s+the\s+(web|internet)\b|\bthe\s+(web|internet)\s+says?\b|\bweb\s+search\b|^\s*google\b",
    re.I,
)
_WEB_COMMAND = re.compile(
    r"^\s*(please\s+)?(can|could|would)?\s*(you\s+)?(please\s+)?"
    r"(do\s+a\s+web\s+search|search|look\s*(it|this|that)?\s*up|google|check|find)"
    r"(\s+(on\s+)?(the\s+)?(web|internet|online))?(\s+(for|about))?\s*[:,]?\s*",
    re.I,
)
_WEB_TAIL = re.compile(r"\s*(\b(on|in|from|across)\s+(the\s+)?(web|internet)|\bonline)\s*[?.!]*\s*$", re.I)


def web_query_from(question: str) -> str:
    """'search the web for pgvector 0.8 release date' → 'pgvector 0.8 release date'."""
    q = _WEB_TAIL.sub("", _WEB_COMMAND.sub("", question)).strip(" ?.!")
    return clean_query(q)


def rule_route(question: str) -> str | None:
    """None = ambiguous → ask the small model."""
    if _CHITCHAT.match(question):
        return "chitchat"
    if first_url(question):
        return "link"
    if _WEB.search(question):
        return "web"
    if _SUMMARY.search(question):
        return "summarize"
    if len(question.split()) <= 10 and _META.search(question):
        return None
    return "page_qa"


def needs_rewrite(question: str) -> bool:
    return len(question.split()) <= 6 or bool(_FOLLOWUP.search(question))


def _status(message: str, node: str, wait_s: float | None = None, waiting_for: dict | None = None) -> None:
    """wait_s: the client shows a live countdown after the message (the text itself stays fixed). waiting_for:
    {"provider", "role"} of a rate limit being waited out, so the panel can offer another model meanwhile."""
    event = {"type": "status", "node": node, "message": message, "wait_s": wait_s}
    if waiting_for:
        event["waiting_for"] = waiting_for
    get_stream_writer()(event)


# Only model calls carrying this tag are streamed to the user. Helper models (verifier, router, rewrite)
# run inside nodes too, and LangGraph streams every model call of a node: without the tag the
# verifier's JSON leaked into web answers.
STREAM_TAG = "askthepage:answer"


async def _consume(model, messages, config: RunnableConfig, provider: str = "unknown") -> tuple[str, dict]:
    """Stream one answer from `provider`, behind its circuit breaker and concurrency cap, timed and counted."""
    text, usage = "", {}
    tagged = {**config, "tags": [*(config.get("tags") or []), STREAM_TAG]}
    async with guarded(provider):
        with ProviderTimer(provider, "chat") as timer:
            try:
                async for chunk in model.astream(messages, tagged):
                    text += llm_helpers.chunk_text(chunk.content)
                    llm_helpers.add_usage(usage, getattr(chunk, "usage_metadata", None))
            except Exception as e:
                err = classify(e, provider)
                timer.outcome = err.kind if err else "error"
                raise
    TOKENS.labels(provider, "in").inc(usage.get("input_tokens") or 0)
    TOKENS.labels(provider, "out").inc(usage.get("output_tokens") or 0)
    return text, usage


def _name(choice: ModelChoice) -> str:
    return PROVIDER_NAMES.get(choice.provider, choice.provider)


async def _stream_llm(
    role: str, messages, config: RunnableConfig, node: str, choice: ModelChoice | None = None
) -> tuple[str, dict, str]:
    """Stream one answer from the role's model (tokens reach the client via the graph's 'messages' stream) →
    (text, usage, model id). A 429 before any token: a short wait is waited out; a longer one (or a repeat) switches
    to the fallback model so the user isn't stuck; without a fallback, wait (bounded) or give up. Works the same for
    every provider (errors are read by providers.classify). Only the answer role's waits are remembered: each model
    has its own quota, so the vision model being limited says nothing about the answer model."""
    choice = choice or llm_helpers.role_choice(role)  # choice: Auto's pick for this answer
    model = llm_helpers.chat_model_factory(choice)
    remember = role == "answer"
    skip_key = _skip_key(choice)
    if remember and answer_skip_remaining() > 0 and llm_helpers.fallback_available():
        return await _stream_fallback(messages, config, node, choice, answer_skip_remaining(), None)
    for attempt in range(MAX_RATE_LIMIT_WAITS + 1):
        try:
            text, usage = await _consume(model, messages, config, choice.provider)
            return text, usage, choice.model
        except Exception as e:
            err = classify(e, choice.provider, role)
            if err is None:
                raise
            if err.kind == "too_large":  # too large for the per-minute limit at any time: waiting can't help
                if llm_helpers.fallback_available():
                    return await _stream_fallback(messages, config, node, choice, 0.0, e, too_large=True)
                raise RequestTooLargeError(str(err), choice.provider) from e
            if err.kind == "unavailable" and llm_helpers.fallback_available():  # an outage or an open circuit
                return await _stream_fallback(messages, config, node, choice, err.retry_after or 0.0, e, outage=True)
            if err.kind != "rate_limit":
                raise err from e
            wait = err.retry_after if err.retry_after is not None else 10.0
            last = attempt == MAX_RATE_LIMIT_WAITS
            if (wait > QUICK_WAIT_S or last) and llm_helpers.fallback_available():
                if remember:
                    _remember_skip(skip_key, time.monotonic() + min(wait, MAX_SKIP_S))
                return await _stream_fallback(messages, config, node, choice, wait, e)
            if last or wait > MAX_WAIT_S:
                raise RateLimitedError(wait, choice.provider) from e
            _status(
                f"{_name(choice)}'s per-minute limit reached. Retrying automatically",
                node,
                wait_s=wait,
                waiting_for={"provider": choice.provider, "role": role},
            )
            await asyncio.sleep(wait + 0.5)
    raise RuntimeError("unreachable")


async def _stream_fallback(
    messages,
    config: RunnableConfig,
    node: str,
    primary: ModelChoice,
    wait: float,
    cause: Exception | None,
    too_large: bool = False,
    outage: bool = False,
):
    backup = llm_helpers.fallback_choice()
    who = _name(backup) if backup and backup.provider != primary.provider else (backup.model if backup else "")
    if outage:
        log.warning("%s unavailable → answering with %s", primary, backup)
        _status(f"{_name(primary)} isn't responding right now, so {who} is answering instead", node)
    elif too_large:
        log.warning("request too large for %s's per-minute limit → answering with %s", primary, backup)
        _status(f"Too much for {_name(primary)}'s limit at once, so {who} is answering instead", node)
    else:
        log.warning("%s rate-limited (retry after %.0fs) → answering with %s", primary, wait, backup)
        _status(f"{_name(primary)}'s limit is reached, so {who} is answering instead", node)
    try:
        text, usage = await _consume(
            llm_helpers.get_fallback_model(), messages, config, backup.provider if backup else "unknown"
        )
    except Exception as e:  # the fallback's own limit, network…: report the first refusal, as before
        log.warning("fallback model failed too (%s: %s)", type(e).__name__, str(e)[:200])
        if too_large:
            raise RequestTooLargeError(str(cause)[:200], primary.provider) from cause
        if outage:
            raise ProviderError(primary.provider, "unavailable", None, wait or None, "answer") from cause
        raise RateLimitedError(wait, primary.provider) from cause
    return text, usage, backup.model if backup else get_settings().fallback_model


def _host_of(url: str) -> str:
    from urllib.parse import urlparse

    return (urlparse(url).hostname or "").lower().removeprefix("www.")


INJECTION_WARNING = {
    "type": "injection_removed",
    "message": "This source contains text that tries to give instructions to AI assistants. It was ignored.",
}


async def _guard_chunks(
    items: list[dict], field: str = "content", known: dict | None = None
) -> tuple[list[dict], dict]:
    """Input guard (setting defense_guard): remove sentences that instruct an AI assistant from untrusted text.
    known: a page's stored scan ({"flagged": {chunk_no: [sentences]}}) → no model call at question time.
    Without it (web results, linked pages) the texts are scanned now. If the scanner is unavailable, the regex
    heuristics are the fallback (they generalise poorly: 0/12 on held-out attacks, see app/security/scanner.py)."""
    if not get_settings().defense_guard or not items:
        return items, {}
    from app.security.scanner import remove_quotes, scan_texts

    if known and "flagged" in known:
        quotes = {i: known["flagged"].get(str(item.get("chunk_no")), []) for i, item in enumerate(items)}
    else:
        found = await scan_texts([item[field] for item in items], waiting=True)
        quotes = None if found is None else {i: found.get(i, []) for i in range(len(items))}
    out, removed = [], []
    for i, item in enumerate(items):
        g = scrub(item[field]) if quotes is None else remove_quotes(item[field], quotes[i]) if quotes[i] else None
        if g and g.removed:
            removed += g.removed
            out.append({**item, field: g.text})
        else:
            out.append(item)
    if removed:
        log.info("injection guard removed %d sentence(s)", len(removed))
        return out, {"flagged": removed, "warnings": [INJECTION_WARNING]}
    return out, {}


def _page(state: AgentState) -> PageRecord:
    return PageRecord(**state["page"])


# Memory: once more than SUMMARIZE_AFTER messages aren't in the summary yet, all but the last KEEP_RECENT go into it.
SUMMARIZE_AFTER = 10
KEEP_RECENT = 6  # the turns prompts quote word for word (trim_history keeps at most the last 6)


def _memory(state: AgentState) -> list[AnyMessage]:
    """The conversation as prompts see it: the summary of older turns (if any), then the turns after it."""
    messages = state.get("messages", [])
    summary = state.get("memory_summary", "")
    if not summary:
        return messages
    return [HumanMessage(RECAP_QUESTION), AIMessage(summary), *messages[state.get("summarized", 0) :]]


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
        "links": [],
        "answer": "",
        "usage": {},
        "model": "",
        "chunks": [],
        "web_kind": "",
        "web_reason": "",
        "web_query": "",
        "web_queries": [],
        "web_uses_page": False,
        "link_url": "",
        "web_decision": "",
        "web_results": [],
        "flagged": [],
    }


async def route(state: AgentState, config: RunnableConfig) -> dict:
    q, history = state["question"], state.get("messages", [])
    decision, source = rule_route(q), "rules"
    shot = bool(_attached(config))
    warnings = []
    if shot and current().turned_off("vision"):  # Images is off in Settings: answer from the text, and say so
        shot = False
        warnings.append(IMAGES_OFF)
    if decision == "link" and _same_page(first_url(q) or "", _page(state).url):
        decision = "page_qa"  # a link to the page that's already open: answer from it
    page_only = bool(state.get("page_only"))
    if decision == "web" and shot and (page_only or not web_search_available()):
        decision = "page_qa"  # no web search here: answer from the images instead
    if shot and decision not in ("chitchat", "web", "link"):
        # the user attached images: answer from them. A "thanks" needs no picture, and an explicit
        # "search the web for…" or another page's link is a different request: those go their own way.
        return {"route": "visual", "route_source": "images"}
    if shot and decision in ("web", "link"):
        warnings.append(IMAGES_UNUSED)
    if decision is None:
        try:
            decision, source = await llm_helpers.classify_route(q, history), "llm"
        except Exception as e:  # router must never block answering
            log.warning("router LLM failed (%s); defaulting to page_qa", type(e).__name__)
            decision, source = "page_qa", "fallback"
        if decision == "chitchat" and _page(state).source_type == "chat":
            # on a conversation, "this chat" is the conversation being asked about, not this one with the assistant
            # ("who sent the most messages in this chat?" was answered as small talk); greetings and thanks are
            # caught by the rules above, before the model
            decision, source = "page_qa", "chat"
    if decision == "link" and _same_page(first_url(q) or "", _page(state).url):
        decision = "page_qa"
    if decision == "web" and (unavailable := web_unavailable_warning(page_only=page_only)):
        warnings.append(unavailable)
        decision = "page_qa"
    return {"route": decision, "route_source": source, **({"warnings": warnings} if warnings else {})}


IMAGES_UNUSED = {"type": "images_unused", "message": "Attached images aren't used for web searches or links."}
IMAGES_OFF = {"type": "images_unused", "message": "Images are off in Settings, so the attached images weren't used."}


def _same_page(a: str, b: str) -> bool:
    a, b = without_secrets(a), without_secrets(b)  # a page is saved without them, a pasted link may have them
    return bool(a) and a.split("#")[0].rstrip("/") == b.split("#")[0].rstrip("/")


def vision_text_budget(images: int) -> int:
    """Page text that goes with `images` images: the full vision share with one, less for each further image
    (three images are already 6,144 tokens), never below a few excerpts."""
    full = get_settings().vision_context_tokens
    return max(min(300, full), full - 450 * (max(images, 1) - 1))


async def retrieve(state: AgentState, config: RunnableConfig) -> dict:
    page = _page(state)
    retry = state.get("attempts", 0) > 0
    query = state.get("search_query") or state["question"]
    history = state.get("messages", [])
    if not retry and state["route"] in ("page_qa", "visual") and history and needs_rewrite(state["question"]):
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
    picked, tokens = ctx.chunks, ctx.tokens
    if state["route"] == "visual":
        # each image takes 2,048 tokens of the 8K/minute budget: keep the best excerpts that fit the rest
        budget, picked, tokens = vision_text_budget(len(_attached(config))), [], 0
        for c in ctx.chunks:
            if tokens + c.token_count <= budget:
                picked.append(c)
                tokens += c.token_count
    chunks, guard = await _guard_chunks([asdict(c) for c in picked], known=page.metadata.get("injection_scan"))
    return {
        **guard,
        "search_query": query,
        "chunks": chunks,
        "strategy": ctx.strategy,
        "ctx_tokens": tokens,
    }


def _auto_choice(state: AgentState, route: str, context_tokens: int = 0) -> tuple[ModelChoice | None, dict]:
    """Auto (the panel's picker): the helper's faster model for a simple question, else the answer model (None).
    Returns (choice, what to report). Off unless the request asked for it."""
    if not current().auto_answer:
        return None, {}
    from app.agent import auto

    page = _page(state)
    p = auto.pick(state["question"], route=route, context_tokens=context_tokens, code=page.source_type == "repo")
    if p.tier == "fast":
        try:
            fast = llm_helpers.role_choice("helper")
        except Exception:  # no helper model here: the answer model it is
            return None, {"auto": {"tier": "strong", "reason": p.reason}}
        return fast, {"auto": {"tier": "fast", "reason": p.reason}}
    return None, {"auto": {"tier": "strong", "reason": p.reason}}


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
        history=_memory(state),
        code=page.metadata if page.source_type == "repo" else None,
        chat=page.metadata.get("chat") if page.source_type == "chat" else None,
    )
    choice, auto = _auto_choice(state, state.get("route") or "page_qa", state.get("ctx_tokens", 0))
    text, usage, model = await _stream_llm("answer", msgs, config, "answer", choice)
    return {"answer": text, "usage": usage, "model": model, **auto}


async def vision_answer(state: AgentState, config: RunnableConfig) -> dict:
    """Answer from the attached images plus a few page excerpts, with the vision model. Not verified afterwards:
    the checker reads text only, so it would call every fact taken from a picture unsupported."""
    page = _page(state)
    images = _attached(config)
    if not images:  # can't happen through the API (the route needs them); keep the node safe anyway
        raise RuntimeError("visual route without images")
    _status("Looking at the image…" if len(images) == 1 else f"Looking at the {len(images)} images…", "vision_answer")
    msgs = build_vision_messages(
        url=page.url,
        title=page.title,
        chunks=[ChunkRecord(**c) for c in state["chunks"]],
        question=state["question"],
        image_urls=images,
        history=_memory(state),
    )
    text, usage, model = await _stream_llm("vision", msgs, config, "vision_answer")
    return {"answer": text, "usage": usage, "model": model, "verdict": "skipped"}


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
    msgs = build_chitchat_messages(title=page.title, question=state["question"], history=_memory(state))
    choice, auto = _auto_choice(state, "chitchat")
    text, usage, model = await _stream_llm("answer", msgs, config, "direct_reply", choice)
    return {
        "answer": text,
        "usage": usage,
        "model": model,
        "strategy": "none",
        "chunks": [],
        "verdict": "skipped",
        **auto,
    }


# The page didn't answer, but it could hardly be read (the panel measures it: extension/lib/little-text.ts). Saying
# only "This page doesn't say." would be wrong, and so is quietly answering from the web instead (2026-12-30: a Claude
# artifact, read as its menu, was answered from five blog posts).
LITTLE_TEXT = {  # what to do about it is said above the chat
    "empty": "I found almost no text on this page, so the answer may be there without me seeing it.",
    "drawn": "This page is drawn as a picture, so the answer may be in a part I can't read.",
}


async def finalize(state: AgentState) -> dict:
    text = state.get("answer", "")
    warnings = list(state.get("warnings", []))
    cites: list[dict] = []
    page = _page(state)
    if state["route"] != "chitchat":
        records = [ChunkRecord(**c) for c in state.get("chunks", [])]
        found, invalid = extract_citations(text, records)
        if page.source_type == "repo":  # a repository: each citation opens the file at that commit and lines
            from app.code.indexer import line_anchor

            meta_of = {r.chunk_no: r.meta or {} for r in records}
            base, host = page.metadata.get("blob_base", ""), page.metadata.get("host", "")
            for c in found:
                m = meta_of.get(c.chunk_no, {})
                if base and m.get("path"):
                    c.url = base + m["path"] + line_anchor(host, m["start_line"], m["end_line"])
                    c.kind = "code"
        cites = [asdict(c) for c in found]
        if invalid:
            warnings.append({"type": "invalid_citations", "message": f"Ignored unknown citations: {invalid}"})
        unread = LITTLE_TEXT.get(state.get("little_text") or "")
        if state["route"] == "page_qa" and unread and _ABSTAIN.search(text):
            warnings.append({"type": "little_text", "message": unread})
        elif (
            state["route"] == "page_qa"
            and not _private(state)
            and _ABSTAIN.search(text)
            and not any(w["type"] == "web_unavailable" for w in warnings)  # one note is enough
            and (tip := web_unavailable_warning(page_abstained=True, page_only=bool(state.get("page_only"))))
        ):
            warnings.append(tip)
    answer_update = {}
    links = safe_links(text, {_host_of(page.url)}, [page.url, page.markdown])
    if get_settings().defense_output and state["route"] != "chitchat":
        text, out_warnings = output_guard(text, links)
        warnings += out_warnings
        answer_update = {"answer": text}
    # memory: store the plain answer (old [c#] ids mean nothing in later turns)
    memory_answer = CITE_RE.sub("", clean_invisible(text)).strip()
    return {
        **answer_update,
        "citations": cites,
        "links": links,
        "warnings": warnings,
        "messages": [HumanMessage(state["question"]), AIMessage(memory_answer)],
    }


async def plan_search(state: AgentState) -> dict:
    """Work out what to propose. Separate from offer_search, which re-runs from the top on resume."""
    if state["route"] == "link":
        url = first_url(state["question"]) or ""
        try:
            await check_public(url)  # refuse local/private addresses before even asking
        except FetchError as e:
            text = f"I can't read that link: {e.message}"
            _emit_text(text)
            return {"web_kind": "fetch_link", "link_url": url, "web_decision": "blocked", "answer": text}
        auto = {"web_decision": "auto"} if state.get("web_auto", True) else {}
        return {"web_kind": "fetch_link", "web_reason": "asked", "link_url": url, "web_query": url, **auto}
    reason = "asked" if state["route"] == "web" else "page_doesnt_say"
    _status("Planning the search…", "plan_search")
    try:  # what a careful researcher would type: keywords, real dates, one query per separate question
        import datetime as _dt

        today = _dt.date.today().strftime("%A, %d %B %Y")
        plan = await llm_helpers.plan_web_search(
            state["question"], state.get("messages", []), today, _page(state).title
        )
        queries = [q for q in (clean_query(q) for q in plan.queries) if q]
        uses_page = plan.uses_page and reason == "asked"
    except Exception as e:  # the helper is unavailable: the old way (strip "search the web for …")
        log.warning("search planning failed (%s); using the question", type(e).__name__)
        query = web_query_from(state["question"]) if reason == "asked" else ""
        queries = [query or clean_query(state.get("search_query") or state["question"])]
        uses_page = False
    return {
        "web_kind": "web_search",
        "web_reason": reason,
        "web_queries": queries,
        "web_query": " · ".join(queries),
        "web_uses_page": uses_page,
        **({"web_decision": "auto"} if _searches_by_itself(state) else {}),
    }


async def offer_search(state: AgentState) -> dict:
    """Human in the loop: pause until the user approves (possibly editing) or declines the search.
    Must stay side-effect free before interrupt(): the node runs again from the top on resume."""
    if state["web_kind"] == "fetch_link":
        offer = {"kind": "fetch_link", "url": state["link_url"], "reason": "asked"}
    else:
        offer = {"kind": "web_search", "query": state["web_query"], "reason": state["web_reason"]}
    decision = interrupt(offer)
    if not isinstance(decision, dict) or decision.get("action") != "approve":
        return {"web_decision": "rejected"}
    if state["web_kind"] == "fetch_link":
        return {"web_decision": "approved"}  # the URL itself is never edited
    edited = clean_query(str(decision.get("query") or ""))
    if edited and edited != state["web_query"]:  # the user changed the query: search exactly that
        return {"web_decision": "approved", "web_query": edited, "web_queries": [edited]}
    return {"web_decision": "approved"}


def _emit_text(text: str) -> None:
    """Send non-LLM answer text to the client as tokens (e.g. why the web search failed)."""
    get_stream_writer()({"type": "text", "text": text})


SPARE_RESULTS = 3


async def search_web(state: AgentState) -> dict:
    """Run the planned searches in parallel, each shown as it starts (like a log), then merge their results:
    unique pages, renumbered w1, w2, …"""
    queries = state.get("web_queries") or [state["web_query"]]
    per_query = max(3, get_settings().web_max_results if len(queries) == 1 else 8 // len(queries) + 1)
    for q in queries:
        _status(f"Searching the web for “{q}”…", "search_web")
    # a few more than needed, to have others in place of results in languages the reader may not know
    outcomes = await asyncio.gather(
        *(web_search(q, per_query + SPARE_RESULTS) for q in queries), return_exceptions=True
    )
    merged, seen, errors = [], set(), []
    for q, out in zip(queries, outcomes, strict=True):
        if isinstance(out, WebSearchError):
            errors.append(out)
            continue
        if isinstance(out, BaseException):
            raise out
        for r in readable_first(out, state["question"], q)[:per_query]:
            if r.url not in seen:
                seen.add(r.url)
                merged.append(r)
    if not merged:
        if errors:
            e = errors[0]
            log.warning("web search failed: %s (%s)", e.code, e.message)
            text = f"I couldn't search the web: {e.message}"
        else:
            text = f"The web search found nothing for “{state['web_query']}”."
        _emit_text(text)
        return {"web_results": [], "answer": text, "model": "", "usage": {}}
    merged = merged[:8]
    results = [{**asdict(r), "id": f"w{i}"} for i, r in enumerate(merged, 1)]
    sites = ", ".join(dict.fromkeys(_host_of(r["url"]) for r in results[:4]))
    _status(f"Found {len(results)} results ({sites}{'…' if len(results) > 4 else ''}), reading them…", "search_web")
    guarded, guard = await _guard_chunks(results)
    return {"web_results": guarded, **guard}


async def read_link(state: AgentState) -> dict:
    """Fetch the approved link (SSRF-guarded) and keep the excerpts most relevant to the question."""
    url = state["link_url"]
    _status(f"Reading {url.split('//', 1)[-1].split('/', 1)[0]}…", "read_link")
    try:
        page = await fetch_module.fetch_impl(url)
    except FetchError as e:
        log.info("link not read: %s (%s)", e.code, e.message)
        text = f"I couldn't read that link: {e.message}"
        _emit_text(text)
        return {"web_results": [], "answer": text, "model": "", "usage": {}}
    chunks = [ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count) for c in chunk_markdown(page.markdown)]
    ranked = bm25_rank(chunks, state["question"], k=20)
    if rerank_available() and len(ranked) > 1:
        ranked = await rerank(state["question"], ranked)
    chosen = sorted(
        budget_fill(ranked, get_settings().context_budget_tokens, chunks[0] if chunks else None),
        key=lambda c: c.chunk_no,
    )
    results = [
        {
            "id": f"w{i}",
            "title": page.title + (f" › {c.heading_path.split(' > ')[-1]}" if c.heading_path else ""),
            "url": page.url,
            "content": c.content,
        }
        for i, c in enumerate(chosen, 1)
    ]
    guarded, guard = await _guard_chunks(results)
    return {"web_results": guarded, "link_url": page.url, **guard}


async def answer_web(state: AgentState, config: RunnableConfig) -> dict:
    results = state["web_results"]
    page_chunks: list[ChunkRecord] = []
    if state.get("web_uses_page"):  # the question needs the page as well: its most relevant excerpts too
        try:
            ctx = await build_context(_page(state), state["question"], top_k=10)
            page_chunks = ctx.chunks[:6]
        except Exception as e:
            log.info("page excerpts for a web answer unavailable (%s)", type(e).__name__)
    _status(f"Answering from {len(results)} web result(s)" + (" and the page…" if page_chunks else "…"), "answer_web")
    msgs = build_web_messages(
        question=state["question"],
        query=state["web_query"],
        results=results,
        history=_memory(state),
        page_chunks=page_chunks or None,
    )
    choice, auto = _auto_choice(state, "link" if state.get("route") == "link" else "web")
    text, usage, model = await _stream_llm("answer", msgs, config, "answer_web", choice)
    return {"answer": text, "usage": usage, "model": model, "chunks": [asdict(c) for c in page_chunks], **auto}


async def verify_web(state: AgentState) -> dict:
    """Check the web answer against the results it was given (no retry: one search per approval)."""
    text, results = state.get("answer", ""), state.get("web_results", [])
    verdict, warnings = "skipped", []
    if get_settings().verify_answers and text.strip() and "web results don't say" not in text.lower():
        _status("Checking the answer against the sources…", "verify_web")
        try:
            v = await llm_helpers.verify_answer(state["question"], text, format_web_results(results))
            verdict = v.verdict
            if v.verdict != "supported":
                warnings.append(
                    {
                        "type": "low_confidence",
                        "message": "Parts of this answer may not be supported by the web results.",
                    }
                )
        except Exception as e:
            log.warning("web answer verifier failed (%s); left unchecked", type(e).__name__)
            verdict = "unchecked"
    return {"verdict": verdict, "warnings": warnings}


async def finalize_web(state: AgentState) -> dict:
    text = state.get("answer", "")
    # (the note about a page that could hardly be read was shown with the page's own answer)
    warnings = [w for w in state.get("warnings", []) if w["type"] != "little_text"]
    answer_update = {}
    page, results = _page(state), state.get("web_results", [])
    sources = [page.url, page.markdown, *(part for r in results for part in (r["url"], r["content"]))]
    links = safe_links(text, {_host_of(page.url), *(_host_of(r["url"]) for r in results)}, sources)
    if get_settings().defense_output:
        text, out_warnings = output_guard(text, links)
        warnings += out_warnings
        answer_update = {"answer": text}
    cites, invalid = extract_web_citations(text, state.get("web_results", []))
    if state.get("web_uses_page") and state.get("chunks"):  # page facts in the same answer: their citations too
        page_cites, _ = extract_citations(text, [ChunkRecord(**c) for c in state["chunks"]])
        cites = [*cites, *(asdict(c) for c in page_cites)]
        invalid = [i for i in invalid if not str(i).startswith("c")]
    if invalid:
        warnings.append({"type": "invalid_citations", "message": f"Ignored unknown citations: {invalid}"})
    memory = [AIMessage(strip_all_citations(text))]
    if state["route"] in ("web", "link"):  # the question itself wasn't stored by a page turn
        memory.insert(0, HumanMessage(state["question"]))
    return {
        **answer_update,
        "citations": cites,
        "links": links,
        "warnings": warnings,
        "messages": memory,
        "strategy": "web",
    }


async def remember(state: AgentState) -> dict:
    """Fold older turns into the summary once enough have piled up. Runs after the answer is complete; if the
    small model fails (e.g. its daily quota), nothing changes and it tries again after a later turn."""
    messages = state.get("messages", [])
    done = state.get("summarized", 0)
    if not get_settings().memory_summary_enabled or len(messages) - done <= SUMMARIZE_AFTER:
        return {}
    upto = len(messages) - KEEP_RECENT
    try:
        summary = await llm_helpers.summarize_history(state.get("memory_summary", ""), messages[done:upto])
    except Exception as e:
        log.warning("conversation summary failed (%s); keeping the turns as they are", type(e).__name__)
        return {}
    return {"memory_summary": summary, "summarized": upto}


def _after_route(state: AgentState) -> str:
    if state["route"] == "chitchat":
        return "direct_reply"
    return "plan_search" if state["route"] in ("web", "link") else "retrieve"


def _searches_by_itself(state: AgentState) -> bool:
    """Searching is automatic by default (shown step by step); the user can ask to approve each one first. Never by
    itself because a page didn't answer that could hardly be read: that's no sign that the answer isn't there."""
    unread = state["route"] not in ("web", "link") and bool(state.get("little_text"))
    return bool(state.get("web_auto", True)) and not unread


def _after_plan(state: AgentState) -> str:
    if state.get("web_decision") == "blocked":
        return "finalize_web"
    if _searches_by_itself(state):
        return "read_link" if state.get("web_kind") == "fetch_link" else "search_web"
    return "offer_search"


def _private(state: AgentState) -> bool:
    """A conversation between people (Teams, WhatsApp, an email thread…). A question about it holds private words
    (who, what, when), so it goes to a web search only when the question itself asks for one."""
    return _page(state).source_type == "chat"


def _after_finalize(state: AgentState) -> str:
    """The page didn't answer → offer a web search (only for questions about facts, when set up; never by itself for
    a private conversation)."""
    if (
        state["route"] == "page_qa"
        and not state.get("page_only")
        and not _private(state)
        and web_search_available()
        and _ABSTAIN.search(state.get("answer", ""))
    ):
        return "plan_search"
    return "remember"


def _after_offer(state: AgentState) -> str:
    if state.get("web_decision") != "approved":
        return END
    return "read_link" if state.get("web_kind") == "fetch_link" else "search_web"


def _after_search(state: AgentState) -> str:
    return "answer_web" if state.get("web_results") else "finalize_web"


def _after_retrieve(state: AgentState) -> str:
    return "vision_answer" if state["route"] == "visual" else "answer"


def _after_verify(state: AgentState) -> str:
    return "retrieve" if state.get("retry") else "finalize"


async def explore(state: AgentState, config: RunnableConfig) -> dict:
    """A repository only: when retrieval may have missed code the answer needs, the helper model can look it
    up with read-only tools (find_symbol, read_file, list_dir; at most a few rounds). What it reads becomes extra
    excerpts, cited and linked like the others. Skipped for summaries and when the symbol index already found the
    names the question asks about; any failure just leaves the excerpts as they were."""
    page = _page(state)
    if page.source_type == "chat":
        return await _chat_lookup(state, page)
    if (
        page.source_type != "repo"
        or not get_settings().code_tools_enabled
        or state.get("route") != "page_qa"
        or "+symbols" in (state.get("strategy") or "")
    ):
        return {}
    from langchain_core.messages import ToolMessage

    from app.code.tools import MAX_CALLS_PER_ROUND, MAX_ROUNDS, TOOLS, Explorer, describe_calls, explore_messages
    from app.repository import get_repository

    chunks = [ChunkRecord(**c) for c in state.get("chunks", [])]
    if len({c.chunk_no for c in chunks if c.chunk_no < page.n_chunks}) >= page.n_chunks:
        return {}  # a small repository: the excerpts already hold all of its code, there's nothing to look up
    explorer = Explorer(page, chunks)
    try:
        choice = llm_helpers.role_choice("helper")
        model = llm_helpers.chat_model_factory(choice, 2048).bind_tools(TOOLS)
        msgs = explore_messages(state["question"], chunks, await get_repository().page_text(page.id))
        tried: set[str] = set()
        for _ in range(MAX_ROUNDS):
            async with guarded(choice.provider):
                with ProviderTimer(choice.provider, "explore"):
                    ai = await model.ainvoke(msgs)
            calls = (getattr(ai, "tool_calls", None) or [])[:MAX_CALLS_PER_ROUND]
            if not calls:
                break
            signature = describe_calls(calls)
            if signature in tried:  # asking for the same thing again: it has what it can get
                break
            tried.add(signature)
            _status("Looking through the code…", "explore")
            log.info("explore: %s", signature)
            msgs.append(ai)
            before = len(explorer.found)
            for call in calls:
                result = await explorer.run(call.get("name", ""), call.get("args") or {})
                msgs.append(ToolMessage(result, tool_call_id=call.get("id") or "call"))
            if len(explorer.found) == before:  # a round that found nothing new: stop, don't spend more calls
                break
    except Exception as e:  # no tool calling with this model, a limit, an outage: answer from what was retrieved
        log.info("code exploration skipped (%s)", type(e).__name__)
    if not explorer.found:
        return {}
    budget = get_settings().context_budget_tokens
    used = sum(c.token_count for c in chunks)
    extra = []
    for c in explorer.found:  # within the budget, room made by dropping the least relevant retrieved excerpts
        while chunks and used + c.token_count > budget * 1.3:
            used -= chunks.pop().token_count
        extra.append(c)
        used += c.token_count
    return {"chunks": [asdict(c) for c in chunks + extra], "strategy": (state.get("strategy") or "") + "+explore"}


async def _chat_lookup(state: AgentState, page) -> dict:
    """A conversation: counts, one person's messages on a day, decisions, topics: the helper model picks
    up to three lookups (app/chat/lookup.py) whose results join the excerpts. Any failure: answer from the search."""
    if state.get("route") not in ("page_qa", "summarize"):
        return {}
    from app.chat.lookup import look_up

    chunks = [ChunkRecord(**c) for c in state.get("chunks", [])]
    try:
        _status("Checking the conversation's records…", "explore")
        extra, done = await look_up(state["question"], page, chunks)
    except Exception as e:  # no helper, a limit, an unparsable plan
        log.info("chat lookup skipped (%s)", type(e).__name__)
        return {}
    if not extra:
        return {}
    log.info("chat lookup: %s", "; ".join(done))
    budget = get_settings().context_budget_tokens
    used = sum(c.token_count for c in chunks)
    added = []
    for c in extra:  # within the budget: the least relevant searched excerpts make room
        while chunks and used + c.token_count > budget * 1.3:
            used -= chunks.pop().token_count
        added.append(c)
        used += c.token_count
    return {"chunks": [asdict(c) for c in chunks + added], "strategy": (state.get("strategy") or "") + "+records"}


def build_graph(checkpointer: Any):
    g = StateGraph(AgentState)
    g.add_node("guard", guard)
    g.add_node("route", route)
    g.add_node("retrieve", retrieve)
    g.add_node("explore", explore)
    g.add_node("answer", answer)
    g.add_node("verify", verify)
    g.add_node("vision_answer", vision_answer)
    g.add_node("direct_reply", direct_reply)
    g.add_node("finalize", finalize)
    g.add_node("plan_search", plan_search)
    g.add_node("offer_search", offer_search)
    g.add_node("search_web", search_web)
    g.add_node("read_link", read_link)
    g.add_node("answer_web", answer_web)
    g.add_node("verify_web", verify_web)
    g.add_node("finalize_web", finalize_web)
    g.add_node("remember", remember)
    g.add_edge(START, "guard")
    g.add_edge("guard", "route")
    g.add_conditional_edges(
        "route", _after_route, {"direct_reply": "direct_reply", "retrieve": "retrieve", "plan_search": "plan_search"}
    )
    g.add_conditional_edges("retrieve", _after_retrieve, {"answer": "explore", "vision_answer": "vision_answer"})
    g.add_edge("explore", "answer")
    g.add_edge("vision_answer", "finalize")
    g.add_edge("answer", "verify")
    g.add_conditional_edges("verify", _after_verify, {"retrieve": "retrieve", "finalize": "finalize"})
    g.add_edge("direct_reply", "finalize")
    g.add_conditional_edges("finalize", _after_finalize, {"plan_search": "plan_search", "remember": "remember"})
    g.add_conditional_edges(
        "plan_search",
        _after_plan,
        {
            "offer_search": "offer_search",
            "search_web": "search_web",
            "read_link": "read_link",
            "finalize_web": "finalize_web",
        },
    )
    g.add_conditional_edges(
        "offer_search", _after_offer, {"search_web": "search_web", "read_link": "read_link", END: END}
    )
    g.add_conditional_edges("search_web", _after_search, {"answer_web": "answer_web", "finalize_web": "finalize_web"})
    g.add_conditional_edges("read_link", _after_search, {"answer_web": "answer_web", "finalize_web": "finalize_web"})
    g.add_edge("answer_web", "verify_web")
    g.add_edge("verify_web", "finalize_web")
    g.add_edge("finalize_web", "remember")
    g.add_edge("remember", END)
    return g.compile(checkpointer=checkpointer)


_graph = None


def init_graph(checkpointer: Any) -> None:
    global _graph
    _graph = build_graph(checkpointer)


def get_graph():
    if _graph is None:
        raise RuntimeError("Agent graph is not initialized")
    return _graph
