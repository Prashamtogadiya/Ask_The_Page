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

    async def embed_query(self, text):
        return self._vec(text)


@pytest.fixture(autouse=True)
def isolated_backend():
    repo, emb = InMemoryRepository(), FakeEmbedder()
    set_repository(repo)
    set_embedder(emb)
    yield repo, emb
    set_repository(None)
    set_embedder(None)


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

    calls = Spy()

    def factory(model=None):
        fake = GenericFakeChatModel(messages=iter([AIMessage(content=calls.answer)]))
        orig = fake.astream

        async def spy(messages, *a, **kw):
            calls.append(messages)
            async for c in orig(messages, *a, **kw):
                yield c

        object.__setattr__(fake, "astream", spy)
        return fake

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    return calls
