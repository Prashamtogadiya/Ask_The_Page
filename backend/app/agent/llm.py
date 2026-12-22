"""Model factory + small-model helpers (router, follow-up rewrite, answer verifier).

All model IDs come from settings. Tests swap `chat_model_factory` and the helper functions.
The small model (gpt-oss-20b) has its own Groq quota (100 requests/day), so helpers are only
called when rules can't decide.
"""

import logging
from collections.abc import Callable
from typing import Literal

from langchain_core.exceptions import OutputParserException
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import BaseMessage, HumanMessage, SystemMessage
from langchain_groq import ChatGroq
from pydantic import BaseModel, Field

from app.config import get_settings

log = logging.getLogger("askthepage.llm")


def _groq_chat(model: str | None = None, max_tokens: int | None = None) -> BaseChatModel:
    s = get_settings()
    return ChatGroq(
        model=model or s.answer_model,
        api_key=s.groq_api_key.get_secret_value() if s.groq_api_key else None,
        reasoning_effort="low",  # reasoning tokens count toward the 8K tokens/minute budget
        max_tokens=max_tokens or s.max_output_tokens,
        max_retries=0,  # 429s are handled by the caller, which tells the user it is waiting
        timeout=60,
    )


# Swappable for tests: app.agent.llm.chat_model_factory = lambda model=None: FakeModel(...)
chat_model_factory: Callable[..., BaseChatModel] = _groq_chat


def get_chat_model(model: str | None = None) -> BaseChatModel:
    return chat_model_factory(model)


def _small() -> BaseChatModel:
    # Hidden reasoning tokens count toward max_tokens; with ~3K tokens of excerpts the verifier's JSON
    # was sometimes cut off at 1,000 (OutputParserException, seen week 3). 2,048 fits Groq's 8K/min.
    return _groq_chat(get_settings().small_model, max_tokens=2048)


async def _structured(schema: type[BaseModel], messages: list[BaseMessage]):
    """Structured output from the small model, retried once if the JSON can't be parsed."""
    llm = _small().with_structured_output(schema, method="json_schema")
    try:
        return await llm.ainvoke(messages)
    except OutputParserException as e:
        log.warning("structured output unparsable (%s); retrying once", str(e)[:120])
        return await llm.ainvoke(messages)


def _history_text(history: list[BaseMessage], max_chars: int = 1500) -> str:
    lines = [f"{'User' if m.type == 'human' else 'Assistant'}: {m.content}" for m in history[-4:]]
    return "\n".join(lines)[-max_chars:]


# ---------------------------------------------------------------- router
class RouteDecision(BaseModel):
    route: Literal["page_qa", "summarize", "chitchat"] = Field(
        description="page_qa: a question about the page's content (including follow-ups and 'explain again'); "
        "summarize: wants an overview/summary/key points of the page; "
        "chitchat: greeting, thanks, small talk, or a question about the conversation/assistant itself "
        "that needs no page content (e.g. 'should I move to the next page?')."
    )


async def classify_route(question: str, history: list[BaseMessage]) -> str:
    msgs = [
        SystemMessage("Classify the user's latest message in a chat about a web page."),
        HumanMessage(f"Conversation so far:\n{_history_text(history) or '(none)'}\n\nLatest message: {question}"),
    ]
    return (await _structured(RouteDecision, msgs)).route


# ---------------------------------------------------------------- follow-up rewrite
class Rewrite(BaseModel):
    query: str = Field(description="A standalone search query that captures what the user is asking now.")


async def rewrite_query(question: str, history: list[BaseMessage]) -> str:
    msgs = [
        SystemMessage(
            "Rewrite the user's latest message as a standalone search query for finding the relevant part of the "
            "page, using the conversation to resolve references like 'it', 'that', 'again'. Keep the user's intent; "
            "do not answer the question."
        ),
        HumanMessage(f"Conversation:\n{_history_text(history)}\n\nLatest message: {question}"),
    ]
    return (await _structured(Rewrite, msgs)).query.strip() or question


# ---------------------------------------------------------------- verifier
class Verdict(BaseModel):
    verdict: Literal["supported", "partial", "unsupported"] = Field(
        description="supported: every factual claim is backed by the excerpts; partial: some claims are not; "
        "unsupported: the main claims are not backed or contradict the excerpts."
    )
    unsupported_claims: list[str] = Field(default_factory=list, description="Claims not backed by the excerpts.")


async def verify_answer(question: str, answer: str, context_text: str) -> Verdict:
    msgs = [
        SystemMessage(
            "You check whether an answer is supported by page excerpts. Judge ONLY against the excerpts, not your "
            "own knowledge. Citation markers like [c3] refer to excerpt ids. Saying the page doesn't contain "
            "something is supported if the excerpts indeed don't contain it."
        ),
        HumanMessage(f"<excerpts>\n{context_text}\n</excerpts>\n\nQuestion: {question}\n\nAnswer to check:\n{answer}"),
    ]
    return await _structured(Verdict, msgs)
