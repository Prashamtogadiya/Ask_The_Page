"""Model factory. All model IDs come from settings; tests swap the factory for a fake model."""

from collections.abc import Callable

from langchain_core.language_models import BaseChatModel
from langchain_groq import ChatGroq

from app.config import get_settings


def _groq_chat(model: str | None = None) -> BaseChatModel:
    s = get_settings()
    return ChatGroq(
        model=model or s.answer_model,
        api_key=s.groq_api_key.get_secret_value() if s.groq_api_key else None,
        reasoning_effort="low",  # reasoning tokens count toward the 8K tokens/minute budget
        max_tokens=s.max_output_tokens,
        max_retries=0,  # 429s are handled by the caller, which tells the user it is waiting
        timeout=60,
    )


# Swappable for tests: app.agent.llm.chat_model_factory = lambda model=None: FakeModel(...)
chat_model_factory: Callable[..., BaseChatModel] = _groq_chat


def get_chat_model(model: str | None = None) -> BaseChatModel:
    return chat_model_factory(model)
