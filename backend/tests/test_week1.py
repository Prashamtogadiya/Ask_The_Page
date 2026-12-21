"""Week 1: auth, ingest, and the streaming chat contract — no real API calls (fake LLM)."""

import json

from app.config import get_settings

PAGE = {"url": "https://example.com/docs", "title": "Docs", "markdown": "# Install\nPython 3.11 or newer is required."}


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events = []
    for block in text.strip().split("\n\n"):
        name, data = "message", None
        for line in block.splitlines():
            if line.startswith("event:"):
                name = line[6:].strip()
            elif line.startswith("data:"):
                data = json.loads(line[5:].strip())
        if data is not None:
            events.append((name, data))
    return events


def test_endpoints_require_token(client):
    assert client.post("/v1/pages/ingest", json=PAGE).status_code == 401
    assert client.post("/v1/pages/ingest", json=PAGE, headers={"X-API-Token": "wrong"}).status_code == 401
    assert client.post("/v1/chat", json={"page_id": "x", "question": "hi"}).status_code == 401


def test_ingest_and_cache(client, auth):
    r1 = client.post("/v1/pages/ingest", json=PAGE, headers=auth).json()
    assert r1["page_id"].startswith("pg_") and r1["cached"] is False and r1["n_tokens"] > 0
    assert r1["strategy"] == "stuff"
    r2 = client.post("/v1/pages/ingest", json=PAGE, headers=auth).json()
    assert r2["page_id"] == r1["page_id"] and r2["cached"] is True


def test_ingest_rejects_empty_and_huge(client, auth):
    assert client.post("/v1/pages/ingest", json={**PAGE, "markdown": "   "}, headers=auth).status_code == 422
    huge = {**PAGE, "markdown": "x" * (get_settings().max_page_chars + 1)}
    assert client.post("/v1/pages/ingest", json=huge, headers=auth).status_code == 413


def test_chat_streams_status_tokens_done(client, auth, fake_llm):
    page_id = client.post("/v1/pages/ingest", json=PAGE, headers=auth).json()["page_id"]
    r = client.post("/v1/chat", json={"page_id": page_id, "question": "Which Python?"}, headers=auth)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    events = parse_sse(r.text)
    names = [n for n, _ in events]
    assert names[0] == "status" and names[-1] == "done" and "token" in names
    assert "".join(d["text"] for n, d in events if n == "token") == "The answer is 42."
    # the page and the question reached the model, inside the untrusted-data delimiters
    prompt = fake_llm[0][1].content
    assert "<page_content" in prompt and "Python 3.11" in prompt and "Which Python?" in prompt


def test_chat_unknown_page_returns_error_event(client, auth, fake_llm):
    events = parse_sse(client.post("/v1/chat", json={"page_id": "pg_missing", "question": "hi"}, headers=auth).text)
    assert events == [("error", {"code": "page_not_found", "message": events[0][1]["message"]})]
    assert fake_llm == []  # no model call wasted


def test_long_page_is_truncated_to_budget(client, auth, fake_llm):
    budget = get_settings().context_budget_tokens
    long_page = {**PAGE, "markdown": "word " * (budget * 3)}
    ing = client.post("/v1/pages/ingest", json=long_page, headers=auth).json()
    assert ing["strategy"] == "truncate"
    events = parse_sse(client.post("/v1/chat", json={"page_id": ing["page_id"], "question": "q"}, headers=auth).text)
    assert events[-1][0] == "done" and events[-1][1]["truncated"] is True
    from app.tokens import count_tokens

    assert count_tokens(fake_llm[0][1].content) < budget + 300  # budget + wrapper + question
