"""Answers about a chat that need its records (Phase C, C5): the planner (faked here) picks lookups, they run against
the messages table and the graph, and their results join the excerpts with working citations."""

import datetime as dt
from types import SimpleNamespace

import pytest

import app.chat.lookup as lookup_module
import app.graph.build as build_module
from app.chat.lookup import DayMeant, Lookup, LookupPlan, days_meant, named_day, parse_when, plan_messages
from app.graph.build import build_thread_graph
from app.graph.memory_store import MemoryGraph
from app.graph.store import set_graph_store
from tests.test_api import parse_sse
from tests.test_knowledge_graph import CHAT, fake_extract

UTC = dt.UTC


def test_dates_become_a_window_in_the_users_time_zone():
    ist = dt.timezone(dt.timedelta(hours=5, minutes=30))
    assert parse_when("2026-12-21", ist, end=False) == dt.datetime(2026, 12, 21, tzinfo=ist)
    assert parse_when("2026-12-21", ist, end=True) == dt.datetime(2026, 12, 22, tzinfo=ist)  # the whole day
    assert parse_when("2026-12-21T14:30", UTC, end=False) == dt.datetime(2026, 12, 21, 14, 30, tzinfo=UTC)
    assert parse_when("next tuesday", UTC, end=False) is None and parse_when(None, UTC, end=False) is None


@pytest.fixture
def plan(monkeypatch):
    """Set plan.lookups to what the planner should return; records each question it was asked."""

    class Planner:
        lookups: list[Lookup] = []
        asked: list[str] = []

        async def __call__(self, question, page):
            self.asked.append(question)
            return LookupPlan(lookups=self.lookups)

    p = Planner()
    monkeypatch.setattr(lookup_module, "plan_lookups", p)
    return p


def portal_build(pid: str) -> None:
    """Build the graph from a sync test (the test client owns no event loop we could await on)."""
    from anyio.from_thread import start_blocking_portal

    with start_blocking_portal() as portal:
        portal.call(build_thread_graph, pid)


def _ask(client, auth, pid, q):
    events = parse_sse(client.post("/v1/chat", json={"page_id": pid, "question": q, "fresh": True}, headers=auth).text)
    return dict(events), events


def test_who_sent_the_most_uses_the_counts(client, auth, fake_llm, plan):
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    plan.lookups = [Lookup(tool="people")]
    fake_llm.answer = "Riya Sharma and Amit sent the most, 4 each [c3]."
    done, _ = _ask(client, auth, pid, "Who sent the most messages?")
    assert done["done"]["context"]["strategy"].endswith("+records")
    user = fake_llm[-1][-1].content
    assert "Messages per person (11 in all):" in user and "- Riya Sharma: 4 messages, first 2026-12-20 19:00" in user


def test_one_persons_messages_on_a_day_bring_in_the_chunks_that_hold_them(client, auth, fake_llm, plan):
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    plan.lookups = [Lookup(tool="messages", sender="amit", since="2026-12-21", until="2026-12-21")]
    fake_llm.answer = "Amit said the budget draft is ready [c1]."
    done, events = _ask(client, auth, pid, "What did Amit say on Dec 21?")
    user = fake_llm[-1][-1].content
    assert "Messages by Amit from 2026-12-21 (Monday) to 2026-12-21 (Monday): exactly 1 in the chat." in user
    assert "Amit: Budget draft is ready" in user  # the chunk holding it is in the excerpts
    assert dict(events)["citations"]  # cited like any excerpt


def test_decisions_come_from_the_graph(client, auth, fake_llm, plan, monkeypatch):
    set_graph_store(MemoryGraph())
    monkeypatch.setattr(build_module, "extract_session", fake_extract)
    try:
        pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
        portal_build(pid)  # in the app a background job builds it; here, directly
        plan.lookups = [Lookup(tool="decisions", topic="budget")]
        fake_llm.answer = "You approved the budget [c2]."
        _ask(client, auth, pid, "What did we decide about the budget?")
    finally:
        set_graph_store(None)
    user = fake_llm[-1][-1].content
    assert "Decisions:" in user and "Looks good, decided: we approve the budget (by Riya Sharma)" in user


def test_someone_not_in_the_chat_is_said_to_be_missing(client, auth, fake_llm, plan):
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    plan.lookups = [Lookup(tool="messages", sender="Zoe")]
    _ask(client, auth, pid, "What did Zoe say?")
    assert "No one called 'Zoe' is in this chat." in fake_llm[-1][-1].content


def test_without_the_graph_it_says_so_and_still_answers(client, auth, fake_llm, plan):
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    plan.lookups = [Lookup(tool="topics")]
    done, _ = _ask(client, auth, pid, "What were the main topics?")
    assert "graph isn't available here" in fake_llm[-1][-1].content and done["done"]["route"]


def test_nothing_to_look_up_changes_nothing(client, auth, fake_llm, plan):
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    plan.lookups = []
    done, _ = _ask(client, auth, pid, "Where are we having dinner?")
    assert "+records" not in done["done"]["context"]["strategy"] and plan.asked == ["Where are we having dinner?"]


def test_lookups_only_for_chats(client, auth, fake_llm, plan):
    from tests.test_api import SMALL

    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    _ask(client, auth, pid, "How much is Pro?")
    assert plan.asked == []


def test_on_a_chat_this_chat_means_the_conversation_not_small_talk(client, auth, fake_llm, plan, monkeypatch):
    """The eval found it: the router called "Who sent the most messages in this chat?" small talk."""
    import app.agent.llm as llm_module

    async def small_talk(question, history):
        return "chitchat"

    monkeypatch.setattr(llm_module, "classify_route", small_talk)
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    plan.lookups = [Lookup(tool="people")]
    done, _ = _ask(client, auth, pid, "Who sent the most messages in this chat?")
    assert done["done"]["route"] == "page_qa" and "Messages per person" in fake_llm[-1][-1].content
    done, _ = _ask(client, auth, pid, "thanks!")  # a real pleasantry is still one (the rules see it first)
    assert done["done"]["route"] == "chitchat"


def test_counting_one_persons_messages_is_exact_even_past_the_excerpt_cap(client, auth, fake_llm, plan):
    from tests.test_chats import chat_body

    pid = client.post("/v1/chats/ingest", json=chat_body(300), headers=auth).json()["page_id"]
    plan.lookups = [Lookup(tool="messages", sender="Amit")]
    _ask(client, auth, pid, "How many messages did Amit send?")
    user = fake_llm[-1][-1].content
    assert "Messages by Amit: exactly 100 in the chat; the excerpts hold the first 40." in user


@pytest.fixture
def tuesday(monkeypatch):
    """Today is Tuesday 2026-12-29."""

    class Now(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 12, 29, 10, 0, tzinfo=tz)

    monkeypatch.setattr("app.chat.lookup.dt.datetime", Now)


def _page(last="2026-12-27T19:41:00+00:00"):
    return SimpleNamespace(metadata={"chat": {"participants": ["Meera"], "timezone": "UTC", "last": last}})


@pytest.mark.parametrize(
    ("question", "days"),
    [
        ("What did Meera say on Saturday?", [("Saturday", "2026-12-26", True)]),
        ("what did we discuss last monday", [("Monday", "2026-12-28", True)]),
        ("Anything on Tuesday?", [("Tuesday", "2026-12-29", True)]),  # today counts
        ("What happened since Friday?", [("Friday", "2026-12-25", False)]),  # one end of a window
        ("Did Friday or Saturday work?", [("Friday", "2026-12-25", True), ("Saturday", "2026-12-26", True)]),
        ("Who is free next Saturday, and every Sunday?", []),  # not in the past
        ("What about Mondays?", []),
        ("What did Meera say on December 26?", []),
    ],
)
def test_weekdays_become_dates_in_code_not_in_the_model(tuesday, question, days):
    """The helper model took "Saturday" for Thursday 2026-12-24, and the answer was "nothing on a Saturday"."""
    page = _page()
    assert [(d.name, d.date.isoformat(), d.exact) for d in days_meant(question, page)] == days
    system = plan_messages(question, page)[0].content
    assert all(f"In this question {name} is {date}." in system for name, date, _ in days)


def test_an_old_chat_counts_back_from_its_own_last_day(tuesday):
    (day,) = days_meant("What did Meera say on Saturday?", _page(last="2024-05-16T10:00:00+00:00"))  # a Thursday
    assert day.date == dt.date(2024, 5, 11)
    assert days_meant("on Saturday", _page(last=None))[0].date == dt.date(2026, 12, 26)  # unknown: from today


def test_a_day_asked_about_wins_over_the_models_date(client, auth, fake_llm, plan, monkeypatch):
    pid = client.post("/v1/chats/ingest", json=CHAT, headers=auth).json()["page_id"]
    monkeypatch.setattr(lookup_module, "days_meant", lambda q, p: [DayMeant("Monday", dt.date(2026, 12, 21), True)])
    plan.lookups = [Lookup(tool="messages", sender="amit", since="2026-12-19", until="2026-12-19")]  # wrong day
    _ask(client, auth, pid, "What did Amit say on Monday?")
    user = fake_llm[-1][-1].content
    assert "Monday in the question is 2026-12-21." in user
    assert "Messages by Amit from 2026-12-21 (Monday) to 2026-12-21 (Monday): exactly 1 in the chat." in user


def test_dates_are_named(tuesday):
    assert named_day("2026-12-26") == "2026-12-26 (Saturday)" and named_day(dt.date(2026, 12, 29)).endswith("(Tuesday)")
    assert named_day("2026-12-26T14:00") == "2026-12-26T14:00"  # a time stays as it is
