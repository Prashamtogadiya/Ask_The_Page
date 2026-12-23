"""Answer cache: what is cached, what never is, how it's invalidated, and that memory still works."""

import app.agent.answer_cache as cache_module
from app.agent.graph import get_graph
from tests.test_api import SMALL, parse_sse


def chat(client, auth, page_id, q, thread_id=None, fresh=False):
    body = {"page_id": page_id, "question": q, "fresh": fresh, **({"thread_id": thread_id} if thread_id else {})}
    return parse_sse(client.post("/v1/chat", json=body, headers=auth).text)


def text_of(events):
    return "".join(d["text"] for n, d in events if n == "token")


def page(client, auth, payload=SMALL):
    return client.post("/v1/pages/ingest", json=payload, headers=auth).json()["page_id"]


def test_second_first_question_is_served_from_cache(client, auth, fake_llm):
    fake_llm.answer = "Pro costs $12 per month [c0]."
    pid = page(client, auth)
    first = chat(client, auth, pid, "How much is Pro?")
    assert dict(first)["done"]["cached"] is False and len(fake_llm) == 1
    again = chat(client, auth, pid, "  how much is PRO  ")  # new conversation, same question (normalised)
    done = dict(again)["done"]
    assert done["cached"] is True and len(fake_llm) == 1  # no model call
    assert text_of(again) == text_of(first) and dict(again)["citations"] == dict(first)["citations"]
    assert done["thread_id"] != dict(first)["done"]["thread_id"]


def test_follow_ups_after_a_cached_answer_have_memory(client, auth, fake_llm):
    fake_llm.answers = ["Pro costs $12 per month [c0].", "Yearly it is $120 [c0]."]
    pid = page(client, auth)
    chat(client, auth, pid, "How much is Pro?")
    tid = dict(chat(client, auth, pid, "How much is Pro?"))["done"]["thread_id"]  # cached
    follow = chat(client, auth, pid, "and per year?", thread_id=tid)
    assert dict(follow)["done"]["cached"] is False  # follow-ups are never cached
    prompt = fake_llm[-1]
    assert any("How much is Pro?" in str(m.content) for m in prompt)  # the cached turn is in memory
    msgs = get_graph().get_state({"configurable": {"thread_id": tid}}).values["messages"]
    assert [m.type for m in msgs] == ["human", "ai", "human", "ai"]


def test_fresh_answer_bypasses_and_refreshes_the_cache(client, auth, fake_llm):
    fake_llm.answers = ["Old answer [c0].", "New answer [c0]."]
    pid = page(client, auth)
    chat(client, auth, pid, "How much is Pro?")
    assert text_of(chat(client, auth, pid, "How much is Pro?", fresh=True)) == "New answer [c0]."
    assert text_of(chat(client, auth, pid, "How much is Pro?")) == "New answer [c0]."  # the cache now holds it
    assert len(fake_llm) == 2


def test_never_cached(client, auth, fake_llm, small_model, monkeypatch):
    pid = page(client, auth)
    fake_llm.answer = "This page doesn't say."
    chat(client, auth, pid, "Who founded Acme?")
    assert dict(chat(client, auth, pid, "Who founded Acme?"))["done"]["cached"] is False  # abstentions
    # an answer the verifier didn't fully support
    big = {
        "url": "https://example.com/big",
        "title": "Big",
        "markdown": "\n\n".join(f"## Topic {i}\nDetail {i} about castles and rivers." * 40 for i in range(12)),
    }
    pid2 = page(client, auth, big)
    small_model.verdicts = ["partial"]
    fake_llm.answer = "Castles are near rivers [c0]."
    chat(client, auth, pid2, "Where are castles?")
    assert dict(chat(client, auth, pid2, "Where are castles?"))["done"]["cached"] is False
    # chit-chat
    fake_llm.answer = "Hi there!"
    chat(client, auth, pid, "hello")
    assert dict(chat(client, auth, pid, "hello"))["done"]["cached"] is False


def test_invalidated_by_prompt_change_and_by_forgetting_the_page(client, auth, fake_llm, monkeypatch):
    fake_llm.answer = "Pro costs $12 per month [c0]."
    pid = page(client, auth)
    chat(client, auth, pid, "How much is Pro?")
    original = cache_module.PROMPT_VERSION
    monkeypatch.setattr(cache_module, "PROMPT_VERSION", "next-prompt")
    assert dict(chat(client, auth, pid, "How much is Pro?"))["done"]["cached"] is False
    monkeypatch.setattr(cache_module, "PROMPT_VERSION", original)  # not undo(): that would drop conftest's patches
    assert client.delete(f"/v1/pages/{pid}", headers=auth).json()["deleted"]
    pid = page(client, auth)  # same content, indexed again
    assert dict(chat(client, auth, pid, "How much is Pro?"))["done"]["cached"] is False


def test_cache_can_be_turned_off(client, auth, fake_llm, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "answer_cache_enabled", False)
    pid = page(client, auth)
    chat(client, auth, pid, "How much is Pro?")
    chat(client, auth, pid, "How much is Pro?")
    assert len(fake_llm) == 2


def test_regenerate_replaces_the_last_turn_in_memory(client, auth, fake_llm):
    fake_llm.answers = ["Python 3.11 [c0].", "Pro is $12 [c0].", "Pro costs $12 a month [c0]."]
    pid = page(client, auth)
    tid = dict(chat(client, auth, pid, "Which Python?"))["done"]["thread_id"]
    chat(client, auth, pid, "How much is Pro?", thread_id=tid)
    body = {"page_id": pid, "question": "How much is Pro?", "thread_id": tid, "regenerate": True}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert text_of(ev) == "Pro costs $12 a month [c0]." and dict(ev)["done"]["thread_id"] == tid
    msgs = get_graph().get_state({"configurable": {"thread_id": tid}}).values["messages"]
    assert [m.content for m in msgs if m.type == "human"] == ["Which Python?", "How much is Pro?"]  # not twice
    assert msgs[-1].content == "Pro costs $12 a month ."


def test_regenerating_a_first_question_starts_fresh(client, auth, fake_llm):
    fake_llm.answers = ["First [c0].", "Second [c0]."]
    pid = page(client, auth)
    tid = dict(chat(client, auth, pid, "How much is Pro?"))["done"]["thread_id"]
    body = {"page_id": pid, "question": "How much is Pro?", "thread_id": tid, "regenerate": True}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    done = dict(ev)["done"]
    assert text_of(ev) == "Second [c0]." and done["thread_id"] != tid and done["cached"] is False
    assert text_of(chat(client, auth, pid, "How much is Pro?")) == "Second [c0]."  # the cache now holds it
