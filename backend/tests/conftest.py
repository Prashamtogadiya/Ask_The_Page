"""Test fixtures: no network, no database, no API quota.

- app without the Postgres lifespan + InMemoryRepository
- FakeEmbedder: deterministic bag-of-words hashing vectors (similar words → similar vectors)
- fake_llm: replaces Groq with a model that streams a fixed answer
"""

import hashlib
import math
import re

import pytest
from fastapi.testclient import TestClient
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage

import app.agent.llm as llm_module
from app.config import get_settings
from app.ingestion.embed import set_embedder
from app.main import create_app
from app.repository import InMemoryRepository, set_repository


class FakeEmbedder:
    model_name, dim = "fake-bow", 256

    def _vec(self, text: str) -> list[float]:
        v = [0.0] * self.dim
        for w in re.findall(r"[a-z0-9]+", text.lower()):
            v[int(hashlib.md5(w.encode()).hexdigest(), 16) % self.dim] += 1.0
        n = math.sqrt(sum(x * x for x in v)) or 1.0
        return [x / n for x in v]

    async def embed_documents(self, texts, progress=None):
        self.doc_calls = getattr(self, "doc_calls", 0) + 1
        if getattr(self, "delay", 0):
            import asyncio

            await asyncio.sleep(self.delay)
        return [self._vec(t) for t in texts]

    async def embed_query(self, text, code=False):
        return self._vec(text)


class SmallModelFakes:
    """Controls the small-model helpers (router / rewrite / verifier) and records calls."""

    def __init__(self):
        self.route = "page_qa"
        self.verdicts = ["supported"]  # consumed one per verify call; last one repeats
        self.calls: list[tuple[str, str]] = []
        self.summary_error: Exception | None = None
        self.web_plan = None  # set a WebPlan to control the planned searches

    async def classify_route(self, question, history):
        self.calls.append(("route", question))
        return self.route

    async def rewrite_query(self, question, history):
        self.calls.append(("rewrite", question))
        return f"standalone: {question}"

    async def summarize_history(self, previous, turns):
        self.calls.append(("summarize", str(len(turns))))
        if self.summary_error:
            raise self.summary_error
        return f"summary of {len(turns)} turns" + (f" after: {previous}" if previous else "")

    async def plan_web_search(self, question, history, today, page_title):
        from app.agent.graph import _WEB, web_query_from
        from app.agent.llm import WebPlan

        self.calls.append(("plan_web", question))
        if self.web_plan is not None:
            return self.web_plan
        # like the old path: "search the web for X" → X; otherwise the question as it is
        query = web_query_from(question) if _WEB.search(question) else question
        return WebPlan(queries=[query or question], uses_page=False)

    async def verify_answer(self, question, answer, context_text):
        from app.agent.llm import Verdict

        self.calls.append(("verify", question))
        v = self.verdicts.pop(0) if len(self.verdicts) > 1 else self.verdicts[0]
        return Verdict(verdict=v, unsupported_claims=[] if v == "supported" else ["claim"])


@pytest.fixture(autouse=True)
def isolated_backend(monkeypatch):
    from langgraph.checkpoint.memory import InMemorySaver

    from app.agent.graph import init_graph

    repo, emb = InMemoryRepository(), FakeEmbedder()
    set_repository(repo)
    set_embedder(emb)
    init_graph(InMemorySaver())  # conversation memory in memory for tests
    monkeypatch.setattr(get_settings(), "tracing_enabled", False)  # never send test traces to Langfuse
    monkeypatch.setattr(get_settings(), "rerank_enabled", False)  # never call Jina from tests
    monkeypatch.setattr(get_settings(), "fallback_enabled", False)  # never call Gemini from tests
    monkeypatch.setattr(get_settings(), "web_search_enabled", False)  # opt in per test (tests/test_web.py)
    monkeypatch.setattr(get_settings(), "defense_guard", False)  # opt in per test (tests/test_security.py)
    monkeypatch.setattr(get_settings(), "defense_output", False)
    import app.security.scanner as scanner_module

    async def scanner_unavailable(texts, waiting=False):
        return None  # never call Gemini from tests; tests that need the scanner fake it

    monkeypatch.setattr(scanner_module, "scan_impl", scanner_unavailable)
    import app.agent.graph as graph_module

    monkeypatch.setattr(graph_module, "_skip_until", {})  # no rate-limit memory between tests
    from app.resilience import reset_all

    reset_all()  # no circuit-breaker memory between tests
    from app.jobs import MemoryJobStore, set_store

    set_store(MemoryJobStore())  # background jobs in memory (no worker runs unless a test starts one)
    # Hermetic keys: every provider has a fake installation key, so tests never depend on (or use) backend/.env.
    # Nothing reaches a provider: models, embedder, scanner, reranker and search are all faked.
    from pydantic import SecretStr

    for attr in ("groq_api_key", "google_api_key", "jina_api_key", "tavily_api_key"):
        monkeypatch.setattr(get_settings(), attr, SecretStr(f"test-{attr.replace('_', '-')}-0000"))
    for attr in ("openai_api_key", "anthropic_api_key", "openrouter_api_key"):
        monkeypatch.setattr(get_settings(), attr, None, raising=False)
    yield repo, emb
    set_repository(None)
    set_embedder(None)


@pytest.fixture(autouse=True)
def small_model(monkeypatch):
    fakes = SmallModelFakes()
    monkeypatch.setattr(llm_module, "classify_route", fakes.classify_route)
    monkeypatch.setattr(llm_module, "rewrite_query", fakes.rewrite_query)
    monkeypatch.setattr(llm_module, "verify_answer", fakes.verify_answer)
    monkeypatch.setattr(llm_module, "summarize_history", fakes.summarize_history)
    monkeypatch.setattr(llm_module, "plan_web_search", fakes.plan_web_search)
    return fakes


@pytest.fixture
def client() -> TestClient:
    return TestClient(create_app(with_db=False))


@pytest.fixture
def auth() -> dict[str, str]:
    return {"X-API-Token": get_settings().api_token.get_secret_value()}


@pytest.fixture
def fake_llm(monkeypatch):
    """Groq replaced by a fake model; set fake_llm.answer before calling. Records prompts sent."""

    class Spy(list):
        answer = "The answer is 42 [c0]."
        answers: list[str] = []  # optional: one answer per call (for retries / multi-turn)

    calls = Spy()

    def factory(model=None, *_a):
        text = calls.answers.pop(0) if calls.answers else calls.answer
        fake = GenericFakeChatModel(messages=iter([AIMessage(content=text)]))
        orig = fake.astream

        async def spy(messages, *a, **kw):
            calls.append(messages)
            async for c in orig(messages, *a, **kw):
                yield c

        object.__setattr__(fake, "astream", spy)
        return fake

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    return calls
