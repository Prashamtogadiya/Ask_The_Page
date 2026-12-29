"""The knowledge graph of a conversation (Phase C, C4): structure from the data, meaning from the helper model
(faked here: deterministic), communities of topics, isolation between users, and forgetting.

Runs on the in-memory graph; with NEO4J_TEST_URI set (e.g. bolt://127.0.0.1:7687, the compose service, password in
NEO4J_TEST_PASSWORD) the same tests run on Neo4j too: every Cypher template is checked against the reference."""

import datetime as dt
import os
import re

import pytest

import app.graph.build as build_module
from app.graph.build import build_thread_graph, match_replies, resolver
from app.graph.extract import DecisionOut, EntityOut, SessionFacts, TopicOut
from app.graph.memory_store import MemoryGraph
from app.graph.store import get_graph_store, person_key, set_graph_store
from app.principal import LOCAL, use_owner

T0 = dt.datetime(2026, 12, 20, 19, 0, tzinfo=dt.UTC)

STORES = ["memory"] + (["neo4j"] if os.environ.get("NEO4J_TEST_URI") else [])


@pytest.fixture(params=STORES)
async def graph(request):
    if request.param == "memory":
        store = MemoryGraph()
    else:
        from app.graph.neo4j_store import Neo4jStore

        store = Neo4jStore(
            os.environ["NEO4J_TEST_URI"], "neo4j", os.environ.get("NEO4J_TEST_PASSWORD", "askthepage-graph")
        )
        assert await store.ping()
    set_graph_store(store)
    yield store
    set_graph_store(None)
    if request.param == "neo4j":
        for owner in (LOCAL, "someone-else"):
            await store.delete_owner(owner)
        await store.close()


async def fake_extract(title: str, lines: list[str], known_topics: list[str] | None = None) -> SessionFacts:
    """A stand-in for the helper model: topics by keyword, decisions from 'agreed'/'decided', names as entities."""
    parsed = [re.match(r"#(\d+) \[[^\]]*\] ([^:]+): (.*)", line).groups() for line in lines]
    topics, decisions, entities = [], [], {}
    for word, name in (("dinner", "Dinner plans"), ("budget", "Q4 budget"), ("goa", "Goa trip")):
        nos = [int(n) for n, _, text in parsed if word in text.casefold()]
        if nos:
            topics.append(TopicOut(name=name, messages=nos))
    for n, sender, text in parsed:
        if re.search(r"\b(agreed|decided)\b", text, re.I):
            decisions.append(DecisionOut(text=text, decided_by=[sender], message=int(n)))
        for who in ("Zoe", "Riya"):
            if who in text:
                entities.setdefault(who, EntityOut(name=who, kind="person", messages=[])).messages.append(int(n))
    return SessionFacts(
        summary=f"About {', '.join(t.name for t in topics) or 'nothing much'}.",
        topics=topics,
        decisions=decisions,
        entities=list(entities.values()),
    )


def message(i, sender, text, minutes, **kw):
    return {
        "id": f"m{i}",
        "sender": sender,
        "text": text,
        "time": (T0 + dt.timedelta(minutes=minutes)).isoformat(),
        "from_me": sender == "You",
        **kw,
    }


DAY = 24 * 60
CHAT = {
    "url": "https://web.whatsapp.com/",
    "title": "Family",
    "site": "whatsapp",
    "timezone": "UTC",
    "oldest_reached": True,
    "messages": [
        # session 0: dinner and the budget
        message(0, "Riya Sharma", "Shall we do dinner on Friday?", 0),
        message(1, "Amit", "Dinner Friday works for me", 1),
        message(
            2,
            "You",
            "Agreed, dinner on Friday at 8",
            2,
            reply_to={"sender": "Riya Sharma", "text": "Shall we do dinner on Friday?"},
        ),
        message(3, "Riya Sharma", "Also the Q4 budget is due", 3),
        message(4, "Amit", "@Riya I'll draft the budget", 4, mentions=["Riya"]),
        # session 1, next day: the budget and dinner again
        message(5, "Amit", "Budget draft is ready", DAY),
        message(
            6,
            "Riya Sharma",
            "Looks good, decided: we approve the budget",
            DAY + 1,
            reply_to={"sender": "Amit", "text": "Budget draft is ready"},
        ),
        message(7, "You", "Who books the restaurant for dinner?", DAY + 2),
        message(8, "Riya Sharma", "Zoe from finance will review the budget too", DAY + 3),
        # session 2, a week later: something else entirely
        message(9, "Amit", "Goa trip in March?", 7 * DAY),
        message(10, "You", "Goa sounds great", 7 * DAY + 1, reply_to={"sender": "Amit", "text": "Goa trip in March?"}),
    ],
}


async def _ingest_and_build(client, auth, monkeypatch) -> tuple[str, dict]:
    monkeypatch.setattr(build_module, "extract_session", fake_extract)
    res = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()
    assert res["graph_job"]  # queued for the background worker
    summary = await build_thread_graph(res["page_id"])
    return res["page_id"], summary


async def test_the_graph_of_a_conversation(client, auth, graph, monkeypatch):
    pid, summary = await _ingest_and_build(client, auth, monkeypatch)
    assert summary == {
        "people": 3, "messages": 11, "sessions": 3, "replies": 3, "topics": 3, "decisions": 2, "entities": 2,
        "communities": 2, "sessions_unread": 0,
    }  # fmt: skip
    q = lambda name, **p: graph.query(LOCAL, pid, name, p)  # noqa: E731

    people = await q("people")
    assert [(r["person"], r["messages"]) for r in people] == [("Riya Sharma", 4), ("Amit", 4), ("You", 3)]
    assert {r["person"]: (r["replies_given"], r["replies_received"]) for r in people} == {
        "Riya Sharma": (1, 1), "Amit": (0, 2), "You": (2, 0),
    }  # fmt: skip
    assert sorted((r["from"], r["to"], r["replies"]) for r in await q("reply_pairs")) == [
        ("Riya Sharma", "Amit", 1), ("You", "Amit", 1), ("You", "Riya Sharma", 1),
    ]  # fmt: skip

    decisions = await q("decisions")
    assert [(d["by"], d["message"], d["session"]) for d in decisions] == [(["You"], 2, 0), (["Riya Sharma"], 6, 1)]
    assert [d["decision"] for d in await q("decisions", topic="budget")] == [
        "Looks good, decided: we approve the budget"
    ]

    topics = {r["topic"]: r for r in await q("topics")}
    assert (topics["Q4 budget"]["sessions"], topics["Q4 budget"]["messages"]) == (2, 5)
    assert topics["Dinner plans"]["community"] == topics["Q4 budget"]["community"] != topics["Goa trip"]["community"]

    discussions = await q("discussions")  # dinner + budget always came up together: one discussion; Goa another
    assert [sorted(d["topics"]) for d in discussions] == [["Dinner plans", "Q4 budget"], ["Goa trip"]]
    assert discussions[0]["summaries"][0] == "About Dinner plans, Q4 budget."

    assert [r["topic"] for r in await q("person_topics", person=person_key("Amit"))] == [
        "Q4 budget",
        "Dinner plans",
        "Goa trip",
    ]
    assert [s["summary"] for s in await q("sessions")] == [
        "About Dinner plans, Q4 budget.",
        "About Dinner plans, Q4 budget.",
        "About Goa trip.",
    ]
    entities = {e["entity"]: e for e in await q("entities")}
    assert (
        entities["Riya"]["in_chat_as"] == "Riya Sharma" and entities["Zoe"]["in_chat_as"] is None
    )  # Zoe isn't in the chat


async def test_one_user_never_sees_another_users_graph_and_forgetting_removes_it(client, auth, graph, monkeypatch):
    pid, _ = await _ingest_and_build(client, auth, monkeypatch)
    with use_owner("someone-else"):
        assert await graph.query("someone-else", pid, "people") == []
    if graph.name == "memory":  # through the API: forgetting the chat removes its graph
        assert client.delete(f"/v1/pages/{pid}", headers=auth).status_code == 200
    else:  # the test client runs the app on another event loop than the Neo4j driver's: call the same step here
        from app.graph import forget_in_graph

        await forget_in_graph(thread=pid)
    assert await graph.query(LOCAL, pid, "people") == []  # gone from the graph with the chat


async def test_a_graph_query_is_a_fixed_template_never_free_text(graph):
    with pytest.raises(ValueError, match="unknown graph query"):
        await graph.query(LOCAL, "t", "MATCH (n) DETACH DELETE n")


async def test_without_a_graph_database_chats_still_work(client, auth):
    assert get_graph_store() is None
    res = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()
    assert res["page_id"] and res["graph_job"] is None


def test_names_resolve_to_the_chats_people():
    resolve = resolver([{"key": "riya sharma"}, {"key": "amit"}, {"key": "amit kumar"}])
    assert resolve("Riya") == "riya sharma" and resolve("@Riya Sharma") == "riya sharma"
    assert resolve("amit") == "amit"  # exact first
    assert resolve("Zoe") is None and resolve("") is None


def test_replies_are_matched_from_the_quoted_text():
    rows = [
        {
            "msg_no": 0,
            "sender": "Riya",
            "body": "Shall we do dinner on Friday? It's been a while",
            "reply_to_text": None,
            "reply_to_sender": None,
        },
        {"msg_no": 1, "sender": "Amit", "body": "Dinner Friday works", "reply_to_text": None, "reply_to_sender": None},
        {
            "msg_no": 2,
            "sender": "You",
            "body": "Agreed",
            "reply_to_text": "Shall we do dinner on Friday? It's…",
            "reply_to_sender": "Riya",
        },
        {
            "msg_no": 3,
            "sender": "You",
            "body": "Which one?",
            "reply_to_text": "something nobody said",
            "reply_to_sender": None,
        },
    ]
    resolve = resolver([{"key": "riya"}, {"key": "amit"}, {"key": "you"}])
    assert match_replies(rows, resolve) == [(2, 0)]  # a shortened quote still matches; an unknown one doesn't


async def test_each_session_is_told_the_topic_names_of_the_ones_before(client, auth, monkeypatch):
    """So one subject keeps one name across days (the model said 'budget' on day 1, 'budget draft' on day 2)."""
    set_graph_store(MemoryGraph())
    seen: list[list[str]] = []

    async def recording(title, lines, known_topics=None):
        seen.append(list(known_topics or []))
        return await fake_extract(title, lines)

    monkeypatch.setattr(build_module, "extract_session", recording)
    try:
        pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
        await build_thread_graph(pid)
    finally:
        set_graph_store(None)
    assert seen == [[], ["Dinner plans", "Q4 budget"], ["Dinner plans", "Q4 budget"]]


async def test_a_rate_limited_session_is_waited_for_not_skipped(client, auth, monkeypatch):
    """Free helper models allow ~10 calls a minute; a long chat's sessions must wait, not lose their topics."""
    from app.agent.providers import ProviderError

    set_graph_store(MemoryGraph())
    calls = {"n": 0}

    async def limited_once(title, lines, known_topics=None):
        calls["n"] += 1
        if calls["n"] == 1:
            raise ProviderError("groq", "rate_limit", 429, 0.01)
        return await fake_extract(title, lines)

    async def no_wait(_s):
        return None

    monkeypatch.setattr(build_module, "extract_session", limited_once)
    monkeypatch.setattr(build_module.asyncio, "sleep", no_wait)
    try:
        pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
        summary = await build_thread_graph(pid)
    finally:
        set_graph_store(None)
    assert summary["sessions_unread"] == 0 and summary["topics"] == 3 and calls["n"] == 4  # 3 sessions + 1 retry
