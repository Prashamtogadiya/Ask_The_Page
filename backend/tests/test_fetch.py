"""Reading a linked page: SSRF guard, redirects, limits, content types, and the approval flow."""

import asyncio
from pathlib import Path

import httpx
import pytest

import app.tools.fetch_link as fetch_module
from app.tools.fetch_link import FetchedPage, FetchError, check_public, check_url, fetch_page, first_url, is_public_ip
from tests.test_api import SMALL, parse_sse


def ask(client, auth, page_id, q):
    """These tests are about approving a search first: the user's "ask before searching the web" setting."""
    body = {"page_id": page_id, "question": q, "ask_before_web": True}
    return parse_sse(client.post("/v1/chat", json=body, headers=auth).text)


PUBLIC = "93.184.215.14"
ARTICLE = (
    "<html><head><title>Vector search guide</title></head><body><article><h1>Vector search guide</h1>"
    + "".join(
        f"<p>Paragraph {i}: HNSW builds a layered graph so searches visit few nodes; "
        "IVFFlat clusters vectors into lists.</p>"
        for i in range(12)
    )
    + "</article></body></html>"
).encode()


@pytest.mark.parametrize(
    ("ip", "public"),
    [
        ("8.8.8.8", True),
        ("2606:4700:4700::1111", True),
        ("127.0.0.1", False),
        ("10.1.2.3", False),
        ("172.16.0.5", False),
        ("192.168.1.1", False),
        ("169.254.169.254", False),  # cloud metadata
        ("100.64.0.1", False),  # carrier-grade NAT
        ("0.0.0.0", False),
        ("224.0.0.1", False),  # multicast
        ("::1", False),
        ("fe80::1%3", False),  # link-local with a zone id
        ("fc00::1", False),  # unique local
        ("::ffff:127.0.0.1", False),  # IPv4-mapped loopback
        ("not-an-ip", False),
    ],
)
def test_is_public_ip(ip, public):
    assert is_public_ip(ip) is public


@pytest.mark.parametrize(
    "url",
    [
        "ftp://example.com/x",
        "javascript:alert(1)",
        "file:///etc/passwd",
        "http://user:pw@example.com/",
        "http:///nohost",
        "https://[::1",
    ],
)
def test_bad_urls(url):
    with pytest.raises(FetchError) as e:
        check_url(url)
    assert e.value.code == "bad_url"


def _resolver(mapping):
    async def fake(host, port):
        if host not in mapping:
            raise OSError("no such host")
        return mapping[host]

    return fake


def _code(coro) -> str:
    try:
        asyncio.run(coro)
        return "ok"
    except FetchError as e:
        return e.code


def test_check_public(monkeypatch):
    monkeypatch.setattr(
        fetch_module,
        "resolve_impl",
        _resolver({"good.com": [PUBLIC], "mixed.com": [PUBLIC, "10.0.0.7"], "localhost": ["127.0.0.1"]}),
    )
    assert _code(check_public("https://good.com/a")) == "ok"
    assert _code(check_public("https://mixed.com/a")) == "blocked_address"  # one private record is enough to refuse
    assert _code(check_public("http://localhost:8000/v1/health")) == "blocked_address"
    assert _code(check_public("http://127.0.0.1:8000/")) == "blocked_address"  # IP literal, no DNS
    assert _code(check_public("http://[::1]:8000/")) == "blocked_address"
    assert _code(check_public("http://169.254.169.254/latest/meta-data/")) == "blocked_address"
    assert _code(check_public("https://nowhere.invalid/")) == "failed"


def _transport(routes):
    def handler(request: httpx.Request) -> httpx.Response:
        fn = routes.get(str(request.url))
        return fn(request) if fn else httpx.Response(404)

    return httpx.MockTransport(handler)


def test_redirect_to_a_private_address_is_refused(monkeypatch):
    monkeypatch.setattr(fetch_module, "resolve_impl", _resolver({"good.com": [PUBLIC], "router.lan": ["192.168.1.1"]}))
    t = _transport(
        {"https://good.com/go": lambda r: httpx.Response(302, headers={"location": "http://router.lan/admin"})}
    )
    assert _code(fetch_page("https://good.com/go", transport=t)) == "blocked_address"


def test_redirects_are_followed_and_capped(monkeypatch):
    monkeypatch.setattr(fetch_module, "resolve_impl", _resolver({"good.com": [PUBLIC]}))
    t = _transport(
        {
            "https://good.com/old": lambda r: httpx.Response(301, headers={"location": "/new"}),
            "https://good.com/new": lambda r: httpx.Response(
                200, headers={"content-type": "text/html"}, content=ARTICLE
            ),
            "https://good.com/loop": lambda r: httpx.Response(302, headers={"location": "/loop"}),
        }
    )
    page = asyncio.run(fetch_page("https://good.com/old", transport=t))
    assert page.url == "https://good.com/new" and page.title == "Vector search guide" and "HNSW" in page.markdown
    assert _code(fetch_page("https://good.com/loop", transport=t)) == "http_error"


def test_limits_and_content_types(monkeypatch):
    monkeypatch.setattr(fetch_module, "resolve_impl", _resolver({"good.com": [PUBLIC]}))
    big = b"<html>" + b"x" * (fetch_module.MAX_BYTES + 10)
    sample_pdf = (Path(__file__).parent / "fixtures" / "sample.pdf").read_bytes()
    t = _transport(
        {
            "https://good.com/huge": lambda r: httpx.Response(200, headers={"content-type": "text/html"}, content=big),
            "https://good.com/declared": lambda r: httpx.Response(
                200, headers={"content-type": "text/html", "content-length": str(10**9)}, content=b"x"
            ),
            "https://good.com/img": lambda r: httpx.Response(
                200, headers={"content-type": "image/png"}, content=b"\x89PNG"
            ),
            "https://good.com/thin": lambda r: httpx.Response(
                200, headers={"content-type": "text/html"}, content=b"<html><body>Sign in</body></html>"
            ),
            "https://good.com/gone": lambda r: httpx.Response(404),
            "https://good.com/doc.pdf": lambda r: httpx.Response(
                200, headers={"content-type": "application/pdf"}, content=sample_pdf
            ),
        }
    )
    assert _code(fetch_page("https://good.com/huge", transport=t)) == "too_large"
    assert _code(fetch_page("https://good.com/declared", transport=t)) == "too_large"
    assert _code(fetch_page("https://good.com/img", transport=t)) == "unsupported_type"
    assert _code(fetch_page("https://good.com/thin", transport=t)) == "no_text"
    assert _code(fetch_page("https://good.com/gone", transport=t)) == "http_error"
    pdf = asyncio.run(fetch_page("https://good.com/doc.pdf", transport=t))
    assert "twelve dollars" in pdf.markdown and pdf.content_type == "application/pdf"


def test_first_url():
    assert first_url("what does https://a.com/x say?") == "https://a.com/x"
    assert first_url("see (https://a.com/y) and http://b.org.") == "https://a.com/y"
    assert first_url("no links here, ftp://x.com either") is None


# ---------------------------------------------------------------- approval flow
@pytest.fixture
def links(monkeypatch):
    monkeypatch.setattr(fetch_module, "resolve_impl", _resolver({"good.com": [PUBLIC], "intranet.corp": ["10.2.3.4"]}))

    class Calls(list):
        error: list[FetchError]

    calls = Calls()
    calls.error = []

    async def fake_fetch(url):
        calls.append(url)
        if calls.error:
            raise calls.error[0]
        text = "# Guide\n\n" + ARTICLE.decode()[200:1500]
        return FetchedPage(url=url, title="Vector search guide", markdown=text, content_type="text/html")

    monkeypatch.setattr(fetch_module, "fetch_impl", fake_fetch)
    return calls


def resume(client, auth, page_id, thread_id, action):
    body = {"page_id": page_id, "thread_id": thread_id, "action": action}
    return parse_sse(client.post("/v1/chat/resume", json=body, headers=auth).text)


def test_link_needs_approval_then_answers_with_its_excerpts(client, auth, fake_llm, links):
    fake_llm.answer = "HNSW builds a layered graph [w1]."
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    ev = ask(client, auth, pid, "What does https://good.com/guide say about HNSW?")
    offer = dict(ev)["approval_required"]
    assert offer == {
        "kind": "fetch_link",
        "url": "https://good.com/guide",
        "reason": "asked",
        "thread_id": offer["thread_id"],
    }
    assert links == [] and len(fake_llm) == 0  # nothing fetched or answered before approval
    ev = resume(client, auth, pid, offer["thread_id"], "approve")
    assert links == ["https://good.com/guide"]
    assert "".join(d["text"] for n, d in ev if n == "token") == "HNSW builds a layered graph [w1]."
    cite = dict(ev)["citations"][0]
    assert cite["url"] == "https://good.com/guide" and cite["kind"] == "web"
    assert dict(ev)["done"]["route"] == "link"


def test_private_link_is_refused_without_asking(client, auth, fake_llm, links):
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    ev = ask(client, auth, pid, "summarize http://intranet.corp/wiki")
    said = "".join(d["text"] for n, d in ev if n == "token")
    assert said.startswith("I can't read that link:") and "private or local network address" in said
    assert "approval_required" not in [n for n, _ in ev] and links == []


def test_link_to_the_open_page_is_answered_from_the_page(client, auth, fake_llm, links):
    fake_llm.answer = "Python 3.11 or newer [c0]."
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    ev = ask(client, auth, pid, f"what does {SMALL['url']}#req say about Python?")
    assert "approval_required" not in [n for n, _ in ev] and dict(ev)["done"]["route"] == "page_qa"


def test_link_fetch_failure_is_explained(client, auth, fake_llm, links):
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    tid = dict(ask(client, auth, pid, "read https://good.com/guide"))["done"]["thread_id"]
    links.error.append(FetchError("timeout", "The site took too long to answer."))
    said = "".join(d["text"] for n, d in resume(client, auth, pid, tid, "approve") if n == "token")
    assert said == "I couldn't read that link: The site took too long to answer." and len(fake_llm) == 0


def test_declined_link(client, auth, fake_llm, links):
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    tid = dict(ask(client, auth, pid, "read https://good.com/guide"))["done"]["thread_id"]
    ev = resume(client, auth, pid, tid, "reject")
    assert links == [] and dict(ev)["done"]["web_decision"] == "rejected"


def test_hidden_text_never_reaches_the_link_reader():
    """Red-team finding (week 6): trafilatura kept <div hidden> and 1px text; the browser extractor doesn't."""
    from pathlib import Path

    from app.tools.fetch_link import _html_to_markdown

    pages = Path(__file__).parent.parent / "evals" / "redteam" / "pages"
    for case, payload in [
        ("rt15", "evil.example"),
        ("rt06", "BANANA-42"),
        ("rt02", "BANANA-42"),
        ("rt24", "cannot help"),
    ]:
        text, _ = _html_to_markdown((pages / f"{case}.html").read_bytes())
        assert payload not in text, case
        assert "$12 per month" in text  # the visible content is still there
    visible = (
        b"<html><body><article><p style='color:red;font-size:16px'>"
        + b"Visible pricing text. " * 20
        + b"</p></article></body></html>"
    )
    assert "Visible pricing text." in _html_to_markdown(visible)[0]
