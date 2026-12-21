import pytest
from fastapi.testclient import TestClient
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage

import app.agent.llm as llm_module
from app.config import get_settings
from app.main import app


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


@pytest.fixture
def auth() -> dict[str, str]:
    return {"X-API-Token": get_settings().api_token.get_secret_value()}


@pytest.fixture
def fake_llm(monkeypatch):
    """Replace Groq with a fake model that streams a fixed answer word by word (no API calls)."""
    calls: list = []

    def factory(model=None):
        fake = GenericFakeChatModel(messages=iter([AIMessage(content="The answer is 42.")]))
        orig = fake.astream

        async def spy(messages, *a, **kw):
            calls.append(messages)
            async for c in orig(messages, *a, **kw):
                yield c

        object.__setattr__(fake, "astream", spy)
        return fake

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    return calls
