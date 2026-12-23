"""Week 7: long conversations. Older turns are folded into a running summary (small model, every few turns);
prompts get that summary plus the recent turns; nothing is deleted from the conversation."""

import asyncio

from app.agent.graph import KEEP_RECENT, SUMMARIZE_AFTER, get_graph
from app.agent.prompts import RECAP_QUESTION
from app.config import get_settings
from tests.test_api import SMALL, parse_sse


def chat(client, auth, page_id, q, thread_id=None, **extra):
    body = {"page_id": page_id, "question": q, **({"thread_id": thread_id} if thread_id else {}), **extra}
    return dict(parse_sse(client.post("/v1/chat", json=body, headers=auth).text))


def state(thread_id):
    return asyncio.run(get_graph().aget_state({"configurable": {"thread_id": thread_id}}))


def converse(client, auth, fake_llm, turns: int):
    """`turns` questions in one conversation → (page_id, thread_id)."""
    fake_llm.answers = [f"Answer number {i} [c0]." for i in range(turns)]
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    thread = None
    for i in range(turns):
        done = chat(client, auth, page_id, f"Question number {i} about the plans?", thread)["done"]
        thread = done["thread_id"]
    return page_id, thread


def test_short_conversations_are_quoted_word_for_word(client, auth, fake_llm, small_model):
    _, thread = converse(client, auth, fake_llm, SUMMARIZE_AFTER // 2)  # 10 messages: not more than the limit
    assert not any(c[0] == "summarize" for c in small_model.calls)
    assert not state(thread).values.get("memory_summary")


def test_older_turns_are_folded_into_a_summary(client, auth, fake_llm, small_model):
    turns = SUMMARIZE_AFTER // 2 + 1  # 12 messages → the oldest 6 are summarized
    page_id, thread = converse(client, auth, fake_llm, turns)
    assert small_model.calls.count(("summarize", str(2 * turns - KEEP_RECENT))) == 1
    values = state(thread).values
    assert values["summarized"] == 2 * turns - KEEP_RECENT
    assert values["memory_summary"] == f"summary of {2 * turns - KEEP_RECENT} turns"
    assert len(values["messages"]) == 2 * turns  # nothing deleted

    # the next prompt: system, the recap exchange, the recent turns, the question
    fake_llm.answers = ["Next answer [c0]."]
    chat(client, auth, page_id, "And one more question about plans?", thread)
    prompt = fake_llm[-1]
    assert prompt[0].type == "system" and "summary of" not in prompt[0].content  # never with system authority
    assert prompt[1].type == "human" and prompt[1].content == RECAP_QUESTION
    assert prompt[2].type == "ai" and prompt[2].content.startswith("summary of")
    texts = [str(m.content) for m in prompt]
    assert not any("Question number 0 " in t for t in texts)  # summarized, not quoted
    assert any("Question number 5 " in t for t in texts)  # recent, quoted


def test_the_summary_keeps_growing_from_the_last_one(client, auth, fake_llm, small_model):
    # the first fold at 12 messages (keeps 6), the next once 11 more are pending: 6 + 11 = 17 → turn 9 (18 messages)
    _, thread = converse(client, auth, fake_llm, 9)
    folds = [c for c in small_model.calls if c[0] == "summarize"]
    assert len(folds) == 2
    values = state(thread).values
    assert values["summarized"] == 18 - KEEP_RECENT
    assert values["memory_summary"].endswith("after: summary of 6 turns")  # merged with the earlier summary


def test_a_failed_summary_changes_nothing_and_is_retried(client, auth, fake_llm, small_model):
    small_model.summary_error = RuntimeError("quota")
    page_id, thread = converse(client, auth, fake_llm, 6)
    assert not state(thread).values.get("memory_summary")  # the conversation still worked
    small_model.summary_error = None
    fake_llm.answers = ["Later answer [c0]."]
    done = chat(client, auth, page_id, "Another question about the plans?", thread)["done"]
    assert done["route"] == "page_qa"
    assert state(thread).values["memory_summary"].startswith("summary of")


def test_it_can_be_turned_off(client, auth, fake_llm, small_model, monkeypatch):
    monkeypatch.setattr(get_settings(), "memory_summary_enabled", False)
    _, thread = converse(client, auth, fake_llm, 7)
    assert not any(c[0] == "summarize" for c in small_model.calls)
    assert not state(thread).values.get("memory_summary")


def test_regenerate_still_works_after_a_summary(client, auth, fake_llm, small_model):
    page_id, thread = converse(client, auth, fake_llm, 6)  # summary made after turn 6
    fake_llm.answers = ["Seventh answer [c0].", "Seventh answer, again [c0]."]
    chat(client, auth, page_id, "Question number 6 about the plans?", thread)
    before = len(state(thread).values["messages"])
    done = chat(client, auth, page_id, "Question number 6 about the plans?", thread, regenerate=True)["done"]
    values = state(thread).values
    assert done["thread_id"] == thread
    assert len(values["messages"]) == before  # replaced, not appended
    assert values["messages"][-1].content == "Seventh answer, again ."
    assert values["memory_summary"].startswith("summary of")
    assert not state(thread).next  # the conversation is complete, nothing pending


def test_a_cached_answer_leaves_the_conversation_complete(client, auth, fake_llm):
    fake_llm.answer = "Pro costs $12 per month [c0]."
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    chat(client, auth, page_id, "How much is Pro?")
    done = chat(client, auth, page_id, "How much is Pro?")["done"]
    assert done["cached"] is True
    assert not state(done["thread_id"]).next  # nothing left to run (no half-finished turn)
