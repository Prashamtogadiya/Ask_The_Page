"""Repositories end to end (PROJECT_PLAN.md §25.2): upload an archive → a background job chunks it along the syntax
tree, indexes symbols and embeds → a page to ask about. Same commit: the same snapshot; a new commit: only changed
code is embedded again, and the old snapshot goes. Secrets never stored; users apart."""

import asyncio
import io
import tarfile

import pytest

import app.jobs as jobs
from app.jobs import MemoryJobStore, Worker
from app.principal import use_owner
from tests.test_api import parse_sse

SHA1 = "1" * 40
SHA2 = "2" * 40
REPO = {
    "src/store.py": b'''"""Storage."""


class PageStore:
    """Keeps pages."""

    def get_page(self, page_id: str) -> dict:
        """Find a page by its id."""
        return {"id": page_id}

    def delete_page(self, page_id: str) -> bool:
        return True
''',
    "src/api.ts": b"export function handleRequest(req: Request): Response {\n  return new Response('ok');\n}\n",
    "README.md": b"# Demo\n\nA small repository for tests.\n",
    "config.py": b'API_TOKEN = "ghp_' + b"q" * 36 + b'"\n',
}


def tar_gz(files: dict[str, bytes], sha: str) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.PAX_FORMAT, pax_headers={"comment": sha}) as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(f"demo-{sha[:7]}/{name}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


@pytest.fixture
def store():
    s = MemoryJobStore()
    jobs.set_store(s)
    return s


def upload(client, auth, data, path="acme/demo", host="github.com"):
    return client.post(
        f"/v1/repos/upload?host={host}&path={path}&ref=main",
        content=data,
        headers={**auth, "Content-Type": "application/gzip"},
    )


def run_jobs(store):
    async def main():
        w = Worker(store)
        while (job := await store.claim(w.name, w.lease_s)) is not None:
            await w.run_one(job)

    asyncio.run(main())


def index(client, auth, store, files=REPO, sha=SHA1):
    r = upload(client, auth, tar_gz(files, sha))
    assert r.status_code == 202, r.text
    run_jobs(store)
    job = store.jobs[r.json()["job_id"]]
    assert job.status == "succeeded", job.error
    return r.json(), job.result


def test_a_repository_becomes_a_page_with_code_chunks_symbols_and_a_map(client, auth, store, isolated_backend):
    repo, emb = isolated_backend
    up, result = index(client, auth, store)
    assert up["commit"] == SHA1 and up["files"] == 4 and up["secrets_redacted"] == 1
    page = repo.pages[result["page_id"]]
    assert page.source_type == "repo" and page.title == "acme/demo"
    assert page.metadata["blob_base"] == f"https://github.com/acme/demo/blob/{SHA1}/"
    assert "- src/store.py (12 lines): class PageStore" in page.markdown  # the repo map
    chunks = [c for c, _ in repo.chunks[page.id]]
    code = next(c for c in chunks if c.meta["path"] == "src/store.py")
    assert code.meta["start_line"] == 1 and "PageStore.get_page" in code.meta["defines"]
    assert code.heading_path.startswith("src/store.py:1-")
    assert result["symbols"] == 4 and result["embedded"] == len(chunks)
    # exact-name lookups
    with use_owner("local"):
        hits = asyncio.run(repo.find_symbols(up["repo_id"], "get_page"))
    assert hits[0]["qualified"] == "PageStore.get_page" and hits[0]["start_line"] == 7


def test_secrets_never_reach_storage_or_chunks(client, auth, store, isolated_backend):
    repo, _ = isolated_backend
    up, result = index(client, auth, store)
    stored = repr(repo.repos) + repr(repo.chunks)
    assert "ghp_qqqq" not in stored and "[REDACTED]" in stored


def test_the_same_commit_twice_is_the_same_snapshot(client, auth, store):
    first, result = index(client, auth, store)
    again = upload(client, auth, tar_gz(REPO, SHA1)).json()
    assert again == {"repo_id": first["repo_id"], "status": "ready", "page_id": result["page_id"], "commit": SHA1,
                     "files": result["files"], "embedded": result["embedded"], "cached": True}  # fmt: skip
    assert again["files"] > 0  # the panel said "0 files" for a repository indexed before
    assert len(store.jobs) == 1


def test_a_new_commit_embeds_only_what_changed_and_replaces_the_old_snapshot(client, auth, store, isolated_backend):
    repo, emb = isolated_backend
    sent: list[str] = []
    orig = emb.embed_documents

    async def counting(texts, progress=None):
        sent.extend(texts)
        return await orig(texts, progress)

    emb.embed_documents = counting
    _, first = index(client, auth, store)
    n_first = len(sent)
    changed = {
        **REPO,
        "src/api.ts": b"export function handleRequest(req: Request): Response {\n  return new Response('v2');\n}\n",
    }
    sent.clear()
    _, second = index(client, auth, store, changed, SHA2)
    assert len(sent) == 1 and "v2" in sent[0]  # only the changed chunk was embedded again
    assert second["reused"] == n_first - 1
    assert first["page_id"] not in repo.pages and second["page_id"] in repo.pages  # the old snapshot is gone


def test_without_an_embedding_key_the_repository_is_still_searchable_by_keywords(
    client, auth, store, isolated_backend, monkeypatch
):
    from app.config import get_settings

    for attr in ("google_api_key", "jina_api_key"):
        monkeypatch.setattr(get_settings(), attr, None)
    repo, _ = isolated_backend
    _, result = index(client, auth, store)
    assert result["embedded"] == 0 and result["keyword_only"] == "no embedding key"
    assert repo.pages[result["page_id"]].embed_model is None


@pytest.mark.parametrize(
    ("query", "code"),
    [("host=github.com&path=acme", "bad_repo"), ("host=evil..com&path=a/b", "bad_repo"),
     ("host=github.com&path=a/../b", "bad_repo"), ("host=github.com&path=a/b&ref=$(rm)", "bad_repo")],
)  # fmt: skip
def test_bad_addresses_are_refused(client, auth, store, query, code):
    r = client.post(f"/v1/repos/upload?{query}", content=tar_gz(REPO, SHA1), headers=auth)
    assert r.status_code == 422 and r.json()["detail"]["code"] == code


def test_bad_archives_are_refused(client, auth, store):
    assert upload(client, auth, b"not an archive").json()["detail"]["code"] == "bad_archive"
    only_deps = tar_gz({"node_modules/x/index.js": b"x"}, SHA1)
    assert upload(client, auth, only_deps).json()["detail"]["code"] == "no_code"


def test_repositories_are_private_to_their_owner(client, auth, store):
    up, _ = index(client, auth, store)
    assert client.get(f"/v1/repos/{up['repo_id']}", headers=auth).json()["status"] == "ready"
    with use_owner("google:someone-else"):
        from app.repository import get_repository

        assert asyncio.run(get_repository().get_repo(up["repo_id"])) is None


def test_asking_about_a_repository(client, auth, store, fake_llm):
    _, result = index(client, auth, store)
    fake_llm.answer = "get_page returns the page as a dict [c0]."
    events = parse_sse(
        client.post("/v1/chat", json={"page_id": result["page_id"], "question": "What does get_page return?"},
                    headers=auth).text
    )  # fmt: skip
    assert dict(events)["done"]["route"] == "page_qa"
    prompt = " ".join(str(m.content) for m in fake_llm[0])
    assert "def get_page" in prompt  # the code reached the model


# ---------------------------------------------------------------- answering about code (D4a)
def test_identifiers_are_found_in_questions():
    from app.retrieval.context import identifiers

    q = "Why does `delete_page` fail, and what calls PageStore.get_page or handleRequest? Is HttpClient used?"
    assert identifiers(q) == ["delete_page", "PageStore.get_page", "handleRequest", "HttpClient"]
    assert identifiers("how does the cache work") == []


def test_named_symbols_come_first_and_citations_open_the_file_at_its_lines(client, auth, store, fake_llm):
    _, result = index(client, auth, store)
    fake_llm.answer = "It returns a dict with the id [c3]."
    events = parse_sse(
        client.post(
            "/v1/chat", json={"page_id": result["page_id"], "question": "What does `get_page` return?"}, headers=auth
        ).text
    )
    done = dict(events)["done"]
    assert "+symbols" in done["context"]["strategy"]
    cite = dict(events)["citations"][0]
    assert cite["kind"] == "code"
    assert cite["url"] == f"https://github.com/acme/demo/blob/{SHA1}/src/store.py#L1-L12"
    system = fake_llm[0][0].content
    assert "This page is a code repository: acme/demo at commit 111111111111" in system


def test_gitlab_links_use_its_own_line_anchors():
    from app.code.indexer import blob_base, line_anchor

    assert blob_base("gitlab.com", "g/sub/p", SHA1) == f"https://gitlab.com/g/sub/p/-/blob/{SHA1}/"
    assert line_anchor("gitlab.com", 3, 9) == "#L3-9" and line_anchor("github.com", 3, 9) == "#L3-L9"


def test_structure_questions_get_the_repo_map(client, auth, store, fake_llm):
    _, result = index(client, auth, store)
    client.post("/v1/chat", json={"page_id": result["page_id"], "question": "How is this project structured?"},
                headers=auth)  # fmt: skip
    prompt = fake_llm[0][-1].content
    assert "Repository map" in prompt and "- src/store.py (12 lines): class PageStore" in prompt


def test_summaries_of_a_repository_use_its_map_and_readme(client, auth, store, fake_llm, small_model):
    _, result = index(client, auth, store)
    client.post("/v1/chat", json={"page_id": result["page_id"], "question": "Summarize this"}, headers=auth)
    prompt = fake_llm[0][-1].content
    assert "Repository map" in prompt and "A small repository for tests." in prompt


# ---------------------------------------------------------------- exploring the code (D4b)
class _ToolScript:
    """A helper model that calls tools from a script (one AIMessage per round), and records what it was shown."""

    def __init__(self, rounds):
        self.rounds, self.seen = list(rounds), []

    def bind_tools(self, tools):
        assert [t.__name__ for t in tools] == ["find_symbol", "read_file", "list_dir"]
        return self

    async def ainvoke(self, messages, *a, **k):
        from langchain_core.messages import AIMessage

        self.seen.append(list(messages))  # a copy: the list grows with each round
        calls = self.rounds.pop(0) if self.rounds else []
        return AIMessage(
            content="", tool_calls=[{"name": n, "args": a, "id": f"t{i}"} for i, (n, a) in enumerate(calls)]
        )


def test_the_agent_looks_code_up_when_retrieval_may_have_missed_it(client, auth, store, monkeypatch):
    from langchain_core.language_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    import app.agent.llm as llm_module
    from app.config import get_settings

    _, result = index(client, auth, store)
    monkeypatch.setattr(get_settings(), "context_budget_tokens", 30)  # retrieval keeps only part of the repo
    script = _ToolScript(
        [
            [("find_symbol", {"name": "delete_page"})],
            [("read_file", {"path": "src/api.ts", "start_line": 1, "end_line": 3})],
            [],
        ]
    )
    prompts = []

    def factory(choice, *a):
        if a and a[0] == 2048:  # the helper role
            return script
        fake = GenericFakeChatModel(messages=iter([AIMessage(content="It returns True [c5].")]))
        orig = fake.astream

        async def spy(messages, *x, **y):
            prompts.append(messages)
            async for c in orig(messages, *x, **y):
                yield c

        object.__setattr__(fake, "astream", spy)
        return fake

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    events = parse_sse(
        client.post(
            "/v1/chat", json={"page_id": result["page_id"], "question": "How are pages removed?"}, headers=auth
        ).text
    )
    done = dict(events)["done"]
    assert "+explore" in done["context"]["strategy"]
    assert any(d["message"] == "Looking through the code…" for n, d in events if n == "status")
    # what the tools read reached the answer, as excerpts it can cite
    answer_prompt = prompts[0][-1].content
    assert "def delete_page(self, page_id: str) -> bool:" in answer_prompt and "handleRequest" in answer_prompt
    # the explorer was shown the excerpts already found and the repository's files, never asked to answer
    shown = script.seen[0][-1].content
    assert "Excerpts already found:" in shown and "- src/store.py" in shown


def test_without_tool_calling_the_answer_comes_from_retrieval_alone(client, auth, store, fake_llm):
    _, result = index(client, auth, store)
    fake_llm.answer = "Pages are deleted by delete_page [c3]."
    events = parse_sse(
        client.post(
            "/v1/chat", json={"page_id": result["page_id"], "question": "How are pages removed?"}, headers=auth
        ).text
    )
    done = dict(events)["done"]  # the fake answer model can't bind tools: exploration is skipped, nothing breaks
    assert "+explore" not in done["context"]["strategy"] and "error" not in dict(events)


def test_a_small_repository_is_never_explored(client, auth, store, monkeypatch):
    # every chunk already reaches the answer: nothing to look up, no extra model calls
    _, result = index(client, auth, store)
    called = []
    from langchain_core.language_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    import app.agent.llm as llm_module

    def factory(choice, *a):
        called.append(a)
        return GenericFakeChatModel(messages=iter([AIMessage(content="It deletes the page [c3].")]))

    monkeypatch.setattr(llm_module, "chat_model_factory", factory)
    client.post("/v1/chat", json={"page_id": result["page_id"], "question": "How are pages removed?"}, headers=auth)
    assert called == [()]  # only the answer model: no helper round for exploring


def test_plain_words_find_the_function_they_name(client, auth, store, fake_llm):
    from app.retrieval.context import name_keys

    assert name_keys("what does upload documents function does") == ["uploaddocuments"]
    assert "getpage" in name_keys("explain get page please")
    _, result = index(client, auth, store)
    events = parse_sse(
        client.post("/v1/chat", json={"page_id": result["page_id"], "question": "what does handle request do"},
                    headers=auth).text
    )  # fmt: skip
    assert "+symbols" in dict(events)["done"]["context"]["strategy"]  # handleRequest, from plain words
