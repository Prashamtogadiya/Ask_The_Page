"""Web search with human approval: offer → interrupt → resume (approve / edit / reject), and every way it fails."""

import asyncio

import pytest

import app.tools.web_search as web_module
from app.agent.graph import _WEB, get_graph, web_query_from
from app.config import get_settings
from app.tools.web_search import WebResult, WebSearchError
from tests.test_api import SMALL, parse_sse


def ask(client, auth, page_id, q):
    """These tests are about approving a search first: the user's "ask before searching the web" setting."""
    body = {"page_id": page_id, "question": q, "ask_before_web": True}
    return parse_sse(client.post("/v1/chat", json=body, headers=auth).text)


RESULTS = [
    WebResult(
        "w1",
        "pgvector releases",
        "https://github.com/pgvector/pgvector/releases",
        "Version 0.8.0 was released in 2025.",
    ),
    WebResult("w2", "Changelog", "https://example.com/changelog", "0.8.0 added iterative index scans."),
]


@pytest.fixture
def web(monkeypatch):
    """Web search on, with a fake Tavily that records queries."""
    monkeypatch.setattr(get_settings(), "web_search_enabled", True)
    monkeypatch.setattr(web_module, "web_search_available", lambda: True)
    monkeypatch.setattr("app.agent.graph.web_search_available", lambda: True)

    class FakeSearch(list):
        results = RESULTS
        error: WebSearchError | None = None

    calls = FakeSearch()

    async def fake(query, max_results):
        calls.append(query)
        if calls.error:
            raise calls.error
        return list(calls.results)

    monkeypatch.setattr(web_module, "search_impl", fake)
    return calls


def resume(client, auth, page_id, thread_id, action, query=None):
    body = {
        "page_id": page_id,
        "thread_id": thread_id,
        "action": action,
        **({"query": query} if query is not None else {}),
    }
    return parse_sse(client.post("/v1/chat/resume", json=body, headers=auth).text)


def names(events):
    return [n for n, _ in events]


def page(client, auth):
    return client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]


# ---------------------------------------------------------------- routing
@pytest.mark.parametrize(
    ("q", "is_web", "query"),
    [
        ("search the web for pgvector 0.8 release date", True, "pgvector 0.8 release date"),
        ("Can you look this up online?", True, ""),
        ("google the latest FastAPI version", True, "the latest FastAPI version"),
        ("what does the web say about HNSW?", True, None),
        ("do a web search: rust 2026 edition", True, "rust 2026 edition"),
        ("search this page for pricing", False, None),
        ("What is the price?", False, None),
        ("Is this page reliable?", False, None),
    ],
)
def test_web_rules(q, is_web, query):
    assert bool(_WEB.search(q)) is is_web
    if query is not None:
        assert web_query_from(q) == query


# ---------------------------------------------------------------- the main path
def test_page_doesnt_say_then_approved_search(client, auth, fake_llm, web):
    fake_llm.answers = ["This page doesn't say.", "Version 0.8.0 came out in 2025 [w1]."]
    pid = page(client, auth)
    ev = ask(client, auth, pid, "When was pgvector 0.8 released?")
    approval = dict(ev)["approval_required"]
    assert approval["kind"] == "web_search" and approval["reason"] == "page_doesnt_say"
    assert approval["query"] == "When was pgvector 0.8 released?"
    done = dict(ev)["done"]
    assert done["awaiting_approval"] is True and not web  # nothing searched before approval

    ev = resume(client, auth, pid, done["thread_id"], "approve", "pgvector 0.8 release date")
    assert web == ["pgvector 0.8 release date"]  # the user's edited query, exactly
    assert "".join(d["text"] for n, d in ev if n == "token") == "Version 0.8.0 came out in 2025 [w1]."
    cites = dict(ev)["citations"]
    assert cites == [
        {
            "id": "w1",
            "kind": "web",
            "chunk_no": 1,
            "heading_path": "pgvector releases",
            "quote": "Version 0.8.0 was released in 2025.",
            "url": "https://github.com/pgvector/pgvector/releases",
            "title": "pgvector releases",
        }
    ]
    done = dict(ev)["done"]
    assert done["awaiting_approval"] is False and done["context"]["strategy"] == "web"
    assert done["context"]["search_query"] == "pgvector 0.8 release date"
    # the web results reached the model as untrusted data
    prompt = fake_llm[-1][-1].content
    assert 'Web results for "pgvector 0.8 release date"' in prompt and "<<<UNTRUSTED_WEB_" in prompt
    assert "[w2] Changelog" in prompt
    # memory: question, page answer, web answer (markers stripped)
    msgs = get_graph().get_state({"configurable": {"thread_id": done["thread_id"]}}).values["messages"]
    assert [m.content for m in msgs][-1] == "Version 0.8.0 came out in 2025 ."


@pytest.mark.parametrize("ask_before", [True, False])
def test_a_private_chat_goes_to_the_web_only_when_the_question_asks(client, auth, fake_llm, web, ask_before):
    """ "when he last sent any creds?" about a Teams chat went to a web search by itself (2026-12-29)."""
    chat = {
        "url": "https://teams.example/",
        "title": "Project",
        "site": "generic",
        "messages": [
            {"id": f"m{i}", "sender": who, "text": f"Update {i} on the move", "time": f"2026-12-28T10:0{i}:00Z"}
            for i, who in enumerate(["Riya", "Amit", "Riya", "Amit"])
        ],
    }
    pid = client.post("/v1/chats/ingest", json=chat, headers=auth).json()["page_id"]
    fake_llm.answer = "This page doesn't say."
    body = {"page_id": pid, "question": "When did Riya last send any passwords?", "ask_before_web": ask_before}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert "approval_required" not in names(ev) and not web  # not offered, not searched
    assert "This page doesn't say." in "".join(d["text"] for n, d in ev if n == "token")
    fake_llm.answer = "Version 0.8.0 came out in 2025 [w1]."
    body = {"page_id": pid, "question": "search the web for pgvector 0.8 release date", "ask_before_web": ask_before}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert ("approval_required" in names(ev)) if ask_before else (list(web) == ["pgvector 0.8 release date"])


def test_an_automatic_search_starts_its_own_paragraph(client, auth, fake_llm, web):
    """It read "This page doesn't say.Version 0.8.0 came out …": two answers run together."""
    fake_llm.answers = ["This page doesn't say.", "Version 0.8.0 came out in 2025 [w1]."]
    pid = page(client, auth)
    body = {"page_id": pid, "question": "When was pgvector 0.8 released?", "ask_before_web": False}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert web and "approval_required" not in names(ev)
    text = "".join(d["text"] for n, d in ev if n == "token")
    assert text == "This page doesn't say.\n\nVersion 0.8.0 came out in 2025 [w1]."


def test_rejected_search_ends_quietly(client, auth, fake_llm, web):
    fake_llm.answer = "This page doesn't say."
    pid = page(client, auth)
    done = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]
    ev = resume(client, auth, pid, done["thread_id"], "reject")
    assert "token" not in names(ev) and "citations" not in names(ev) and not web
    assert dict(ev)["done"]["web_decision"] == "rejected" and dict(ev)["done"]["awaiting_approval"] is False


def test_explicit_request_asks_first_and_skips_the_page(client, auth, fake_llm, web):
    fake_llm.answer = "Rust 2026 is out [w1]."
    pid = page(client, auth)
    ev = ask(client, auth, pid, "search the web for rust 2026 edition")
    assert dict(ev)["approval_required"]["query"] == "rust 2026 edition"
    assert dict(ev)["approval_required"]["reason"] == "asked"
    assert len(fake_llm) == 0 and "token" not in names(ev)  # no page answer was generated
    ev = resume(client, auth, pid, dict(ev)["done"]["thread_id"], "approve")
    assert web == ["rust 2026 edition"] and dict(ev)["done"]["route"] == "web"


# ---------------------------------------------------------------- resume misuse
def test_resume_needs_a_pending_approval_for_that_page(client, auth, fake_llm, web):
    fake_llm.answer = "This page doesn't say."
    pid = page(client, auth)
    other = client.post(
        "/v1/pages/ingest", json={**SMALL, "url": "https://x.com/2", "markdown": "Other page text here."}, headers=auth
    )
    tid = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]["thread_id"]
    assert dict(resume(client, auth, other.json()["page_id"], tid, "approve"))["error"]["code"] == "nothing_pending"
    assert dict(resume(client, auth, pid, "no-such-thread", "approve"))["error"]["code"] == "nothing_pending"
    assert "done" in names(resume(client, auth, pid, tid, "approve"))
    assert dict(resume(client, auth, pid, tid, "approve"))["error"]["code"] == "nothing_pending"  # twice
    assert len(web) == 1


def test_new_question_discards_a_pending_approval(client, auth, fake_llm, web):
    fake_llm.answers = ["This page doesn't say.", "Python 3.11 or newer [c0]."]
    pid = page(client, auth)
    tid = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]["thread_id"]
    ev = parse_sse(
        client.post("/v1/chat", json={"page_id": pid, "question": "Which Python?", "thread_id": tid}, headers=auth).text
    )
    assert dict(ev)["done"]["awaiting_approval"] is False
    assert dict(resume(client, auth, pid, tid, "approve"))["error"]["code"] == "nothing_pending" and not web


def test_resume_validates_input(client, auth):
    r = client.post("/v1/chat/resume", json={"page_id": "p", "thread_id": "t", "action": "maybe"}, headers=auth)
    assert r.status_code == 422
    r = client.post(
        "/v1/chat/resume",
        json={"page_id": "p", "thread_id": "t", "action": "approve", "query": "x" * 301},
        headers=auth,
    )
    assert r.status_code == 422
    assert (
        client.post("/v1/chat/resume", json={"page_id": "p", "thread_id": "t", "action": "approve"}).status_code == 401
    )


def test_concurrent_runs_on_one_conversation_are_refused():
    from app.api import chat as chat_module

    async def scenario():
        from app.repository import get_repository

        # another instance holds the conversation's lease: this one refuses at once
        await get_repository().acquire_lease("thread:t-busy", "another-instance", 60)
        return [ev async for ev in chat_module._locked("t-busy", _never())]

    async def _never():
        raise AssertionError("must not run")
        yield

    events = asyncio.run(scenario())
    assert events[0].event == "error" and events[0].data["code"] == "busy"


# ---------------------------------------------------------------- failures
@pytest.mark.parametrize(
    ("error", "text"),
    [
        (WebSearchError("auth", "Web search isn't set up correctly (check TAVILY_API_KEY)."), "check TAVILY_API_KEY"),
        (WebSearchError("quota", "The web search limit is reached for now."), "limit is reached"),
        (WebSearchError("failed", "The web search took too long."), "took too long"),
    ],
)
def test_search_failures_are_explained(client, auth, fake_llm, web, error, text):
    fake_llm.answer = "This page doesn't say."
    pid = page(client, auth)
    tid = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]["thread_id"]
    web.error = error
    ev = resume(client, auth, pid, tid, "approve")
    said = "".join(d["text"] for n, d in ev if n == "token")
    assert said.startswith("I couldn't search the web:") and text in said and "done" in names(ev)
    assert len(fake_llm) == 1  # no web answer was generated


def test_no_results(client, auth, fake_llm, web):
    fake_llm.answer = "This page doesn't say."
    web.results = []
    pid = page(client, auth)
    tid = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]["thread_id"]
    said = "".join(d["text"] for n, d in resume(client, auth, pid, tid, "approve") if n == "token")
    assert said == "The web search found nothing for “Who founded Acme?”."


def test_invented_web_citation_is_flagged(client, auth, fake_llm, web):
    fake_llm.answers = ["This page doesn't say.", "It is old [w9]."]
    pid = page(client, auth)
    tid = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]["thread_id"]
    ev = resume(client, auth, pid, tid, "approve")
    assert dict(ev)["citations"] == [] and any(d["type"] == "invalid_citations" for n, d in ev if n == "warning")


def test_only_links_found_in_the_sources_can_be_opened(client, auth, fake_llm, web, monkeypatch):
    monkeypatch.setattr(get_settings(), "defense_output", True)
    real = ["https://github.com/pgvector/pgvector/releases", "https://example.com/changelog"]
    made_up = ["https://example.com/?q=who-founded-acme", "https://evil.example/x"]
    fake_llm.answers = ["This page doesn't say.", f"See {' '.join(f'[a]({u})' for u in real + made_up)} [w1]."]
    pid = page(client, auth)
    tid = dict(ask(client, auth, pid, "Who founded Acme?"))["done"]["thread_id"]
    ev = resume(client, auth, pid, tid, "approve")
    assert dict(ev)["done"]["links"] == real
    assert any(d["type"] == "output_guard" for n, d in ev if n == "warning")


def test_without_tavily_nothing_is_offered(client, auth, fake_llm, monkeypatch):
    monkeypatch.setattr(get_settings(), "tavily_api_key", None)
    monkeypatch.setattr(get_settings(), "web_search_enabled", True)
    fake_llm.answer = "This page doesn't say."
    pid = page(client, auth)
    ev = ask(client, auth, pid, "Who founded Acme?")
    assert "approval_required" not in names(ev) and dict(ev)["done"]["awaiting_approval"] is False
    ev = ask(client, auth, pid, "search the web for acme founders")  # explicit: answered from the page, with a note
    assert any(d["type"] == "web_unavailable" for n, d in ev if n == "warning") and "approval_required" not in names(ev)


def _warnings(ev):
    return [d for n, d in ev if n == "warning" and d["type"] == "web_unavailable"]


def test_without_a_tavily_key_the_note_names_the_key_to_add(client, auth, fake_llm, monkeypatch):
    monkeypatch.setattr(get_settings(), "tavily_api_key", None)
    monkeypatch.setattr(get_settings(), "web_search_enabled", True)
    fake_llm.answer = "This page doesn't say."
    pid = page(client, auth)
    body = {"page_id": pid, "question": "Who founded Acme?"}
    tip = _warnings(parse_sse(client.post("/v1/chat", json=body, headers=auth).text))
    assert [w["reason"] for w in tip] == ["no_key"] and "Tavily key" in tip[0]["message"]  # page didn't say: a tip
    chat = {
        "url": "https://teams.example/",
        "title": "Project",
        "site": "generic",
        "messages": [{"id": "a", "sender": "Riya", "text": "Hello there", "time": "2026-12-28T10:00:00Z"}],
    }
    private = client.post("/v1/chats/ingest", json=chat, headers=auth).json()["page_id"]
    on_chat = {"page_id": private, "question": "Who founded Acme?"}  # a private chat never searches by itself: no tip
    assert _warnings(parse_sse(client.post("/v1/chat", json=on_chat, headers=auth).text)) == []
    body["question"] = "search the web for acme founders"
    note = _warnings(parse_sse(client.post("/v1/chat", json=body, headers=auth).text))
    assert len(note) == 1 and note[0]["reason"] == "no_key"  # one note, not the note and the tip
    assert note[0]["message"].startswith("Web search needs a Tavily key")
    fake_llm.answer = "Acme was founded in 1999 [c0]."
    body["question"] = "When was Acme founded?"
    assert _warnings(parse_sse(client.post("/v1/chat", json=body, headers=auth).text)) == []  # answered: no tip


def test_web_search_turned_off_by_the_user_says_so_and_never_nags(client, auth, fake_llm):
    off = {**auth, "X-Model-Web": "off"}
    fake_llm.answer = "This page doesn't say."
    pid = page(client, auth)
    body = {"page_id": pid, "question": "Who founded Acme?"}
    assert _warnings(parse_sse(client.post("/v1/chat", json=body, headers=off).text)) == []  # their choice: no tip
    body["question"] = "search the web for acme founders"
    note = _warnings(parse_sse(client.post("/v1/chat", json=body, headers=off).text))
    assert [w["reason"] for w in note] == ["off"] and "off in Settings" in note[0]["message"]


# ---------------------------------------------------------------- Tavily client
def test_tavily_result_parsing():
    from app.tools.web_search import _parse

    out = _parse(
        [
            {"title": "A", "url": "https://a.com/x", "content": "  first   result  "},
            {"title": "dup", "url": "https://a.com/x", "content": "duplicate url"},
            {"title": "bad", "url": "javascript:alert(1)", "content": "not a web link"},
            {"title": "", "url": "https://www.b.org/y", "content": "untitled"},
            {"title": "empty", "url": "https://c.com", "content": ""},
            "not a dict",
        ]
    )
    assert [(r.id, r.title, r.url, r.content) for r in out] == [
        ("w1", "A", "https://a.com/x", "first result"),
        ("w2", "b.org", "https://www.b.org/y", "untitled"),
    ]


def test_helper_model_output_never_reaches_the_user(client, auth, fake_llm, web, small_model, monkeypatch):
    """Regression: the verifier's JSON was streamed at the end of web answers."""
    from langchain_core.language_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    import app.agent.llm as llm_module
    from app.agent.llm import Verdict

    async def chatty_verifier(question, answer, context_text):
        helper = GenericFakeChatModel(messages=iter([AIMessage('{"verdict":"supported","unsupported_claims":[]}')]))
        await helper.ainvoke("check")  # a real model call inside a graph node, like the real verifier
        return Verdict(verdict="supported", unsupported_claims=[])

    monkeypatch.setattr(llm_module, "verify_answer", chatty_verifier)
    fake_llm.answers = ["This page doesn't say.", "Released in 2025 [w1]."]
    pid = page(client, auth)
    tid = dict(ask(client, auth, pid, "When was pgvector 0.8 released?"))["done"]["thread_id"]
    ev = resume(client, auth, pid, tid, "approve")
    assert "".join(d["text"] for n, d in ev if n == "token") == "Released in 2025 [w1]."
    assert dict(ev)["done"]["verdict"] == "supported"


# ---------------------------------------------------------------- searching without asking (the default)
def auto_ask(client, auth, page_id, q):
    return parse_sse(client.post("/v1/chat", json={"page_id": page_id, "question": q}, headers=auth).text)


def test_by_default_it_searches_straight_away_and_shows_each_step(client, auth, fake_llm, web, small_model):
    fake_llm.answer = "Version 0.8.0 came out in 2025 [w1]."
    pid = page(client, auth)
    events = auto_ask(client, auth, pid, "search the web for pgvector 0.8 release date")
    assert "approval_required" not in names(events)
    statuses = [d["message"] for n, d in events if n == "status"]
    assert statuses[:2] == ["Planning the search…", "Searching the web for “pgvector 0.8 release date”…"]
    assert any(s.startswith("Found 2 results (github.com, example.com)") for s in statuses)
    done = dict(events)["done"]
    assert done["web_decision"] == "auto" and done["route"] == "web" and not done["awaiting_approval"]
    assert [c["id"] for c in dict(events)["citations"]] == ["w1"]


def test_a_mixed_request_gets_clean_queries_and_the_page_too(client, auth, fake_llm, web, small_model):
    from app.agent.llm import WebPlan

    small_model.web_plan = WebPlan(queries=["India news 26 December 2026", "India current affairs December 2026"],
                                   uses_page=True)  # fmt: skip
    fake_llm.answer = "| Topic | Detail |\n|---|---|\n| Pro plan | $12 [c0] |\n| News | released [w1] |"
    pid = page(client, auth)
    events = auto_ask(
        client,
        auth,
        pid,
        "give me that in table format and what are current affairs in india last two days, do web search",
    )
    assert list(web) == ["India news 26 December 2026", "India current affairs December 2026"]  # not the sentence
    searched = [d["message"] for n, d in events if n == "status" and d["message"].startswith("Searching")]
    assert len(searched) == 2
    prompt = fake_llm[0][-1].content
    assert "Web results for" in prompt and "Excerpts of the page the user is reading" in prompt
    assert "give me that in table format" in prompt  # the answer still sees the whole question (the table)
    ids = sorted(c["id"] for c in dict(events)["citations"])
    assert ids == ["c0", "w1"]  # page and web facts, each cited


def test_duplicate_results_across_searches_are_merged(client, auth, fake_llm, web, small_model):
    from app.agent.llm import WebPlan

    small_model.web_plan = WebPlan(queries=["a query", "another query"], uses_page=False)
    fake_llm.answer = "Released in 2025 [w1]."
    pid = page(client, auth)
    events = auto_ask(client, auth, pid, "search the web for both things")
    found = next(d["message"] for n, d in events if n == "status" and d["message"].startswith("Found"))
    assert found.startswith("Found 2 results")  # both searches returned the same 2 pages


def test_when_planning_fails_the_question_itself_is_searched(client, auth, fake_llm, web, small_model, monkeypatch):
    import app.agent.llm as llm_module

    async def broken(*a, **k):
        raise RuntimeError("helper down")

    monkeypatch.setattr(llm_module, "plan_web_search", broken)
    fake_llm.answer = "Released in 2025 [w1]."
    pid = page(client, auth)
    auto_ask(client, auth, pid, "search the web for pgvector 0.8 release date")
    assert list(web) == ["pgvector 0.8 release date"]


def test_page_only_never_searches_and_says_why_without_nagging(client, auth, fake_llm, monkeypatch):
    """The composer's 'Page only' for one conversation: an explicit web request answers from the page, with its own
    note (not 'off in Settings', not 'add a Tavily key'); a question the page can't answer gets no tip either."""
    from pydantic import SecretStr

    monkeypatch.setattr(get_settings(), "web_search_enabled", True)  # web search really available (no fixture
    monkeypatch.setattr(get_settings(), "tavily_api_key", SecretStr("tvly-test-key-0123456789"))  # bypass)
    searched: list[str] = []

    async def fake(query, max_results):
        searched.append(query)
        return list(RESULTS)

    monkeypatch.setattr(web_module, "search_impl", fake)
    pid = page(client, auth)
    body = {"page_id": pid, "question": "search the web for acme founders", "page_only": True}
    events = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    notes = _warnings(events)
    assert [w["reason"] for w in notes] == ["page_only"] and "set to Page only" in notes[0]["message"]
    assert "approval_required" not in names(events) and searched == []
    fake_llm.answer = "This page doesn't say."
    body["question"] = "Who founded Acme?"
    assert _warnings(parse_sse(client.post("/v1/chat", json=body, headers=auth).text)) == []
    body["page_only"] = False  # the same question without it searches (not the page-only answer from the cache)
    body["question"] = "search the web for acme founders"
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert dict(ev)["done"]["route"] == "web"


# ---------------------------------------------------------------- a page that could hardly be read
def notes_in(ev):
    return [d for n, d in ev if n == "warning"]


@pytest.mark.parametrize(("little", "says"), [("empty", "almost no text"), ("drawn", "drawn as a picture")])
def test_a_page_that_could_hardly_be_read_says_so_and_asks_before_searching(client, auth, fake_llm, web, little, says):
    """A Claude artifact read as its menu was answered from five blog posts, without a word (2026-12-30)."""
    fake_llm.answers = ["This page doesn't say.", "Version 0.8.0 came out in 2025 [w1]."]
    pid = page(client, auth)
    body = {"page_id": pid, "question": "When was pgvector 0.8 released?", "little_text": little}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert not web and dict(ev)["approval_required"]["reason"] == "page_doesnt_say"
    assert [w["type"] for w in notes_in(ev)] == ["little_text"] and says in notes_in(ev)[0]["message"]
    done = dict(ev)["done"]
    assert done["awaiting_approval"] and done["web_decision"] != "auto"
    ev = resume(client, auth, pid, done["thread_id"], "approve")
    assert len(web) == 1 and notes_in(ev) == []  # said once
    # the page reads fine again: the next question searches by itself, as usual
    fake_llm.answers = ["This page doesn't say.", "Version 0.8.0 came out in 2025 [w1]."]
    body = {"page_id": pid, "question": "And who released pgvector 0.8, exactly?", "thread_id": done["thread_id"]}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert "approval_required" not in names(ev) and len(web) == 2


def test_a_page_that_could_hardly_be_read_still_answers_and_searches_when_told(client, auth, fake_llm, web):
    pid = page(client, auth)
    fake_llm.answer = "Pro costs $12 [c0]."
    body = {"page_id": pid, "question": "How much is Pro?", "little_text": "empty"}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert notes_in(ev) == [] and "approval_required" not in names(ev)  # it answered: nothing to say
    fake_llm.answer = "Version 0.8.0 came out in 2025 [w1]."
    body["question"] = "search the web for pgvector 0.8 release date"
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert list(web) == ["pgvector 0.8 release date"] and "approval_required" not in names(ev)


def test_without_web_search_the_note_is_about_the_page_not_about_a_key(client, auth, fake_llm, monkeypatch):
    monkeypatch.setattr(get_settings(), "web_search_enabled", False)
    fake_llm.answer = "This page doesn't say."
    body = {"page_id": page(client, auth), "question": "Who founded Acme?", "little_text": "empty"}
    ev = parse_sse(client.post("/v1/chat", json=body, headers=auth).text)
    assert [w["type"] for w in notes_in(ev)] == ["little_text"] and "approval_required" not in names(ev)
    assert client.post("/v1/chat", json={**body, "little_text": "maybe"}, headers=auth).status_code == 422


# ---------------------------------------------------------------- results the reader can read
KOREAN = (
    "Neo4j는 GraphRAG 패턴으로 “contextual subgraph retrieval”, “hybrid search” 등을 강조합니다. 다만 만능은 아닙니다."
)
ENGLISH = "This guide covers the graph construction pipeline and the hybrid query that combines vector and graph."
SPANISH = "Esta guía explica cómo construir el grafo y qué es la búsqueda que combina los vectores con el grafo."


def found(*contents):
    return [WebResult(f"w{i}", f"Result {i}", f"https://s{i}.example/", c) for i, c in enumerate(contents, 1)]


@pytest.mark.parametrize(
    ("question", "query", "kept"),
    [
        ("What is GraphRAG in this artifact?", "GraphRAG Neo4j", [1, 3, 5]),
        ("neo4j graphrag", "neo4j graphrag", [1, 3, 4, 5]),  # nobody's language: only another alphabet is left out
        ("¿Qué es GraphRAG y cómo se usa?", "GraphRAG", [1, 3, 4, 5]),
        ("GraphRAG가 무엇인가요?", "GraphRAG", [1, 2, 3, 5]),
        ("GraphRAG क्या है?", "GraphRAG", [1, 3, 5]),
        ("Find Korean articles about GraphRAG", "GraphRAG", [1, 2, 3, 4, 5]),
        ("What do people there say?", "GraphRAG 한국어 후기", [1, 2, 3, 5]),  # searched in Korean on purpose
    ],
)
def test_results_in_a_language_the_reader_knows(question, query, kept):
    from app.tools.language import readable_first

    results = found(ENGLISH, KOREAN, ENGLISH + " More.", SPANISH, ENGLISH + " And more of it.")
    assert [int(r.id[1:]) for r in readable_first(results, question, query)] == kept


def test_too_few_readable_results_keeps_the_others_last():
    from app.tools.language import readable_first

    assert [r.id for r in readable_first(found(KOREAN, ENGLISH, KOREAN), "What is GraphRAG?")] == ["w2", "w1", "w3"]
    assert readable_first([], "What is GraphRAG?") == []


def test_an_answer_cites_readable_results_and_as_many_as_before(client, auth, fake_llm, web, small_model):
    web.results = found(*[KOREAN, *[f"{ENGLISH} Part {i}." for i in range(7)]])
    fake_llm.answer = "It combines vector and graph [w1]."
    events = auto_ask(client, auth, page(client, auth), "search the web for what GraphRAG is")
    prompt = fake_llm[-1][-1].content
    assert "강조합니다" not in prompt and "Part 4." in prompt and "Part 5." not in prompt  # five, as set
    assert dict(events)["citations"][0]["url"] == "https://s2.example/"
