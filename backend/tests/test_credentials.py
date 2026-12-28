"""Bring-your-own-keys (PROJECT_PLAN.md §24.2): the user's keys and model choices arrive in headers, are used for
that request only, and never end up stored or logged. Provider errors are read the same way for every provider."""

import asyncio
import logging

import httpx
import pytest
from langchain_core.language_models import GenericFakeChatModel
from langchain_core.messages import AIMessage

import app.agent.llm as llm_module
from app.agent.graph import get_graph
from app.agent.providers import ProviderError, classify
from app.credentials import (
    HEADER_NAMES,
    Credentials,
    CredentialsError,
    ModelChoice,
    current,
    parse_headers,
    use,
)
from tests.test_api import SMALL, big_page, parse_sse

PLANTED = "sk-proj-PLANTEDkey0123456789abcdefABCDEF"  # must never show up anywhere it could be kept
OPENAI = {"X-Provider-Key-Openai": PLANTED, "X-Model-Answer": "openai:gpt-6-luna"}


def ingest(client, auth, page=SMALL, headers=None):
    return client.post("/v1/pages/ingest", json=page, headers={**auth, **(headers or {})}).json()["page_id"]


def chat(client, auth, page_id, q, headers=None, thread_id=None):
    body = {"page_id": page_id, "question": q, **({"thread_id": thread_id} if thread_id else {})}
    return parse_sse(client.post("/v1/chat", json=body, headers={**auth, **(headers or {})}).text)


# ---------------------------------------------------------------- headers
def test_headers_are_read_case_insensitively():
    c = parse_headers(
        {
            "x-provider-key-groq": "gsk_abcdefgh12345678",
            "X-PROVIDER-KEY-OPENROUTER": "sk-or-v1-" + "a" * 64,
            "X-Model-Answer": "openrouter:z-ai/glm-5.3:free",  # ":" inside the model id is fine
            "X-Model-Embed": "jina:jina-embeddings-v5-text-nano",
            "X-Provider-Key-Tavily": "  ",  # empty means "no key"
            "Content-Type": "application/json",
        }
    )
    assert sorted(c.keys) == ["groq", "openrouter"]
    assert c.models["answer"] == ModelChoice("openrouter", "z-ai/glm-5.3:free")
    assert c.models["embed"] == ModelChoice("jina", "jina-embeddings-v5-text-nano")
    assert c.from_request("groq") and not c.from_request("tavily")


@pytest.mark.parametrize(
    "headers",
    [
        {"X-Provider-Key-Mistral": "abcdefgh12345678"},  # unknown provider
        {"X-Provider-Key-Groq": "gsk_has spaces inside"},  # pasted with junk
        {"X-Provider-Key-Groq": "gsk_\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9"},
        {"X-Provider-Key-Groq": "short"},
        {"X-Provider-Key-Groq": "g" * 600},
        {"X-Model-Answer": "gpt-6-luna"},  # no provider
        {"X-Model-Answer": "openai:"},
        {"X-Model-Embed": "groq:openai/gpt-oss-20b"},  # Groq has no embeddings
        {"X-Model-Rerank": "openai:gpt-6-luna"},
        {"X-Model-Answer": "openai:gpt 6"},
        {"X-Model-Guard": "groq:x"},  # unknown role
    ],
)
def test_malformed_headers_are_refused_without_echoing_the_key(headers):
    with pytest.raises(CredentialsError) as e:
        parse_headers(headers)
    for v in headers.values():
        if len(v) > 12:
            assert v not in str(e.value)


def test_a_malformed_key_header_is_a_400_the_panel_can_read(client, auth):
    r = client.post("/v1/pages/ingest", json=SMALL, headers={**auth, "X-Provider-Key-Groq": "gsk_bad key!"})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "bad_credentials"
    assert "gsk_bad" not in r.text


def test_cors_lets_the_extension_send_key_and_model_headers(client):
    from app.config import get_settings

    origin = get_settings().extension_origin or "chrome-extension://" + "a" * 32
    r = client.options(
        "/v1/chat",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-provider-key-anthropic,x-model-helper,x-api-token,content-type",
        },
    )
    assert r.status_code == 200
    allowed = r.headers["access-control-allow-headers"].lower()
    assert "x-provider-key-anthropic" in allowed and "x-model-helper" in allowed
    assert "x-answer-mode" in allowed  # Auto, from the model picker
    assert len(HEADER_NAMES) == 15  # 7 provider keys, 7 roles, the answer mode


def test_repr_and_fingerprint_never_show_the_key():
    c = Credentials(keys={"openai": __import__("pydantic").SecretStr(PLANTED)})
    assert PLANTED not in repr(c) and PLANTED not in str(c)
    fp = c.fingerprint("openai")
    assert len(fp) == 12 and fp not in PLANTED
    other = Credentials(keys={"openai": __import__("pydantic").SecretStr(PLANTED + "x")})
    assert other.fingerprint("openai") != fp


def test_request_keys_win_and_installation_keys_are_the_default():
    from pydantic import SecretStr

    assert current().key("groq") == "test-groq-api-key-0000"  # conftest's installation key (backend/.env)
    assert current().key("openai") is None
    with use(Credentials(keys={"groq": SecretStr("gsk_mine12345678")})):
        assert current().key("groq") == "gsk_mine12345678"
        assert current().model("answer") == ModelChoice("groq", "openai/gpt-oss-120b")  # installation default
    assert current().key("groq") == "test-groq-api-key-0000"


# ---------------------------------------------------------------- the key reaches the model, and nothing else
def _recording_factory(monkeypatch, answer="From your model [c0]."):
    seen: list[tuple[ModelChoice, str | None]] = []

    def factory(choice, *_a):
        seen.append((choice, current().key(choice.provider)))
        return GenericFakeChatModel(messages=iter([AIMessage(content=answer)]))

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    return seen


def test_the_users_key_and_model_answer_the_question(client, auth, monkeypatch):
    seen = _recording_factory(monkeypatch)
    pid = ingest(client, auth)
    events = chat(client, auth, pid, "What does Pro cost?", OPENAI)
    done = dict(events)["done"]
    assert done["model"] == "gpt-6-luna"
    assert seen == [(ModelChoice("openai", "gpt-6-luna"), PLANTED)]


def test_a_planted_key_is_never_stored_or_logged(client, auth, monkeypatch, isolated_backend, caplog):
    repo, _ = isolated_backend
    _recording_factory(monkeypatch)
    caplog.set_level(logging.DEBUG)
    pid = ingest(client, auth, headers=OPENAI)
    events = chat(client, auth, pid, "What does Pro cost?", OPENAI)
    thread = dict(events)["done"]["thread_id"]
    chat(client, auth, pid, "and the requirements?", OPENAI, thread_id=thread)
    # the conversation checkpoint (state, metadata and every saved version)
    saver = get_graph().checkpointer
    stored = repr(saver.storage) + repr(dict(saver.writes)) + repr(getattr(saver, "blobs", {}))
    assert "PLANTED" not in stored and PLANTED not in stored
    history = asyncio.run(_history(thread))
    assert all(PLANTED not in repr(s.values) + repr(s.metadata) + repr(s.config) for s in history)
    # the database: pages, chunks, usage rows, answer cache
    assert PLANTED not in repr(repo.pages) + repr(repo.chunks) + repr(repo.usage)
    assert PLANTED not in repr(getattr(repo, "answers", {}))
    # the logs
    assert PLANTED not in caplog.text


async def _history(thread_id):
    return [s async for s in get_graph().aget_state_history({"configurable": {"thread_id": thread_id}})]


def test_a_chosen_model_without_a_key_says_which_key_to_add(client, auth):
    pid = ingest(client, auth)
    events = chat(client, auth, pid, "What does Pro cost?", {"X-Model-Answer": "anthropic:claude-haiku-5-5"})
    err = dict(events)["error"]
    assert err["code"] == "missing_key" and err["provider"] == "anthropic" and err["role"] == "answer"
    assert "Anthropic" in err["message"]


def _openai_error(status: int, body: str, retry_after: str | None = None):
    import openai

    headers = {"retry-after": retry_after} if retry_after else {}
    resp = httpx.Response(status, headers=headers, text=body, request=httpx.Request("POST", "https://api.openai.com"))
    cls = {401: openai.AuthenticationError, 429: openai.RateLimitError}.get(status, openai.APIStatusError)
    return cls(body, response=resp, body={"error": {"message": body}})


def test_a_rejected_user_key_is_reported_as_such(client, auth, monkeypatch):
    class Rejecting:
        async def astream(self, *_a, **_k):
            raise _openai_error(401, "Incorrect API key provided: sk-proj-****CDEF")
            yield

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda choice=None, *a: Rejecting())
    pid = ingest(client, auth)
    err = dict(chat(client, auth, pid, "What does Pro cost?", OPENAI))["error"]
    assert err["code"] == "key_invalid" and err["provider"] == "openai"
    assert "rejected" in err["message"] and "****" not in err["message"]  # never the provider's own text


def test_a_rate_limited_user_model_falls_back_to_the_users_backup(client, auth, monkeypatch):
    class Limited:
        async def astream(self, *_a, **_k):
            raise _openai_error(429, "Rate limit reached for gpt-6-luna", retry_after="900")
            yield

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda choice=None, *a: Limited())
    backups: list[ModelChoice] = []

    def backup(choice, *_a):
        backups.append(choice)
        return GenericFakeChatModel(messages=iter([AIMessage(content="From the backup [c0].")]))

    monkeypatch.setattr(llm_module, "fallback_model_factory", backup)
    pid = ingest(client, auth)
    events = chat(client, auth, pid, "What does Pro cost?", {**OPENAI, "X-Model-Fallback": "groq:openai/gpt-oss-20b"})
    assert dict(events)["done"]["model"] == "openai/gpt-oss-20b"
    assert dict(events)["done"]["backup"] is True  # the panel says the backup answered, and why
    assert backups == [ModelChoice("groq", "openai/gpt-oss-20b")]
    assert any("OpenAI's limit is reached, so Groq is answering" in d["message"] for n, d in events if n == "status")


def test_no_credit_is_not_mistaken_for_a_rate_limit(client, auth, monkeypatch):
    class Broke:
        async def astream(self, *_a, **_k):
            raise _openai_error(429, "You exceeded your current quota. code: insufficient_quota")
            yield

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda choice=None, *a: Broke())
    pid = ingest(client, auth)
    err = dict(chat(client, auth, pid, "What does Pro cost?", OPENAI))["error"]
    assert err["code"] == "no_credit" and err["provider"] == "openai"


# ---------------------------------------------------------------- reading errors
def test_errors_of_every_sdk_are_read_the_same_way():
    import anthropic
    import groq
    from google.genai import errors as gerrors

    req = httpx.Request("POST", "https://x")

    def resp(status, retry=None):
        return httpx.Response(status, headers={"retry-after": retry} if retry else {}, request=req)

    g = classify(groq.RateLimitError("limit", response=resp(429, "12"), body=None), "groq")
    assert (g.kind, g.retry_after) == ("rate_limit", 12.0)
    assert classify(groq.APIStatusError("Request too large", response=resp(413), body=None), "groq").kind == (
        "too_large"
    )
    a = anthropic.APIStatusError("overloaded", response=resp(529), body=None)
    assert classify(a, "anthropic").kind == "unavailable"
    assert classify(anthropic.APIStatusError("x", response=resp(402), body=None), "anthropic").kind == "billing"
    bad_key = gerrors.ClientError(400, {"error": {"message": "API key not valid. Please pass a valid API key."}})
    assert classify(bad_key, "gemini").kind == "auth"
    # Gemini's ordinary rate-limit message mentions billing: still a rate limit, with its retry delay
    limit = gerrors.ClientError(
        429, {"error": {"message": "Quota exceeded. Please check your plan and billing details. Retry in 7.5s."}}
    )
    got = classify(limit, "gemini")
    assert got.kind == "rate_limit" and got.retry_after == 7.5

    class Wrapper(Exception):  # LangChain wraps SDK errors; the cause chain is followed
        pass

    try:
        try:
            raise bad_key
        except gerrors.ClientError as inner:
            raise Wrapper("Error calling model") from inner
    except Wrapper as outer:
        assert classify(outer, "gemini").kind == "auth"
    assert classify(ValueError("not an http error"), "groq") is None


# ---------------------------------------------------------------- usage per key
def test_embedding_usage_is_counted_per_key(client, auth, isolated_backend):
    repo, _ = isolated_backend
    a = {"X-Provider-Key-Gemini": "AQ.first-key-123456", "X-Model-Embed": "gemini:gemini-embedding-001"}
    b = {"X-Provider-Key-Gemini": "AQ.second-key-123456", "X-Model-Embed": "gemini:gemini-embedding-001"}
    ingest(client, auth, big_page(), a)
    page_b = {**big_page(), "markdown": big_page()["markdown"] + "\n\nOne more line."}
    ingest(client, auth, page_b, b)
    rows = [m for (_, m) in repo.usage]
    assert len(rows) == 2 and all(r.startswith("gemini-embedding-001#") for r in rows)
    assert not any("first-key" in r or "second-key" in r for r in rows)


def test_a_long_page_without_any_embedding_key_offers_keyword_search(client, auth, monkeypatch):
    from app.config import get_settings

    for attr in ("google_api_key", "jina_api_key"):
        monkeypatch.setattr(get_settings(), attr, None)
    est = client.post("/v1/pages/check", json=big_page(), headers=auth).json()["estimate"]
    assert est["chunks_to_embed"] > 0 and est["planned_model"] is None and est["no_embed_key"] is True
    r = client.post("/v1/pages/ingest", json=big_page(), headers=auth)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "missing_key"
    kw = client.post("/v1/pages/ingest", json={**big_page(), "embed": False}, headers=auth)
    assert kw.status_code == 200 and kw.json()["keyword_only"] is True


# ---------------------------------------------------------------- catalog and key check
def test_every_job_that_can_be_switched_off_says_what_off_means(client, auth):
    roles = client.get("/v1/catalog", headers=auth).json()["roles"]
    for name, info in roles.items():
        assert bool(info.get("when_off")) == (not info["required"]), name
        if not info["required"]:
            assert info["when_off"].startswith("Off: ")


def test_catalog_lists_providers_with_defaults_for_their_roles(client, auth):
    cat = client.get("/v1/catalog", headers=auth).json()
    ids = [p["id"] for p in cat["providers"]]
    assert ids == ["groq", "gemini", "openrouter", "openai", "anthropic", "jina", "tavily"]
    for p in cat["providers"]:
        assert set(p["defaults"]) <= set(p["roles"]) and p["key_url"].startswith("https://") and p["steps"]
    from app.ingestion.embed import REGISTRY

    for p in cat["providers"]:
        if "embed" in p["defaults"]:
            assert p["defaults"]["embed"] in REGISTRY  # 768-dim models only
    assert cat["embed_models"]["text-embedding-3-small"] == "openai" and len(cat["embed_models"]) == len(REGISTRY)


def _fake_check(monkeypatch, status: int, payload: dict | None = None, calls: list | None = None):
    import app.api.keys as keys_module

    async def fake(c, key):
        if calls is not None:
            calls.append(key)
        r = httpx.Response(status, json=payload or {}, request=httpx.Request("GET", "https://x"))
        models = [keys_module.ModelInfo(id="openai/gpt-oss-120b")] if status == 200 else []
        return r, models, {}

    monkeypatch.setitem(keys_module.CHECKS, "groq", fake)
    keys_module._cache.clear()


@pytest.mark.parametrize(
    ("status", "payload", "expected"),
    [
        (200, {}, "valid"),
        (401, {"error": "invalid"}, "invalid"),
        (402, {}, "no_credit"),
        (429, {"error": "slow down"}, "rate_limited"),
        (503, {}, "unreachable"),
    ],
)
def test_key_check_reports_a_plain_status(client, auth, monkeypatch, status, payload, expected):
    _fake_check(monkeypatch, status, payload)
    r = client.post("/v1/keys/check", json={"provider": "groq"}, headers={**auth, "X-Provider-Key-Groq": PLANTED})
    out = r.json()
    assert out["status"] == expected and out["source"] == "request"
    assert PLANTED not in r.text
    assert (out["models"] != []) == (expected == "valid")


def test_key_check_caches_stable_answers_per_key(client, auth, monkeypatch):
    calls: list[str] = []
    _fake_check(monkeypatch, 200, calls=calls)
    h = {**auth, "X-Provider-Key-Groq": "gsk_one1234567890"}
    for _ in range(3):
        assert client.post("/v1/keys/check", json={"provider": "groq"}, headers=h).json()["status"] == "valid"
    assert calls == ["gsk_one1234567890"]
    client.post(
        "/v1/keys/check", json={"provider": "groq"}, headers={**auth, "X-Provider-Key-Groq": "gsk_two1234567890"}
    )
    assert calls == ["gsk_one1234567890", "gsk_two1234567890"]  # another key is checked again


def test_key_check_without_a_key_and_with_an_unknown_provider(client, auth, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "tavily_api_key", None)
    assert client.post("/v1/keys/check", json={"provider": "tavily"}, headers=auth).json()["status"] == "missing"
    assert client.post("/v1/keys/check", json={"provider": "mistral"}, headers=auth).status_code == 422


def test_key_check_survives_a_network_failure(client, auth, monkeypatch):
    import app.api.keys as keys_module

    async def down(c, key):
        raise httpx.ConnectError("no route")

    monkeypatch.setitem(keys_module.CHECKS, "groq", down)
    keys_module._cache.clear()
    out = client.post("/v1/keys/check", json={"provider": "groq"}, headers={**auth, "X-Provider-Key-Groq": PLANTED})
    assert out.json()["status"] == "unreachable"


def test_provider_error_messages_name_the_provider():
    e = ProviderError("openrouter", "rate_limit", 429, 30.0, "answer")
    assert "OpenRouter" in e.message() and str(e) == "openrouter rate_limit (HTTP 429)"
    hash(e)  # exceptions must stay hashable


def test_optional_roles_can_be_turned_off_but_required_ones_cannot(client, auth):
    c = parse_headers({"X-Model-Web": "off", "X-Model-Embed": "OFF", "X-Model-Fallback": "off"})
    with use(c):
        assert current().model("web") is None and current().usable("web") is None
        assert current().usable("embed") is None and not llm_module.fallback_available()
        from app.ingestion.embed import chain

        assert chain() == []
    for role in ("Answer", "Helper"):
        with pytest.raises(CredentialsError):
            parse_headers({f"X-Model-{role}": "off"})
    # embeddings off: a long page is offered keyword search only, like a missing key
    est = client.post("/v1/pages/check", json=big_page(), headers={**auth, "X-Model-Embed": "off"}).json()["estimate"]
    assert est["planned_model"] is None and est["no_embed_key"] is True


def test_health_says_which_jobs_this_installation_can_do(client, monkeypatch):
    from app.config import get_settings

    health = client.get("/v1/health").json()
    roles = health["installation_roles"]
    assert roles["answer"] is True and roles["helper"] is True  # conftest's fake installation Groq key
    assert health["installation_answer"] == f"groq:{get_settings().answer_model}"  # the picker's "built in" model
    monkeypatch.setattr(get_settings(), "groq_api_key", None)
    roles = client.get("/v1/health").json()["installation_roles"]
    assert roles["answer"] is False and roles["helper"] is False  # → the panel shows first-run setup


def test_the_default_embedding_model_needs_no_key_to_be_named(monkeypatch):
    # regression: naming the installation's default embedding model must not depend on keys (it crashed when no
    # embedding provider had one)
    from app.config import get_settings
    from app.credentials import installation_model

    for attr in ("google_api_key", "jina_api_key"):
        monkeypatch.setattr(get_settings(), attr, None)
    assert installation_model("embed") == ModelChoice("gemini", "gemini-embedding-001")
    assert current().usable("embed") is None
