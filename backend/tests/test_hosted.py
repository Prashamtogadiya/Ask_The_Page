"""The hosted backend (PROJECT_PLAN.md §24.5b): Google sign-in → sessions, every user's data apart, free questions
and pages on the backend's own keys within daily limits (per user and a shared pool), unlimited with your own keys,
our keys never used outside a counted free question, per-user rate limits, and "delete my data"."""

import time

import jwt
import pytest
from pydantic import SecretStr

import app.auth as auth_module
from app.config import get_settings
from app.credentials import current
from tests.test_api import SMALL, big_page, parse_sse

SECRET = "s" * 48
NONCE = "n0nce-0123456789abcdef"
CLIENT = "client-1.apps.googleusercontent.com"


@pytest.fixture
def hosted(monkeypatch, fake_llm):
    s = get_settings()
    monkeypatch.setattr(s, "deployment", "hosted")
    monkeypatch.setattr(s, "session_secret", SecretStr(SECRET))
    monkeypatch.setattr(s, "google_client_ids", CLIENT)
    monkeypatch.setattr(s, "free_questions_per_day", 3)
    monkeypatch.setattr(s, "free_pool_per_day", 100)
    monkeypatch.setattr(s, "free_pages_per_day", 5)
    monkeypatch.setattr(s, "requests_per_minute", 1000)
    monkeypatch.setattr(s, "answer_cache_enabled", False)

    def verifier(token: str) -> dict:  # Google's verification, faked: "good:<sub>:<nonce>" ("aud:…": another app's)
        kind, _, rest = token.partition(":")
        sub, _, nonce = rest.partition(":")
        if kind not in ("good", "aud"):
            raise ValueError("bad signature")
        aud = CLIENT if kind == "good" else "evil-app"
        return {"iss": "https://accounts.google.com", "aud": aud, "sub": sub, "nonce": nonce}

    monkeypatch.setattr(auth_module, "google_verifier", verifier)
    monkeypatch.setattr(auth_module, "limiter", auth_module.RateLimiter())
    import app.api.account as account_module
    import app.api.deps as deps_module

    monkeypatch.setattr(deps_module, "limiter", auth_module.limiter)
    monkeypatch.setattr(account_module, "limiter", auth_module.limiter)
    return fake_llm


def sign_in(client, sub="alice") -> dict[str, str]:
    r = client.post(
        "/v1/auth/google", json={"id_token": f"good:{sub}-0123456789:{NONCE}", "nonce": NONCE, "accept_terms": True}
    )
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['session']}"}


def ask(client, headers, page_id, q="What does Pro cost?", **extra):
    return dict(
        parse_sse(client.post("/v1/chat", json={"page_id": page_id, "question": q, **extra}, headers=headers).text)
    )


def ingest(client, headers, page=SMALL):
    r = client.post("/v1/pages/ingest", json=page, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["page_id"]


# ---------------------------------------------------------------- sign-in and sessions
def test_health_tells_the_panel_how_to_sign_in(client, hosted):
    h = client.get("/v1/health").json()
    assert h["deployment"] == "hosted" and h["sign_in"]["google_client_id"] == CLIENT
    assert h["free"]["questions_per_day"] == 3
    assert h["installation_roles"]["answer"] is True  # the free tier can answer: no setup needed after sign-in


def test_sign_in_needs_the_terms_and_a_google_token_for_our_app(client, hosted):
    no_terms = client.post("/v1/auth/google", json={"id_token": f"good:alice-0123456789:{NONCE}", "nonce": NONCE})
    assert no_terms.status_code == 400 and no_terms.json()["detail"]["code"] == "terms"
    other_app = client.post(
        "/v1/auth/google", json={"id_token": f"aud:alice-0123456789:{NONCE}", "nonce": NONCE, "accept_terms": True}
    )
    assert other_app.status_code == 401 and "another app" in other_app.json()["detail"]["message"]
    forged = client.post(
        "/v1/auth/google", json={"id_token": "forged-token-0123", "nonce": NONCE, "accept_terms": True}
    )
    assert forged.status_code == 401
    # a real token, captured from another sign-in (another nonce), can't be replayed
    replay = client.post(
        "/v1/auth/google",
        json={"id_token": "good:alice-0123456789:other-nonce-0123456789", "nonce": NONCE, "accept_terms": True},
    )
    assert replay.status_code == 401 and "this sign-in" in replay.json()["detail"]["message"]
    assert sign_in(client)["Authorization"].startswith("Bearer ")


def test_hosted_endpoints_need_a_valid_session(client, hosted, auth):
    pid_body = {"page_id": "x", "question": "q"}
    assert client.post("/v1/chat", json=pid_body).status_code == 401
    assert client.post("/v1/chat", json=pid_body, headers=auth).status_code == 401  # the self-hosted token: no
    expired = jwt.encode(
        {"sub": "google:alice", "iat": 1, "exp": int(time.time()) - 5, "iss": "askthepage", "aud": "askthepage-panel"},
        SECRET,
        algorithm="HS256",
    )
    r = client.post("/v1/chat", json=pid_body, headers={"Authorization": f"Bearer {expired}"})
    assert r.status_code == 401 and "expired" in r.json()["detail"]["message"]
    forged = jwt.encode(
        {"sub": "google:alice", "iat": 1, "exp": 9999999999, "iss": "askthepage", "aud": "askthepage-panel"},
        "x" * 48,
        algorithm="HS256",
    )
    assert client.post("/v1/chat", json=pid_body, headers={"Authorization": f"Bearer {forged}"}).status_code == 401
    unsigned = jwt.encode({"sub": "google:alice"}, None, algorithm="none")
    assert client.post("/v1/chat", json=pid_body, headers={"Authorization": f"Bearer {unsigned}"}).status_code == 401


def test_sign_in_is_not_offered_by_a_self_hosted_backend(client):
    r = client.post(
        "/v1/auth/google", json={"id_token": f"good:alice-0123456789:{NONCE}", "nonce": NONCE, "accept_terms": True}
    )
    assert r.status_code == 404


# ---------------------------------------------------------------- users apart
def test_users_never_reach_each_others_pages_or_conversations(client, hosted):
    alice, bob = sign_in(client, "alice"), sign_in(client, "bob")
    pid = ingest(client, alice)
    done = ask(client, alice, pid)["done"]
    assert ask(client, bob, pid)["error"]["code"] == "page_not_found"
    assert client.delete(f"/v1/pages/{pid}", headers=bob).json()["deleted"] is False
    # bob indexes the same page: his own copy; Alice's conversation id gives him a fresh, empty conversation
    bob_pid = ingest(client, bob)
    assert bob_pid != pid
    hosted.answers = ["First for Bob [c0]."]
    from app.agent.graph import get_graph

    ask(client, bob, bob_pid, thread_id=done["thread_id"])
    alice_state = get_graph().get_state({"configurable": {"thread_id": f"google:alice-0123456789/{done['thread_id']}"}})
    bob_state = get_graph().get_state({"configurable": {"thread_id": f"google:bob-0123456789/{done['thread_id']}"}})
    assert len(alice_state.values["messages"]) == 2 and len(bob_state.values["messages"]) == 2  # never mixed


# ---------------------------------------------------------------- free questions
def test_free_questions_stop_at_the_daily_limit_and_offer_your_own_key(client, hosted):
    alice = sign_in(client)
    pid = ingest(client, alice)
    for _ in range(3):
        assert "done" in ask(client, alice, pid)
    err = ask(client, alice, pid)["error"]
    assert err["code"] == "free_limit" and err["scope"] == "user" and "own AI key" in err["message"]
    assert err["resets_at"].endswith("+00:00")
    me = client.get("/v1/me", headers=alice).json()["free"]
    assert me["questions_used"] == 3 and me["questions_per_day"] == 3
    # with her own keys (answers and helper on Groq), no limit
    own = {"X-Provider-Key-Groq": "gsk_alice0123456789abcdef"}
    for _ in range(3):
        assert "done" in dict(
            parse_sse(client.post("/v1/chat", json={"page_id": pid, "question": "Pro?"}, headers={**alice, **own}).text)
        )
    assert client.get("/v1/me", headers=alice).json()["free"]["questions_used"] == 3


def test_the_shared_pool_caps_everyone_together(client, hosted, monkeypatch):
    monkeypatch.setattr(get_settings(), "free_pool_per_day", 2)
    alice, bob = sign_in(client, "alice"), sign_in(client, "bob")
    pa, pb = ingest(client, alice), ingest(client, bob)
    assert "done" in ask(client, alice, pa) and "done" in ask(client, bob, pb)
    err = ask(client, alice, pa)["error"]
    assert err["code"] == "free_limit" and err["scope"] == "pool"
    assert client.get("/v1/me", headers=alice).json()["free"]["questions_used"] == 1  # the refused one isn't charged


def test_free_pages_are_limited_too_but_reopening_a_page_is_free(client, hosted, monkeypatch):
    monkeypatch.setattr(get_settings(), "free_pages_per_day", 1)
    alice = sign_in(client)
    ingest(client, alice)
    ingest(client, alice)  # already indexed: not counted again
    r = client.post("/v1/pages/ingest", json=big_page(), headers=alice)
    assert r.status_code == 429 and r.json()["detail"]["code"] == "free_limit" and r.json()["detail"]["what"] == "pages"


def test_our_keys_are_never_used_outside_a_counted_free_question(client, hosted):
    from app.credentials import as_free_tier

    assert current().key("jina") is None and current().key("groq") is None  # hosted, not in a free question
    with as_free_tier():
        assert current().key("jina")  # inside one: the backend's own key
    # a key check without the user's own key doesn't test (or reveal) ours
    alice = sign_in(client)
    assert client.post("/v1/keys/check", json={"provider": "jina"}, headers=alice).json()["status"] == "missing"


def test_requests_are_rate_limited_per_user(client, hosted, monkeypatch):
    monkeypatch.setattr(get_settings(), "requests_per_minute", 2)
    alice, bob = sign_in(client, "alice"), sign_in(client, "bob")
    assert [client.get("/v1/me", headers=alice).status_code for _ in range(3)] == [200, 200, 429]
    assert client.get("/v1/me", headers=bob).status_code == 200  # someone else isn't slowed down


def test_delete_my_data_removes_pages_conversations_and_counts(client, hosted, isolated_backend):
    repo, _ = isolated_backend
    alice, bob = sign_in(client, "alice"), sign_in(client, "bob")
    pid = ingest(client, alice)
    thread = ask(client, alice, pid)["done"]["thread_id"]
    bob_pid = ingest(client, bob)
    out = client.delete("/v1/me", headers=alice).json()["deleted"]
    assert out["pages"] == 1 and out["checkpoints"] >= 1
    assert repo.pages.get(pid) is None and bob_pid in repo.pages  # only hers
    from app.agent.graph import get_graph

    assert not get_graph().get_state({"configurable": {"thread_id": f"google:alice-0123456789/{thread}"}}).values
    assert client.get("/v1/me", headers=alice).json()["free"]["questions_used"] == 0
