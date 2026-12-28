"""Circuit breakers, concurrency caps, backoff, and the backup model taking over during an outage (§25.1)."""

import asyncio

import httpx
import pytest
from langchain_core.language_models import GenericFakeChatModel
from langchain_core.messages import AIMessage

import app.agent.llm as llm_module
import app.resilience as resilience
from app.agent.providers import classify
from app.resilience import CircuitBreaker, CircuitOpenError, backoff, guarded
from tests.test_api import SMALL, parse_sse


def test_the_breaker_opens_after_repeated_outages_and_lets_one_trial_through(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(resilience.time, "monotonic", lambda: now[0])
    b = CircuitBreaker("groq", failures_to_open=3, open_seconds=30)
    for _ in range(2):
        b.failure()
    b.check()  # still closed
    b.failure()
    assert b.state == "open"
    with pytest.raises(CircuitOpenError) as e:
        b.check()
    assert 29 <= e.value.retry_in <= 30
    now[0] += 31
    b.check()  # half-open: one trial call
    with pytest.raises(CircuitOpenError):
        b.check()  # …but only one at a time
    b.failure()  # the trial failed: a full cool-down again
    with pytest.raises(CircuitOpenError):
        b.check()
    now[0] += 31
    b.check()
    b.success()
    assert b.state == "closed" and b.failures == 0


def test_rate_limits_and_bad_keys_never_open_the_breaker():
    async def call(exc):
        with pytest.raises(type(exc)):
            async with guarded("openai"):
                raise exc

    import openai

    req = httpx.Request("POST", "https://api.openai.com")
    for status in (429, 401):
        for _ in range(10):
            asyncio.run(call(openai.APIStatusError("x", response=httpx.Response(status, request=req), body=None)))
    assert resilience.breaker("openai").state == "closed"
    for _ in range(5):  # outages do
        asyncio.run(call(httpx.ConnectTimeout("timed out")))
    assert resilience.breaker("openai").state == "open"


def test_timeouts_and_connection_errors_read_as_unavailable():
    assert classify(httpx.ReadTimeout("slow"), "groq").kind == "unavailable"
    assert classify(ConnectionResetError(), "groq").kind == "unavailable"
    assert classify(CircuitOpenError("groq", 12.0), "groq").retry_after == 12.0


def test_the_concurrency_cap_fails_fast_when_saturated(monkeypatch):
    monkeypatch.setattr(resilience, "MAX_CONCURRENT", 1)
    monkeypatch.setattr(resilience, "WAIT_FOR_SLOT_S", 0.05)

    async def main():
        async def slow():
            async with guarded("jina"):
                await asyncio.sleep(0.3)

        first = asyncio.create_task(slow())
        await asyncio.sleep(0.01)
        with pytest.raises(CircuitOpenError):
            async with guarded("jina"):
                pass
        await first

    asyncio.run(main())
    assert resilience.breaker("jina").state == "closed"  # being busy isn't an outage


def test_backoff_has_full_jitter_and_a_cap():
    waits = [backoff(a, base=0.5, cap=4) for a in range(10) for _ in range(20)]
    assert min(waits) >= 0 and max(waits) <= 4
    assert len({round(w, 3) for w in waits}) > 50  # spread out, not in lockstep


def test_an_outage_hands_the_answer_to_the_backup_model(client, auth, monkeypatch):
    from app.config import get_settings

    class Down:
        async def astream(self, *_a, **_k):
            raise httpx.ConnectError("connection refused")
            yield

    monkeypatch.setattr(get_settings(), "fallback_enabled", True)
    monkeypatch.setattr(llm_module, "chat_model_factory", lambda choice=None, *a: Down())
    monkeypatch.setattr(
        llm_module,
        "fallback_model_factory",
        lambda choice=None, *a: GenericFakeChatModel(messages=iter([AIMessage(content="From the backup [c0].")])),
    )
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    events = parse_sse(client.post("/v1/chat", json={"page_id": pid, "question": "Pro?"}, headers=auth).text)
    assert "".join(d["text"] for n, d in events if n == "token") == "From the backup [c0]."
    assert any("isn't responding" in d["message"] for n, d in events if n == "status")


def test_without_a_backup_an_outage_is_reported_plainly(client, auth, monkeypatch):
    class Down:
        async def astream(self, *_a, **_k):
            raise httpx.ReadTimeout("slow")
            yield

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda choice=None, *a: Down())
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    err = dict(parse_sse(client.post("/v1/chat", json={"page_id": pid, "question": "Pro?"}, headers=auth).text))[
        "error"
    ]
    assert err["code"] == "provider_unavailable" and "Groq" in err["message"]


def test_provider_calls_are_counted_in_the_metrics(client, auth, fake_llm):
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    client.post("/v1/chat", json={"page_id": pid, "question": "Pro?"}, headers=auth)
    text = client.get("/metrics").text
    assert 'askthepage_provider_calls_total{kind="chat",outcome="ok",provider="groq"}' in text
