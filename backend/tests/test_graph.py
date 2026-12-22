"""Week 3: LangGraph agent behaviour — memory, routing, summary, verifier retry loop, feedback."""

from tests.test_api import SMALL, big_page


def chat(client, auth, page_id, q, thread_id=None):
    body = {"page_id": page_id, "question": q, **({"thread_id": thread_id} if thread_id else {})}
    from tests.test_api import parse_sse

    return parse_sse(client.post("/v1/chat", json=body, headers=auth).text)


def ingest(client, auth, page):
    return client.post("/v1/pages/ingest", json=page, headers=auth).json()["page_id"]


def test_memory_follow_up_sees_history_and_gets_rewritten(client, auth, fake_llm, small_model):
    page_id = ingest(client, auth, big_page())
    fake_llm.answers = ["Pro costs twelve dollars per month [c0].", "Again: twelve dollars a month [c0]."]
    first = dict(chat(client, auth, page_id, "How much does the Pro plan cost per month?"))
    thread = first["done"]["thread_id"]
    second = dict(chat(client, auth, page_id, "explain that again", thread_id=thread))
    assert second["done"]["thread_id"] == thread
    assert ("rewrite", "explain that again") in small_model.calls  # follow-up resolved with history
    assert second["done"]["context"]["search_query"] == "standalone: explain that again"
    prompt = fake_llm[1]  # second answer call: system, history..., question
    texts = [m.content for m in prompt]
    assert "How much does the Pro plan cost per month?" in texts  # previous question in memory
    assert any("twelve dollars per month" in t for t in texts[1:-1])  # previous answer in memory


def test_new_thread_has_no_memory(client, auth, fake_llm):
    page_id = ingest(client, auth, SMALL)
    chat(client, auth, page_id, "Which Python?")
    chat(client, auth, page_id, "And the price?")  # no thread_id → fresh conversation
    assert len(fake_llm[1]) == 2  # system + question only


def test_chitchat_skips_retrieval_and_citations(client, auth, fake_llm, small_model):
    page_id = ingest(client, auth, SMALL)
    fake_llm.answer = "You're welcome! Ask me anything about this page."
    events = dict(chat(client, auth, page_id, "thanks!"))
    assert events["done"]["route"] == "chitchat" and events["citations"] == []
    assert events["done"]["context"]["strategy"] == "none"
    assert not any(c[0] == "route" for c in small_model.calls)  # decided by rules, no LLM call


def test_ambiguous_meta_question_uses_router_model(client, auth, fake_llm, small_model):
    page_id = ingest(client, auth, SMALL)
    small_model.route = "chitchat"
    events = dict(chat(client, auth, page_id, "shall I move to the next page?"))
    assert ("route", "shall I move to the next page?") in small_model.calls
    assert events["done"]["route"] == "chitchat"


def test_summarize_spreads_over_the_page(client, auth, fake_llm):
    page_id = ingest(client, auth, big_page())
    events = dict(chat(client, auth, page_id, "Summarize this page"))
    assert events["done"]["route"] == "summarize" and events["done"]["context"]["strategy"] == "summary"
    chunks = events["done"]["context"]["chunks"]
    assert min(chunks) <= 1 and max(chunks) > 10  # covers start and later sections, not one topic


def test_unsupported_answer_triggers_one_wider_retry(client, auth, fake_llm, small_model):
    page_id = ingest(client, auth, big_page())
    small_model.verdicts = ["unsupported", "supported"]
    fake_llm.answers = ["Made-up claim [c0].", "Pro costs twelve dollars per month [c1]."]
    events = chat(client, auth, page_id, "How much does the Pro plan cost per month?")
    names = [n for n, _ in events]
    assert "answer_reset" in names  # the client clears the first answer
    done = dict(events)["done"]
    assert done["attempts"] == 1 and done["verdict"] == "supported"
    assert done["context"]["strategy"] == "hybrid"  # retry used BM25 + vector
    assert len(fake_llm) == 2 and "warning" not in names


def test_still_unsupported_after_retry_warns_low_confidence(client, auth, fake_llm, small_model):
    page_id = ingest(client, auth, big_page())
    small_model.verdicts = ["unsupported"]
    events = chat(client, auth, page_id, "How much does the Pro plan cost per month?")
    warnings = [d for n, d in events if n == "warning"]
    assert any(w["type"] == "low_confidence" for w in warnings)
    assert len(fake_llm) == 2  # exactly one retry, never a loop


def test_small_whole_page_answers_are_not_verified(client, auth, fake_llm, small_model):
    page_id = ingest(client, auth, SMALL)
    events = dict(chat(client, auth, page_id, "Which Python?"))
    assert events["done"]["verdict"] == "skipped"
    assert not any(c[0] == "verify" for c in small_model.calls)  # saves the small model's quota


def test_feedback_endpoint_without_tracing(client, auth):
    r = client.post("/v1/feedback", json={"trace_id": "0123456789abcdef", "value": 1}, headers=auth)
    assert r.status_code == 200 and r.json() == {"recorded": False}
    assert client.post("/v1/feedback", json={"trace_id": "x", "value": 1}).status_code == 401


def test_rule_router():
    from app.agent.graph import needs_rewrite, rule_route

    assert rule_route("thanks!") == "chitchat"
    assert rule_route("Can you summarize this page?") == "summarize"
    assert rule_route("shall I move to the next page?") is None  # ambiguous → small model
    assert rule_route("How many requests per day are allowed for one app?") == "page_qa"
    assert needs_rewrite("why?") and needs_rewrite("explain that again")
    assert not needs_rewrite("How many requests per day are allowed for one application by default?")


def test_rerank_reorders_candidates_and_is_reported(client, auth, fake_llm, monkeypatch):
    """With a budget for the opening chunk + ONE more, only the reranker's top pick can reach the prompt."""
    import app.retrieval.context as ctx
    from app.config import get_settings

    picked = {}

    async def fake_rerank(question, chunks, top_n=None, **kw):
        last = chunks[-1]  # promote the candidate retrieval ranked LAST
        picked["chunk"] = last
        return [last, *chunks[:-1]]

    monkeypatch.setattr(get_settings(), "rerank_enabled", True)
    monkeypatch.setattr(get_settings(), "context_budget_tokens", 600)
    monkeypatch.setattr(ctx, "rerank", fake_rerank)
    page_id = ingest(client, auth, big_page())
    done = dict(chat(client, auth, page_id, "castles and rivers history"))["done"]
    assert done["context"]["strategy"] == "hybrid+rerank"
    assert picked["chunk"].chunk_no in done["context"]["chunks"]  # the reranked top chunk was kept
    assert len(done["context"]["chunks"]) == 2  # opening chunk + the reranker's choice


def test_rerank_failure_falls_back_to_retrieval_order(client, auth, fake_llm, monkeypatch):
    import app.retrieval.context as ctx
    from app.config import get_settings

    async def failing(question, chunks, top_n=None, **kw):
        return chunks  # what rerank() returns when the API fails (it never raises in production)

    monkeypatch.setattr(get_settings(), "rerank_enabled", True)
    monkeypatch.setattr(ctx, "rerank", failing)
    page_id = ingest(client, auth, big_page())
    done = dict(chat(client, auth, page_id, "How much does the Pro plan cost per month?"))["done"]
    assert done["context"]["strategy"] == "hybrid"  # not "+rerank": the UI won't claim a rerank happened
