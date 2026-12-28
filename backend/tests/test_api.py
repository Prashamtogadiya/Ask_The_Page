"""API contract: auth, ingest (stuff vs rag, cache), chat SSE with retrieval + citations. Fake LLM/embedder."""

import json

from app.config import get_settings

SMALL = {
    "url": "https://example.com/docs",
    "title": "Acme docs",
    "markdown": "# Acme\n## Requirements\nPython 3.11 or newer is required.\n## Pricing\nPro costs $12/month.",
}


def big_page() -> dict:
    """A page well over the stuff limit, with one distinctive section about pricing."""
    filler = "\n\n".join(
        f"## Topic {i}\n" + " ".join(f"history detail number {i} about castles and rivers." for _ in range(25))
        for i in range(25)
    )
    md = f"# Big page\n{filler}\n\n## Pricing\nThe Pro plan costs twelve dollars per month and includes SSO."
    return {"url": "https://example.com/big", "title": "Big", "markdown": md}


def parse_sse(text: str) -> list[tuple[str, object]]:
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


def ask(client, auth, page_id, q):
    return parse_sse(client.post("/v1/chat", json={"page_id": page_id, "question": q}, headers=auth).text)


def test_endpoints_require_token(client):
    assert client.post("/v1/pages/ingest", json=SMALL).status_code == 401
    assert client.post("/v1/pages/ingest", json=SMALL, headers={"X-API-Token": "wrong"}).status_code == 401
    assert client.post("/v1/chat", json={"page_id": "x", "question": "hi"}).status_code == 401


def test_small_page_is_stuffed_without_embeddings(client, auth, isolated_backend):
    _, emb = isolated_backend
    r = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()
    assert r["strategy"] == "stuff" and r["n_chunks"] >= 2 and r["cached"] is False
    assert getattr(emb, "doc_calls", 0) == 0  # no embedding quota spent on small pages
    again = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()
    assert again["cached"] is True and again["page_id"] == r["page_id"]


def test_big_page_is_embedded(client, auth, isolated_backend):
    _, emb = isolated_backend
    r = client.post("/v1/pages/ingest", json=big_page(), headers=auth).json()
    assert r["strategy"] == "rag" and r["n_chunks"] > 10 and emb.doc_calls == 1


def test_ingest_rejects_empty_and_huge(client, auth):
    assert client.post("/v1/pages/ingest", json={**SMALL, "markdown": "   "}, headers=auth).status_code == 422
    huge = {**SMALL, "markdown": "x" * (get_settings().max_page_chars + 1)}
    assert client.post("/v1/pages/ingest", json=huge, headers=auth).status_code == 413


def test_chat_stream_contract_with_citations(client, auth, fake_llm):
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    fake_llm.answer = "You need Python 3.11 or newer [c0]. Pro costs $12 a month [c1]."
    events = ask(client, auth, page_id, "Which Python?")
    names = [n for n, _ in events]
    assert names[0] == "status" and names[-1] == "done" and "token" in names
    assert names.index("citations") > max(i for i, n in enumerate(names) if n == "token")
    cites = dict(events)["citations"]
    assert [c["id"] for c in cites] == ["c0", "c1"]
    assert "Python 3.11 or newer is required" in cites[0]["quote"]
    assert cites[0]["heading_path"] == "Acme > Requirements"
    prompt = fake_llm[0][1].content
    # the page as untrusted data, spotlighted (on by default since the week-7 eval)
    assert "[c0] (Acme > Requirements)" in prompt and "<<<UNTRUSTED_PAGE_" in prompt


def test_rag_sends_only_relevant_chunks(client, auth, fake_llm):
    page_id = client.post("/v1/pages/ingest", json=big_page(), headers=auth).json()["page_id"]
    events = ask(client, auth, page_id, "How much does the Pro plan cost per month, and is SSO included?")
    done = dict(events)["done"]
    assert done["context"]["strategy"] == "hybrid"  # week 4: BM25 + vector (RRF) by default
    assert done["context"]["tokens"] <= get_settings().context_budget_tokens
    assert "twelve dollars per month" in fake_llm[0][1].content  # the pricing chunk was retrieved


def test_invented_citation_ids_are_dropped_with_warning(client, auth, fake_llm):
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    fake_llm.answer = "Python 3.11 [c0] and something else [c99]."
    events = dict(ask(client, auth, page_id, "q"))
    assert [c["id"] for c in events["citations"]] == ["c0"]
    assert events["warning"]["type"] == "invalid_citations"


def test_unknown_page_returns_error_event_without_llm_call(client, auth, fake_llm):
    events = ask(client, auth, "00000000-0000-0000-0000-000000000000", "hi")
    assert events[0][0] == "error" and events[0][1]["code"] == "page_not_found"
    assert len(fake_llm) == 0


async def test_concurrent_ingests_of_same_page_share_one_embedding_job(isolated_backend):
    import asyncio

    from app.ingestion.service import ingest_page

    _, emb = isolated_backend
    emb.delay = 0.2  # slow "API" so the two requests overlap
    page = big_page()
    a, b = await asyncio.gather(
        ingest_page(url=page["url"], title="Big", markdown=page["markdown"], source_type="html", metadata={}),
        ingest_page(url=page["url"], title="Big", markdown=page["markdown"], source_type="html", metadata={}),
    )
    assert emb.doc_calls == 1  # embedded once, not twice
    assert a.page.id == b.page.id and {a.cached, b.cached} == {False, True}


# ---------------------------------------------------------------- week 2: quota chain + HITL


class QuotaFakeEmbedder:
    """Raises 'daily quota used up' for the models listed in `exhausted`."""

    dim = 256

    def __init__(self, base, exhausted: set[str]):
        self.base, self.exhausted, self.calls = base, exhausted, []
        self.model_name = "routed"

    def for_model(self, model):
        outer = self

        class _E:
            model_name, dim = model, 256

            async def embed_documents(self, texts, progress=None):
                from app.ingestion.embed import QuotaExhaustedError

                outer.calls.append(model)
                if model in outer.exhausted:
                    raise QuotaExhaustedError(f"{model}: daily free quota used up")
                return await outer.base.embed_documents(texts)

            async def embed_query(self, text):
                from app.ingestion.embed import QuotaExhaustedError

                if model in outer.exhausted:
                    raise QuotaExhaustedError(f"{model}: daily free quota used up")
                return await outer.base.embed_query(text)

        return _E()


def _route(monkeypatch, fake):
    import app.ingestion.service as svc
    import app.retrieval.context as ctx

    monkeypatch.setattr(svc, "get_embedder", fake.for_model)
    monkeypatch.setattr(ctx, "get_embedder", fake.for_model)


def test_check_never_auto_indexes_by_default_privacy(client, auth, monkeypatch):
    from app.config import get_settings

    small = client.post("/v1/pages/check", json=SMALL, headers=auth).json()
    assert small["indexed"] is None and small["auto_index"] is False  # nothing stored without a click
    assert small["estimate"]["chunks_to_embed"] == 0
    monkeypatch.setattr(get_settings(), "auto_index_small_pages", True)  # opt-in still works
    assert client.post("/v1/pages/check", json=SMALL, headers=auth).json()["auto_index"] is True


def test_check_reports_cost_for_big_pages(client, auth):
    big = client.post("/v1/pages/check", json=big_page(), headers=auth).json()
    assert big["auto_index"] is False  # costs quota → needs the user's click
    est = big["estimate"]
    assert est["strategy"] == "rag" and est["chunks_to_embed"] == est["n_chunks"] > 10
    assert est["planned_model"] == "gemini-embedding-001" and est["est_seconds"] > 0
    client.post("/v1/pages/ingest", json=big_page(), headers=auth)
    again = client.post("/v1/pages/check", json=big_page(), headers=auth).json()
    assert again["indexed"]["cached"] is True and again["estimate"] is None


def test_falls_back_to_next_model_when_daily_quota_is_used_up(client, auth, monkeypatch, isolated_backend):
    _, base = isolated_backend
    fake = QuotaFakeEmbedder(base, exhausted={"gemini-embedding-001"})
    _route(monkeypatch, fake)
    r = client.post("/v1/pages/ingest", json=big_page(), headers=auth).json()
    assert fake.calls == ["gemini-embedding-001", "gemini-embedding-2"]
    assert r["embed_model"] == "gemini-embedding-2"
    usage = {u["model"]: u for u in client.get("/v1/usage", headers=auth).json()["embedding"]}
    assert usage["gemini-embedding-001"]["exhausted"] is True
    assert usage["gemini-embedding-2"]["used"] == r["n_chunks"]
    # the next page skips the exhausted model without even trying it
    fake.calls.clear()
    client.post("/v1/pages/ingest", json={**big_page(), "markdown": big_page()["markdown"] + "\nextra"}, headers=auth)
    assert fake.calls == ["gemini-embedding-2"]


def test_all_quotas_used_up_returns_429(client, auth, monkeypatch, isolated_backend):
    _, base = isolated_backend
    fake = QuotaFakeEmbedder(
        base, exhausted={"gemini-embedding-001", "gemini-embedding-2", "jina-embeddings-v5-text-nano"}
    )
    _route(monkeypatch, fake)
    r = client.post("/v1/pages/ingest", json=big_page(), headers=auth)
    assert r.status_code == 429 and "quota" in r.json()["detail"].lower()


def test_question_falls_back_to_keyword_search_when_query_embedding_quota_is_gone(
    client, auth, fake_llm, monkeypatch, isolated_backend
):
    _, base = isolated_backend
    fake = QuotaFakeEmbedder(base, exhausted=set())
    _route(monkeypatch, fake)
    page_id = client.post("/v1/pages/ingest", json=big_page(), headers=auth).json()["page_id"]
    fake.exhausted.add("gemini-embedding-001")  # quota runs out after the page was indexed
    events = dict(ask(client, auth, page_id, "How much does the Pro plan cost per month and is SSO included?"))
    assert events["done"]["context"]["strategy"] == "keyword"
    assert "twelve dollars per month" in fake_llm[0][1].content  # BM25 still found the pricing chunk


def test_per_page_embedding_cap(client, auth, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "max_embed_chunks", 5)
    est = client.post("/v1/pages/check", json=big_page(), headers=auth).json()["estimate"]
    assert est["chunks_to_embed"] == 5 and est["partial"] is True
    r = client.post("/v1/pages/ingest", json=big_page(), headers=auth).json()
    assert r["embedded_chunks"] == 5 and r["n_chunks"] > 5


def test_keyword_only_indexing_uses_no_embeddings(client, auth, fake_llm, isolated_backend):
    _, emb = isolated_backend
    r = client.post("/v1/pages/ingest", json={**big_page(), "embed": False}, headers=auth).json()
    assert r["keyword_only"] is True and r["embed_model"] is None and getattr(emb, "doc_calls", 0) == 0
    events = dict(ask(client, auth, r["page_id"], "How much does the Pro plan cost per month, is SSO included?"))
    assert events["done"]["context"]["strategy"] == "keyword"
    assert "twelve dollars per month" in fake_llm[0][1].content


def test_groq_rate_limit_waits_and_tells_the_user(client, auth, monkeypatch):
    import groq
    import httpx
    from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    import app.agent.graph as graph_module
    import app.agent.llm as llm_module

    calls = {"n": 0}
    resp = httpx.Response(429, headers={"retry-after": "0.01"}, request=httpx.Request("POST", "https://x"))

    class FlakyModel:
        """Like a real ChatGroq client: the same object is retried; the first call hits the limit."""

        async def astream(self, messages, *_a, **_k):
            calls["n"] += 1
            if calls["n"] == 1:
                raise groq.RateLimitError("limit", response=resp, body=None)
            async for c in GenericFakeChatModel(messages=iter([AIMessage(content="Fine now [c0].")])).astream(messages):
                yield c

    def factory(model=None):
        return FlakyModel()

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    real_sleep = graph_module.asyncio.sleep
    monkeypatch.setattr(graph_module.asyncio, "sleep", lambda _s: real_sleep(0))
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    events = ask(client, auth, page_id, "q")
    waits = [d for n, d in events if n == "status" and d.get("wait_s") is not None]
    assert waits and "limit" in waits[0]["message"].lower()
    assert waits[0]["wait_s"] == 0.01  # seconds from Groq's retry-after header → the panel counts down
    # whose limit, for which job: the panel offers another provider's model meanwhile ("Answer with … now")
    assert waits[0]["waiting_for"] == {"provider": "groq", "role": "answer"}
    assert events[-1][0] == "done" and calls["n"] == 2


def test_upgrade_keyword_only_page_to_embeddings(client, auth, isolated_backend):
    _, emb = isolated_backend
    kw = client.post("/v1/pages/ingest", json={**big_page(), "embed": False}, headers=auth).json()
    assert kw["keyword_only"] is True and getattr(emb, "doc_calls", 0) == 0
    # check with reindex → an estimate (HITL) even though the page is already indexed
    chk = client.post("/v1/pages/check", json={**big_page(), "reindex": True}, headers=auth).json()
    assert chk["indexed"] is None and chk["estimate"]["chunks_to_embed"] > 0
    up = client.post("/v1/pages/ingest", json={**big_page(), "reindex": True}, headers=auth).json()
    assert up["keyword_only"] is False and up["embed_model"] and up["page_id"] != kw["page_id"]
    assert emb.doc_calls == 1
    # the old keyword-only version is gone
    again = client.post("/v1/pages/check", json=big_page(), headers=auth).json()
    assert again["indexed"]["page_id"] == up["page_id"]


def test_stale_flag_for_old_chunker_and_delete(client, auth, isolated_backend):
    repo, _ = isolated_backend
    r = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()
    assert r["stale"] is False
    repo.pages[r["page_id"]].metadata["chunker"] = 1  # pretend it was indexed before cleaning existed
    assert client.post("/v1/pages/check", json=SMALL, headers=auth).json()["indexed"]["stale"] is True
    assert client.delete(f"/v1/pages/{r['page_id']}", headers=auth).json() == {
        "deleted": True,
        "conversation_deleted": False,
    }
    assert client.post("/v1/pages/check", json=SMALL, headers=auth).json()["indexed"] is None


def test_cleaning_removes_link_urls_and_reference_markers():
    from app.ingestion.chunk import clean_markdown

    md = (
        'A **large language model** (**LLM**) is a [machine learning model](https://x.org/wiki/ML#Models "ML")'
        "—a [neural network](https://x.org/wiki/NN_(machine_learning)).[[1]](https://x.org/#cite-1) "
        "![diagram](https://x.org/a.png) [edit]"
    )
    assert (
        clean_markdown(md)
        == "A **large language model** (**LLM**) is a machine learning model—a neural network. diagram"
    )


def _limited_groq(monkeypatch, retry_after: str):
    """Groq always answers 429 with this retry-after (like a used-up daily limit)."""
    import groq
    import httpx

    import app.agent.llm as llm_module

    resp = httpx.Response(429, headers={"retry-after": retry_after}, request=httpx.Request("POST", "https://x"))

    class LimitedGroq:
        async def astream(self, messages, *_a, **_k):
            raise groq.RateLimitError("limit", response=resp, body=None)
            yield  # makes this an async generator

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda model=None: LimitedGroq())
    return llm_module


def test_groq_limit_falls_back_to_gemini(client, auth, monkeypatch):
    from langchain_core.language_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    from app.config import get_settings

    llm_module = _limited_groq(monkeypatch, "1565")  # daily limit: don't make the user wait 26 minutes
    monkeypatch.setattr(get_settings(), "fallback_enabled", True)
    monkeypatch.setattr(llm_module, "fallback_available", lambda: True)
    monkeypatch.setattr(
        llm_module,
        "fallback_model_factory",
        lambda model=None: GenericFakeChatModel(messages=iter([AIMessage(content="From Gemini [c0].")])),
    )
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    events = ask(client, auth, page_id, "q")
    names = [n for n, _ in events]
    assert "error" not in names and names[-1] == "done"
    assert "".join(d["text"] for n, d in events if n == "token") == "From Gemini [c0]."
    assert any("Gemini" in d["message"] for n, d in events if n == "status")  # the user is told
    assert events[-1][1]["model"] == get_settings().fallback_model

    # Groq said "retry in 1565 s": the next question goes straight to the fallback, without asking Groq
    import app.agent.graph as graph_module

    assert graph_module.answer_skip_remaining() > 1500
    groq_calls = {"n": 0}

    class CountingGroq:
        async def astream(self, *_a, **_k):
            groq_calls["n"] += 1
            yield

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda model=None: CountingGroq())
    monkeypatch.setattr(
        llm_module,
        "fallback_model_factory",
        lambda model=None: GenericFakeChatModel(messages=iter([AIMessage(content="Again Gemini [c0].")])),
    )
    done = ask(client, auth, page_id, "q2")[-1]
    assert done[1]["model"] == get_settings().fallback_model and groq_calls["n"] == 0


def test_fallback_failure_reports_the_groq_limit(client, auth, monkeypatch):
    llm_module = _limited_groq(monkeypatch, "1565")
    monkeypatch.setattr(llm_module, "fallback_available", lambda: True)

    class Broken:
        async def astream(self, *_a, **_k):
            raise RuntimeError("gemini quota")
            yield

    monkeypatch.setattr(llm_module, "fallback_model_factory", lambda model=None: Broken())
    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    events = ask(client, auth, page_id, "q")
    err = [d for n, d in events if n == "error"][0]
    assert err["code"] == "rate_limited" and err["retry_after_s"] == 1565


def test_chunk_text_and_usage_handle_gemini_shapes():
    from app.agent.llm import add_usage, chunk_text

    assert chunk_text("plain") == "plain"
    assert chunk_text([{"type": "text", "text": "Hello", "index": 0}, {"type": "thinking", "thinking": "x"}]) == "Hello"
    assert chunk_text([{"type": "text", "text": "", "extras": {"signature": "…"}}]) == ""
    total: dict = {}
    for u in (
        {"input_tokens": 7, "output_tokens": 4, "total_tokens": 11},
        {"input_tokens": 0, "output_tokens": 3},
        None,
    ):
        add_usage(total, u)
    assert total == {"input_tokens": 7, "output_tokens": 7, "total_tokens": 11}


def test_selection_pages_never_use_embedding_quota(client, auth, isolated_backend, fake_llm):
    """'Ask about selection' sends the selected text as its own page with embed=False:
    small → used whole (stuff), large → keyword search. Neither touches the embedding quota."""
    _, emb = isolated_backend
    small = {
        "url": "https://example.com/doc#askthepage-selection",
        "title": "Selection · Doc",
        "markdown": "The Pro plan costs twelve dollars per month and includes SSO.",
        "source_type": "selection",
        "embed": False,
    }
    r = client.post("/v1/pages/ingest", json=small, headers=auth).json()
    assert r["strategy"] == "stuff" and getattr(emb, "doc_calls", 0) == 0
    events = ask(client, auth, r["page_id"], "How much is Pro?")
    assert events[-1][0] == "done" and "twelve dollars" in fake_llm[0][-1].content

    large = {
        **big_page(),
        "url": "https://example.com/big#askthepage-selection",
        "source_type": "selection",
        "embed": False,
    }
    r = client.post("/v1/pages/ingest", json=large, headers=auth).json()
    assert r["strategy"] == "rag" and r["keyword_only"] is True and getattr(emb, "doc_calls", 0) == 0
    done = ask(client, auth, r["page_id"], "How much does the Pro plan cost per month?")[-1]
    assert done[0] == "done" and done[1]["context"]["strategy"] == "keyword"


def test_forget_page_and_its_conversation(client, auth, fake_llm):
    from app.agent.graph import get_graph

    page_id = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    thread_id = dict(ask(client, auth, page_id, "Which Python?"))["done"]["thread_id"]
    cfg = {"configurable": {"thread_id": thread_id}}
    assert get_graph().get_state(cfg).values.get("messages")
    r = client.delete(f"/v1/pages/{page_id}", params={"thread_id": thread_id}, headers=auth).json()
    assert r == {"deleted": True, "conversation_deleted": True}
    assert not get_graph().get_state(cfg).values.get("messages")  # memory is gone too
    assert dict(ask(client, auth, page_id, "again?"))["error"]["code"] == "page_not_found"


async def test_a_client_that_stops_frees_the_conversation_at_once(auth, fake_llm, monkeypatch):
    """The panel stops while the run is in a quiet step (here: a model that hangs; in life, a rate-limit wait with
    nothing written for up to 15 s). The run must be cancelled and the conversation's lock freed right away, or the
    panel's next question ("Answer with … instead of waiting", or a new one after Stop) is refused as busy."""
    import asyncio
    import json

    import app.agent.llm as llm_module
    from app.main import create_app
    from app.principal import scoped_thread
    from app.repository import get_repository

    cancelled = asyncio.Event()

    class HangingModel:
        async def astream(self, *_a, **_k):
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancelled.set()
                raise
            yield  # an async generator

    monkeypatch.setattr(llm_module, "chat_model_factory", lambda *a, **k: HangingModel())
    app = create_app(with_db=False)

    async def call(path: str, body: dict, *, stop_on: bytes | None) -> list[bytes]:
        raw = json.dumps(body).encode()
        sent: list[bytes] = []
        seen, stop = asyncio.Event(), asyncio.Event()
        messages = [{"type": "http.request", "body": raw, "more_body": False}]

        async def receive():
            if messages:
                return messages.pop(0)
            await stop.wait()  # the body's read: the next message is the client leaving
            return {"type": "http.disconnect"}

        async def send(message):
            if message["type"] == "http.response.body":
                sent.append(message.get("body", b""))
                if stop_on and stop_on in message.get("body", b""):
                    seen.set()

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"content-type", b"application/json"),
                *((k.lower().encode(), v.encode()) for k, v in auth.items()),
            ],
            "client": ("127.0.0.1", 1234),
            "server": ("127.0.0.1", 8000),
        }
        task = asyncio.create_task(app(scope, receive, send))
        if stop_on:
            await asyncio.wait_for(seen.wait(), 10)
            stop.set()  # the panel stops
        await asyncio.wait_for(task, 5)  # well before the 15 s keep-alive would have noticed
        return sent

    async with app.router.lifespan_context(app):
        ingest = await call("/v1/pages/ingest", SMALL, stop_on=None)
        page_id = json.loads(b"".join(ingest))["page_id"]
        thread = "stop-test-thread"
        await call("/v1/chat", {"page_id": page_id, "question": "q", "thread_id": thread}, stop_on=b"event: status")
        assert cancelled.is_set()  # the run itself was stopped, not left to finish in the background
        assert await get_repository().acquire_lease(f"thread:{scoped_thread(thread)}", "next-question", 30)  # free
