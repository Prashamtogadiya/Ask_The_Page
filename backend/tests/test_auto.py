"""Auto (the panel's model picker): simple questions go to the helper's faster model, the rest to the answer model,
by deterministic rules; the answer's 'done' says which and why."""

import pytest

from app.agent.auto import pick
from app.config import get_settings
from app.credentials import CredentialsError, parse_headers
from tests.test_api import SMALL, parse_sse
from tests.test_vision import models_used


# ---------------------------------------------------------------- the rules
@pytest.mark.parametrize(
    ("question", "route", "tokens", "code", "tier", "reason"),
    [
        ("How much is the Pro plan?", "page_qa", 400, False, "fast", "a simple lookup"),
        ("When was it released?", "page_qa", 400, False, "fast", "a simple lookup"),
        ("thanks!", "chitchat", 0, False, "fast", "small talk"),
        ("Why is the Pro plan cheaper per seat?", "page_qa", 400, False, "strong", "needs reasoning"),
        ("Compare the Basic and Pro plans", "page_qa", 400, False, "strong", "needs reasoning"),
        ("What's the difference between HNSW and IVFFlat?", "page_qa", 400, False, "strong", "needs reasoning"),
        ("How does the rate limiter work?", "page_qa", 400, False, "strong", "needs reasoning"),
        ("What does it cost? And is there a free tier?", "page_qa", 400, False, "strong", "several questions"),
        ("What is the price?", "page_qa", 3000, False, "strong", "long excerpts"),
        ("What does this function return?", "page_qa", 400, True, "strong", "code"),
        ("Give me the main points", "summarize", 900, False, "strong", "a summary"),
        ("latest pgvector release", "web", 0, False, "strong", "several web sources"),
        (" ".join(["word"] * 30) + "?", "page_qa", 400, False, "strong", "a long question"),
    ],
)
def test_auto_rules(question, route, tokens, code, tier, reason):
    p = pick(question, route=route, context_tokens=tokens, code=code)
    assert (p.tier, p.reason) == (tier, reason)


def test_the_header_turns_auto_on_and_rejects_nonsense():
    assert parse_headers({"X-Answer-Mode": "auto"}).auto_answer is True
    assert parse_headers({"X-Answer-Mode": "fixed"}).auto_answer is False
    assert parse_headers({}).auto_answer is False
    with pytest.raises(CredentialsError):
        parse_headers({"X-Answer-Mode": "turbo"})


# ---------------------------------------------------------------- through the API
def _ask(client, headers, page_id, q):
    body = {"page_id": page_id, "question": q, "fresh": True}
    return parse_sse(client.post("/v1/chat", json=body, headers=headers).text)


def test_auto_sends_a_simple_question_to_the_fast_model_and_says_why(client, auth, fake_llm, monkeypatch):
    used = models_used(monkeypatch)
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    done = dict(_ask(client, {**auth, "X-Answer-Mode": "auto"}, pid, "How much is the Pro plan?"))["done"]
    s = get_settings()
    assert done["model"] == s.small_model and used[-1] == s.small_model  # the helper's model wrote it
    assert done["auto"] == {"tier": "fast", "reason": "a simple lookup"}
    assert done["backup"] is False  # Auto's own pick, not a backup


def test_auto_sends_a_reasoning_question_to_the_answer_model(client, auth, fake_llm, monkeypatch):
    used = models_used(monkeypatch)
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    done = dict(_ask(client, {**auth, "X-Answer-Mode": "auto"}, pid, "Why is Pro cheaper per seat?"))["done"]
    assert done["model"] == get_settings().answer_model and used[-1] == get_settings().answer_model
    assert done["auto"] == {"tier": "strong", "reason": "needs reasoning"}


def test_without_auto_nothing_changes(client, auth, fake_llm, monkeypatch):
    used = models_used(monkeypatch)
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    done = dict(_ask(client, auth, pid, "How much is the Pro plan?"))["done"]
    assert done["model"] == get_settings().answer_model and used[-1] == get_settings().answer_model
    assert "auto" not in done and done["backup"] is False


def test_auto_answers_are_cached_apart_and_replay_their_pick(client, auth, fake_llm):
    """An Auto answer from the fast model is cached (it's what Auto meant), under its own key: a later question
    without Auto never gets it, and with Auto the replay still says what Auto picked."""
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]  # a little text: fast
    auto = {**auth, "X-Answer-Mode": "auto"}
    body = {"page_id": pid, "question": "How much is the Pro plan?"}
    first = dict(parse_sse(client.post("/v1/chat", json=body, headers=auto).text))["done"]
    assert first["cached"] is False and first["auto"]["tier"] == "fast"
    again = dict(parse_sse(client.post("/v1/chat", json=body, headers=auto).text))["done"]
    assert again["cached"] is True and again["auto"] == first["auto"] and again["model"] == get_settings().small_model
    plain = dict(parse_sse(client.post("/v1/chat", json=body, headers=auth).text))["done"]
    assert plain["cached"] is False and "auto" not in plain
