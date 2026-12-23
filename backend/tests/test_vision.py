"""Week 7: questions about a screenshot (the `visual` route): routing, the image in the prompt, the smaller text
budget, input checks, and that the screenshot is never stored (not in memory, not in the cache)."""

import base64
import json

import app.agent.graph as graph_module
import app.agent.llm as llm_module
from app.agent.graph import get_graph
from app.config import get_settings
from tests.test_api import SMALL, big_page, parse_sse

JPEG = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0" + b"\x00" * 64).decode()
PNG = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64).decode()


def ingest(client, auth, page=SMALL):
    return client.post("/v1/pages/ingest", json=page, headers=auth).json()["page_id"]


def ask(client, auth, page_id, q, screenshot=None, thread_id=None):
    body = {"page_id": page_id, "question": q}
    if screenshot is not None:
        body["screenshot"] = screenshot
    if thread_id:
        body["thread_id"] = thread_id
    return client.post("/v1/chat", json=body, headers=auth)


def models_used(monkeypatch):
    """Record which model each answer call asked for (wraps the fake model factory)."""
    used: list[str | None] = []
    inner = llm_module.chat_model_factory

    def factory(model=None):
        used.append(model)
        return inner(model)

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    return used


def test_a_screenshot_question_goes_to_the_vision_model_with_the_image(client, auth, fake_llm, monkeypatch):
    used = models_used(monkeypatch)
    fake_llm.answer = "The chart peaks in March. Pro costs $12 [c0]."
    pid = ingest(client, auth)
    events = parse_sse(ask(client, auth, pid, "What does the chart show?", JPEG).text)
    done = dict(events)["done"]
    assert done["route"] == "visual" and done["model"] == get_settings().vision_model
    assert used == [get_settings().vision_model]
    assert done["verdict"] == "skipped"  # the text-only checker can't see the picture
    assert [c["chunk_no"] for c in dict(events)["citations"]] == [0]  # excerpt citations still work
    assert any(d["message"].startswith("Looking at the screenshot") for n, d in events if n == "status")
    system, *_, user = fake_llm[0]
    assert "screenshot" in system.content
    parts = user.content
    assert parts[1] == {"type": "image_url", "image_url": {"url": JPEG}}
    assert "<page_content" in parts[0]["text"] and "What does the chart show?" in parts[0]["text"]


def test_without_a_screenshot_nothing_changes(client, auth, fake_llm, monkeypatch):
    used = models_used(monkeypatch)
    pid = ingest(client, auth)
    done = dict(parse_sse(ask(client, auth, pid, "What does the chart show?").text))["done"]
    assert done["route"] == "page_qa" and used == [get_settings().answer_model]


def test_thanks_with_a_screenshot_is_still_small_talk(client, auth, fake_llm, monkeypatch):
    used = models_used(monkeypatch)
    pid = ingest(client, auth)
    done = dict(parse_sse(ask(client, auth, pid, "thanks!", JPEG).text))["done"]
    assert done["route"] == "chitchat" and used == [get_settings().answer_model]


def test_less_page_text_goes_with_a_screenshot(client, auth, fake_llm, monkeypatch):
    monkeypatch.setattr(get_settings(), "vision_context_tokens", 120)
    pid = ingest(client, auth, big_page())
    text_only = dict(parse_sse(ask(client, auth, pid, "How much does the Pro plan cost?").text))["done"]
    with_image = dict(parse_sse(ask(client, auth, pid, "How much does the Pro plan cost?", JPEG).text))["done"]
    assert 0 < with_image["context"]["tokens"] <= 120 < text_only["context"]["tokens"]
    assert len(with_image["context"]["chunks"]) < len(text_only["context"]["chunks"])


def test_the_screenshot_is_never_stored(client, auth, fake_llm):
    fake_llm.answers = ["It shows a bar chart.", "Again: a bar chart."]
    pid = ingest(client, auth)
    events = parse_sse(ask(client, auth, pid, "What's in the picture?", JPEG).text)
    tid = dict(events)["done"]["thread_id"]
    assert graph_module._screenshots == {}  # held for the run only
    import asyncio

    snap = asyncio.run(get_graph().aget_state({"configurable": {"thread_id": tid}}))
    stored = json.dumps(snap.values, default=str)
    assert "base64" not in stored and "image_url" not in stored  # not in conversation memory
    assert snap.values["messages"][-1].content == "It shows a bar chart."  # but the turn is remembered

    # a follow-up without a screenshot is an ordinary question with that memory
    follow = dict(parse_sse(ask(client, auth, pid, "what kind of chart?", thread_id=tid).text))["done"]
    assert follow["route"] == "page_qa"
    assert any("bar chart" in str(m.content) for m in fake_llm[1])


def test_screenshot_answers_are_never_cached(client, auth, fake_llm):
    assert get_settings().answer_cache_enabled
    fake_llm.answers = ["Text answer [c0].", "Picture answer one.", "Picture answer two."]
    pid = ingest(client, auth)
    parse_sse(ask(client, auth, pid, "How much is Pro?").text)  # cached (text question)
    first = dict(parse_sse(ask(client, auth, pid, "How much is Pro?", JPEG).text))["done"]
    second = dict(parse_sse(ask(client, auth, pid, "What's in the picture?", JPEG).text))["done"]
    again = dict(parse_sse(ask(client, auth, pid, "What's in the picture?", JPEG).text))["done"]
    assert first["cached"] is False and second["cached"] is False and again["cached"] is False
    assert len(fake_llm) == 4  # every screenshot question reached the model


def test_bad_screenshots_are_rejected(client, auth, fake_llm):
    pid = ingest(client, auth)
    gif = "data:image/gif;base64," + base64.b64encode(b"GIF89a" + b"\x00" * 10).decode()
    fake_jpeg = "data:image/jpeg;base64," + base64.b64encode(b"<svg onload=alert(1)>").decode()
    for bad in [
        "https://example.com/shot.jpg",  # a URL: the backend must never fetch it
        "data:text/html;base64,PGh0bWw+",
        gif,
        "data:image/jpeg;base64,not*base64!",
        fake_jpeg,  # the bytes aren't a JPEG
        "data:image/png;base64,",
        PNG.replace("data:image/png", "data:image/jpeg"),  # type and bytes disagree
    ]:
        r = ask(client, auth, pid, "What is this?", bad)
        assert r.status_code == 422, bad[:40]
    assert len(fake_llm) == 0


def test_oversized_screenshots_are_rejected(client, auth, fake_llm, monkeypatch):
    monkeypatch.setattr(get_settings(), "max_screenshot_bytes", 1000)
    pid = ingest(client, auth)
    big = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff" + b"\x00" * 2000).decode()
    assert ask(client, auth, pid, "What is this?", big).status_code == 422
    assert ask(client, auth, pid, "What is this?", PNG).status_code == 200


def test_vision_limits_fall_back_without_blocking_the_answer_model(client, auth, monkeypatch):
    """The vision model's own quota running out switches that answer to Gemini, but says nothing about the answer
    model (each Groq model has its own quota), so text questions keep going to Groq."""
    import groq
    import httpx
    from langchain_core.language_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    resp = httpx.Response(429, headers={"retry-after": "900"}, request=httpx.Request("POST", "https://x"))

    class LimitedGroq:
        async def astream(self, *_a, **_k):
            raise groq.RateLimitError("limit", response=resp, body=None)
            yield

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda model=None: LimitedGroq())
    monkeypatch.setattr(get_settings(), "fallback_enabled", True)
    monkeypatch.setattr(llm_module, "fallback_available", lambda: True)
    seen: list = []

    def gemini(model=None):
        fake = GenericFakeChatModel(messages=iter([AIMessage(content="Gemini sees a chart.")]))
        orig = fake.astream

        async def spy(messages, *a, **kw):
            seen.append(messages)
            async for c in orig(messages, *a, **kw):
                yield c

        object.__setattr__(fake, "astream", spy)
        return fake

    monkeypatch.setattr(llm_module, "fallback_model_factory", gemini)
    pid = ingest(client, auth)
    done = dict(parse_sse(ask(client, auth, pid, "What's in the picture?", JPEG).text))["done"]
    assert done["model"] == get_settings().fallback_model and done["route"] == "visual"
    assert seen[0][-1].content[1]["type"] == "image_url"  # Gemini got the picture too
    assert graph_module.groq_skip_remaining() == 0  # the answer model isn't skipped because of it


def test_a_busy_conversation_does_not_keep_the_screenshot(client, auth, fake_llm):
    import asyncio

    from app.api import chat as chat_module

    pid = ingest(client, auth)
    tid = dict(parse_sse(ask(client, auth, pid, "How much is Pro?").text))["done"]["thread_id"]

    async def busy():
        lock = chat_module._thread_locks.setdefault(tid, asyncio.Lock())
        await lock.acquire()
        try:
            run = chat_module._run({}, {}, tid, None, screenshot=JPEG)
            return [ev async for ev in chat_module._locked(tid, run)]
        finally:
            lock.release()

    events = asyncio.run(busy())
    assert events[0].event == "error" and events[0].data["code"] == "busy"
    assert graph_module._screenshots == {}


def test_screenshot_questions_are_not_traced(client, auth, fake_llm, monkeypatch):
    """Langfuse uploads images it finds in a prompt as media before masking anything, so a run with a screenshot
    gets no trace at all; other questions are traced as usual."""
    from app import observability

    started: list[int] = []

    def handler():
        started.append(1)
        return None, "trace-1234"

    monkeypatch.setattr(observability, "new_trace_handler", handler)
    pid = ingest(client, auth)
    with_image = dict(parse_sse(ask(client, auth, pid, "What's in the picture?", JPEG).text))["done"]
    assert started == [] and with_image["trace_id"] is None
    text_only = dict(parse_sse(ask(client, auth, pid, "How much is the Pro plan?").text))["done"]
    assert started == [1] and text_only["trace_id"] == "trace-1234"


def test_images_are_masked_out_of_any_trace_data():
    from app.security.redact import mask

    data = {"input": [{"type": "image_url", "image_url": {"url": JPEG}}, "see " + PNG + " here"]}
    out = mask(data=data)
    assert out["input"][0]["image_url"]["url"] == "[image not traced]"
    assert out["input"][1] == "see [image not traced] here"


def test_an_explicit_web_search_or_link_wins_over_the_screenshot(client, auth, fake_llm, monkeypatch):
    # "search the web for…" or another page's link is its own request: it goes its own way, and the user is told
    # the picture went unused (the screenshot still never stays: it is dropped when the run ends)
    monkeypatch.setattr(get_settings(), "web_search_enabled", True)
    monkeypatch.setattr("app.agent.graph.web_search_available", lambda: True)
    pid = ingest(client, auth)
    asks = [("Search the web for pgvector 0.8", "web_search"), ("What does https://good.com/guide say?", "fetch_link")]
    for q, kind in asks:
        events = parse_sse(ask(client, auth, pid, q, JPEG).text)
        assert dict(events)["approval_required"]["kind"] == kind
        warnings = [d for n, d in events if n == "warning"]
        assert [w["type"] for w in warnings] == ["screenshot_unused"]
        assert len(fake_llm) == 0
    assert graph_module._screenshots == {}


def test_web_search_off_or_a_link_to_this_page_uses_the_screenshot(client, auth, fake_llm, monkeypatch):
    monkeypatch.setattr("app.agent.graph.web_search_available", lambda: False)
    pid = ingest(client, auth)
    for q in ["Search the web for what this chart means", f"what does {SMALL['url']}#req show?"]:
        events = parse_sse(ask(client, auth, pid, q, JPEG).text)
        assert dict(events)["done"]["route"] == "visual"
        assert not [d for n, d in events if n == "warning"]  # nothing to explain: the picture answered it
