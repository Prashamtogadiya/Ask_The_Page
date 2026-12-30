"""The real backend app with fake models, for the extension's end-to-end test (extension/e2e).

    uv run python scripts/e2e_server.py          # http://127.0.0.1:8787, token "e2e-test-token-0123456789"

Everything above the model calls is real: the API, SSE streaming, the LangGraph agent, chunking, retrieval,
citations and guards. What's fake: the models (a fixed, cited answer; bag-of-words embeddings) and the database
(in memory). No network, no API keys, no quota. Never use it as a real backend: it answers every question the same.

Bring-your-own-keys: key checks are faked (a key starting "e2e-good" works, "e2e-bad" is rejected), an answer made
with a key sent by the panel says so ("Your OpenRouter model says: …"), and POST /e2e/installation {"answer": false}
takes this server's own answer key away, so the panel's first-run setup shows (tests only).

    uv run python scripts/e2e_server.py --hosted  # AskThePage Cloud on http://127.0.0.1:8789: Google sign-in faked
                                                  # ("good:<sub>:<nonce>"), 2 free questions a day
"""

import hashlib
import math
import re
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import uvicorn
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage
from pydantic import SecretStr

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app.agent.llm as llm  # noqa: E402
import app.api.keys as keys_api  # noqa: E402
import app.security.scanner as scanner  # noqa: E402
from app.agent.graph import init_graph  # noqa: E402
from app.agent.providers import PROVIDER_NAMES  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.credentials import current  # noqa: E402
from app.ingestion.embed import set_embedder  # noqa: E402
from app.main import create_app  # noqa: E402
from app.repository import InMemoryRepository, set_repository  # noqa: E402

HOST, PORT = "127.0.0.1", 8787
HOSTED_PORT = 8789
TOKEN = "e2e-test-token-0123456789"
ANSWER = "The Pro plan costs $12 per month [c0]."


class BagOfWordsEmbedder:
    """Deterministic vectors: texts sharing words get similar vectors (enough for retrieval to work)."""

    model_name, dim = "fake-bow", 256

    def _vec(self, text: str) -> list[float]:
        v = [0.0] * self.dim
        for w in re.findall(r"[a-z0-9]+", text.lower()):
            v[int(hashlib.md5(w.encode()).hexdigest(), 16) % self.dim] += 1.0
        n = math.sqrt(sum(x * x for x in v)) or 1.0
        return [x / n for x in v]

    async def embed_documents(self, texts, progress=None):
        return [self._vec(t) for t in texts]

    async def embed_query(self, text, code=False):
        return self._vec(text)


class FakeVisionModel(GenericFakeChatModel):
    """Answers only when real images reached it (1–3 JPEG data URLs of some size in the question's message), and
    says how many: "Looking at 2 image(s), …"."""

    def _check(self, messages) -> None:
        parts = messages[-1].content if isinstance(messages[-1].content, list) else []
        images = [p["image_url"]["url"] for p in parts if isinstance(p, dict) and p.get("type") == "image_url"]
        ok = all(i.startswith("data:image/jpeg;base64,") and len(i) > 2000 for i in images)
        if not 1 <= len(images) <= 3 or not ok:
            raise ValueError("no prepared images reached the vision model")
        answer = f"Looking at {len(images)} image(s), the Pro plan costs $12 per month [c0]."
        self.messages = iter([AIMessage(content=answer)])

    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        self._check(messages)
        yield from super()._stream(messages, stop=stop, run_manager=run_manager, **kwargs)

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        self._check(messages)
        return super()._generate(messages, stop=stop, run_manager=run_manager, **kwargs)


LIMITED: set[str] = set()  # providers whose (user-key) models answer with a rate limit: POST /e2e/limit


class RateLimitedModel(GenericFakeChatModel):
    """A model whose provider says "rate limit" (429, try again in 30 s), as Groq's free tier does."""

    provider: str = "groq"

    def _error(self):
        from app.agent.providers import ProviderError

        return ProviderError(self.provider, "rate_limit", 429, 30.0)

    def _generate(self, *a, **k):
        raise self._error()

    async def _agenerate(self, *a, **k):
        raise self._error()

    def _stream(self, *a, **k):
        raise self._error()

    async def _astream(self, *a, **k):
        raise self._error()
        yield  # an async generator


def fake_chat(choice=None, *_a):
    model = getattr(choice, "model", choice)  # the factory gets a ModelChoice (provider + model)
    if model == get_settings().vision_model:
        return FakeVisionModel(messages=iter([]))
    provider = getattr(choice, "provider", None)
    if provider in LIMITED and current().from_request(provider):
        return RateLimitedModel(messages=iter([]), provider=provider)
    if provider and current().from_request(provider):  # the panel sent the user's own key for this provider
        text = f"Your {PROVIDER_NAMES[provider]} model says: {ANSWER}"
        return GenericFakeChatModel(messages=iter([AIMessage(content=text)]))
    return GenericFakeChatModel(messages=iter([AIMessage(content=ANSWER)]))


def fake_key_check(provider: str):
    async def check(_client, key: str):
        status = 200 if key.startswith("e2e-good") else 401
        r = httpx.Response(status, json={}, request=httpx.Request("GET", f"https://{provider}.invalid"))
        info = keys_api.ModelInfo
        models = [info(id="e2e-model-a", free=True), info(id="e2e-model-b")] if status == 200 else []
        return r, models, {}

    return check


async def page_qa(question, history):
    return "page_qa"


async def same_question(question, history):
    return question


async def supported(question, answer, context_text):
    return llm.Verdict(verdict="supported", unsupported_claims=[])


async def no_scanner(texts, waiting=False):
    return None


async def fake_session_facts(title, lines, known_topics=None):
    """The graph's per-session reading, without a model: a topic per message about dinner or the budget."""
    from app.graph.extract import SessionFacts, TopicOut

    nos = [int(line.split(" ", 1)[0][1:]) for line in lines if "dinner" in line.lower() or "message" in line.lower()]
    return SessionFacts(summary="A chat.", topics=[TopicOut(name="Plans", messages=nos)] if nos else [])


def configure() -> None:
    from langgraph.checkpoint.memory import InMemorySaver

    import app.graph.build as graph_build
    from app.graph.memory_store import MemoryGraph
    from app.graph.store import set_graph_store

    set_graph_store(MemoryGraph())  # chats get a graph (in memory), built by the e2e worker
    graph_build.extract_session = fake_session_facts

    s = get_settings()
    s.api_token = SecretStr(TOKEN)
    s.extension_origin = None  # any chrome-extension:// origin (the test build's ID)
    for off in ("tracing_enabled", "rerank_enabled", "fallback_enabled", "web_search_enabled", "defense_guard"):
        setattr(s, off, False)
    # fake installation keys: nothing reaches a provider (every model and the embedder are faked), but roles need
    # a key to be "usable", and this server must not depend on (or use) a real backend/.env
    for attr in ("groq_api_key", "google_api_key", "jina_api_key", "tavily_api_key"):
        setattr(s, attr, SecretStr(f"e2e-{attr.replace('_', '-')}-0000"))
    set_repository(InMemoryRepository())
    set_embedder(BagOfWordsEmbedder())
    init_graph(InMemorySaver())
    llm.chat_model_factory = fake_chat
    llm.classify_route = page_qa
    llm.rewrite_query = same_question
    llm.verify_answer = supported
    scanner.scan_impl = no_scanner
    for provider in keys_api.CHECKS:
        keys_api.CHECKS[provider] = fake_key_check(provider)


def add_test_routes(app) -> None:
    """POST /e2e/installation {"answer": bool}: give or take this server's own answer key (Groq)."""

    @app.post("/e2e/limit")
    async def limit(body: dict) -> dict:
        """{"provider": "groq", "on": true}: that provider's models (with the user's key) answer with a rate limit."""
        (LIMITED.add if body.get("on", True) else LIMITED.discard)(body["provider"])
        return {"limited": sorted(LIMITED)}

    @app.post("/e2e/installation")
    async def installation(body: dict) -> dict:
        s = get_settings()
        s.groq_api_key = SecretStr("e2e-groq-api-key-0000") if body.get("answer", True) else None
        keys_api._cache.clear()
        return {"answer": s.groq_api_key is not None}


def configure_hosted() -> None:
    """The hosted backend: sessions, free daily questions, users apart. Google's verification is faked."""
    import app.auth as auth

    s = get_settings()
    s.deployment = "hosted"
    s.session_secret = SecretStr("e2e-session-secret-" + "x" * 32)
    s.google_client_ids = "e2e-client.apps.googleusercontent.com"
    s.free_questions_per_day = 2
    s.answer_cache_enabled = False

    def fake_google(token: str) -> dict:
        kind, _, rest = token.partition(":")
        sub, _, nonce = rest.partition(":")
        if kind != "good":
            raise ValueError("bad signature")
        return {"iss": "https://accounts.google.com", "aud": s.google_client_ids, "sub": sub, "nonce": nonce}

    auth.google_verifier = fake_google


@asynccontextmanager
async def e2e_lifespan(_app):
    """No database here, but background jobs (repository indexing) still run: in memory, one worker."""
    from app.jobs import MemoryJobStore, Worker, set_store

    store = MemoryJobStore()
    set_store(store)
    worker = Worker(store, concurrency=1, poll_s=0.2)
    worker.start()
    try:
        yield
    finally:
        await worker.stop()


def main() -> None:
    hosted = "--hosted" in sys.argv
    configure()
    if hosted:
        configure_hosted()
    app = create_app(with_db=False)
    app.router.lifespan_context = e2e_lifespan
    add_test_routes(app)
    uvicorn.run(app, host=HOST, port=HOSTED_PORT if hosted else PORT, log_level="warning")


if __name__ == "__main__":
    main()
