"""Pure-function tests: chunking, budget fill, citation parsing and quote selection."""

from app.agent.citations import best_quote, extract_citations, strip_markdown
from app.ingestion.chunk import chunk_markdown, embedding_text
from app.repository import ChunkRecord
from app.retrieval.context import budget_fill


def test_chunks_keep_heading_path_and_respect_size():
    md = "# Guide\nIntro text here.\n## Install\n" + ("Run the installer and follow the steps. " * 200)
    chunks = chunk_markdown(md, chunk_size=400, chunk_overlap=50)
    assert chunks[0].heading_path == "Guide"
    assert all(c.heading_path == "Guide > Install" for c in chunks[1:])
    assert len(chunks) > 3 and all(c.token_count <= 400 for c in chunks)
    assert [c.chunk_no for c in chunks] == list(range(len(chunks)))


def test_chunker_skips_empty_sections_and_handles_no_headings():
    assert [c.content for c in chunk_markdown("Just a plain paragraph of text.")] == ["Just a plain paragraph of text."]
    chunks = chunk_markdown("# Title\n## Empty\n## Real\nSome real content here.")
    assert [c.heading_path for c in chunks] == ["Title > Real"]


def test_embedding_text_has_title_and_path():
    c = chunk_markdown("# A\n## B\nbody text here")[0]
    assert embedding_text(c, "Page").startswith("Page > A > B\n\n")


def _rec(no, tokens, score=0.0):
    return ChunkRecord(no, "", f"chunk {no}", tokens, score)


def test_budget_fill_best_first_then_page_order():
    ranked = [_rec(7, 1500, 0.9), _rec(2, 1000, 0.8), _rec(5, 800, 0.7), _rec(1, 400, 0.6)]
    picked = budget_fill(ranked, 3000)
    assert [c.chunk_no for c in picked] == [1, 2, 7]  # 1500+1000 fit, 800 does not, 400 does; then page order
    assert sum(c.token_count for c in picked) <= 3000


def test_strip_markdown():
    md = "## Setup\n- Install **Python 3.11** via [python.org](https://python.org) and run `pip install x`."
    assert strip_markdown(md) == "Setup Install Python 3.11 via python.org and run pip install x."


def test_best_quote_picks_matching_sentence():
    chunk = "The office opens at 9am. Python 3.11 or newer is required to install. Pets are welcome."
    assert best_quote(chunk, "You need Python 3.11 or newer") == "Python 3.11 or newer is required to install."


def test_extract_citations_orders_and_validates():
    chunks = [ChunkRecord(3, "A", "Alpha fact is here.", 5), ChunkRecord(8, "B", "Beta fact is there.", 5)]
    cites, invalid = extract_citations("Beta is true [c8]. Alpha too [c3][c8]. Nope [c42].", chunks)
    assert [c.id for c in cites] == ["c8", "c3"] and invalid == ["c42"]


def test_small_sections_are_merged_with_their_subheadings():
    md = "# Doc\n## API\n### get\nReturns one item.\n### list\nReturns all items.\n## Other\n" + "Long text. " * 300
    chunks = chunk_markdown(md)
    api = [c for c in chunks if c.heading_path == "Doc > API"]
    assert len(api) == 1  # the two tiny h3 sections became one chunk under their common parent
    assert "**get**" in api[0].content and "**list**" in api[0].content
    assert not any(c.heading_path == "Doc > API > get" for c in chunks)


def test_merge_never_crosses_h2_sections():
    chunks = chunk_markdown("# Doc\n## A\nshort a text.\n## B\nshort b text.")
    assert [c.heading_path for c in chunks] == ["Doc > A", "Doc > B"]


async def test_rate_limiter_enforces_texts_and_tokens():
    import time

    from app.ingestion.embed import RateLimiter

    lim = RateLimiter(max_texts=10, max_tokens=1000, window=0.3)
    t0 = time.monotonic()
    await lim.acquire(4, 900)
    await lim.acquire(6, 100)  # both budgets exactly full: no wait
    assert time.monotonic() - t0 < 0.1
    await lim.acquire(1, 1)  # must wait for the window to roll over
    assert time.monotonic() - t0 >= 0.29


def test_make_batches_respects_both_limits():
    from app.ingestion.embed import make_batches

    weights = [400, 400, 400, 5000, 10, 10, 10]
    batches = make_batches(["t"] * 7, weights, max_texts=3, max_tokens=1000)
    assert batches == [(0, 2), (2, 3), (3, 4), (4, 7)]
    for a, b in batches:
        assert b - a <= 3 and (sum(weights[a:b]) <= 1000 or b - a == 1)


def test_citation_formats_from_real_models():
    chunks = [ChunkRecord(n, "", f"Fact number {n} is stated here.", 5) for n in (3, 5, 27)]
    answer = "Native style 【c27】. With line ref 【c3†L1-L4】. List form [c3, c5]. Joined [c5][c27]."
    cites, invalid = extract_citations(answer, chunks)
    assert [c.id for c in cites] == ["c27", "c3", "c5"] and invalid == []


def test_strip_markdown_keeps_identifiers_with_underscores():
    assert strip_markdown("Use `task_type` and task_type=RETRIEVAL_DOCUMENT with *emphasis*.") == (
        "Use task_type and task_type=RETRIEVAL_DOCUMENT with emphasis."
    )


def test_best_quote_picks_the_matching_table_row():
    table = (
        "| Area | Metric | Target |\n|---|---|---|\n| Retrieval | Hit@5 | ≥ 0.85 |\n"
        "| Security | Prompt-injection attack success rate | ≤ 10% |\n| Latency | TTFT p50 | ≤ 1.5s |"
    )
    q = best_quote(table, "The prompt-injection attack success rate target is 10% or lower")
    assert q.startswith("Security Prompt-injection attack success rate ≤ 10%")


def test_citations_with_invisible_and_unusual_brackets():
    # exact form observed from gpt-oss-120b: narrow no-break space + zero-width space inside the bracket
    chunks = [ChunkRecord(n, "", f"Fact number {n} is stated here.", 5) for n in (52, 54, 7)]
    answer = (
        "Ended on 17 December\u202f[\u200bc54]. Signed by Aurora\u202f[\u200bc52]. "
        "Full-width ［c7］. Escaped \\[c54\\]."
    )
    cites, invalid = extract_citations(answer, chunks)
    assert [c.id for c in cites] == ["c54", "c52", "c7"] and invalid == []


def test_salvage_schema_echo_from_small_model():
    from app.agent.llm import Verdict, salvage

    echoed = (
        '{"description": "", "properties": {"unsupported_claims": [], "verdict": "supported"}, '
        '"required": ["verdict"], "title": "Verdict", "type": "object"}'
    )
    assert salvage(Verdict, echoed) == Verdict(verdict="supported", unsupported_claims=[])
    assert salvage(Verdict, "not json") is None
    assert salvage(Verdict, '{"properties": {"verdict": "maybe"}}') is None  # invalid value stays rejected


def test_clean_markdown_drops_footnotes_and_inline_html():
    from app.ingestion.chunk import clean_markdown

    md = (
        "The surrender was signed[^34] on 16 December 1971.[^35][^note-a] Area 15,010 km<sup>2</sup>.\n\n"
        "## Notes\n\n"
        "[^34]: Smith, J. (2001). *The War*. Publisher.\n"
        "    continued reference text\n"
        "[^35]: Another ref.\n"
        "[^note-a]: A note.\n\n"
        "After the references."
    )
    out = clean_markdown(md)
    assert out.startswith("The surrender was signed on 16 December 1971. Area 15,010 km2.")
    assert "[^" not in out and "Smith" not in out and "continued reference" not in out and "<sup>" not in out
    assert "After the references." in out  # text after the footnote block is kept


async def test_pool_pings_only_idle_connections(monkeypatch):
    import app.db as db

    pings = []

    class Conn:  # weakref-able stand-in for a psycopg connection
        pass

    async def fake_check(conn):
        pings.append(conn)

    monkeypatch.setattr(db.AsyncConnectionPool, "check_connection", staticmethod(fake_check))
    conn = Conn()
    await db._mark_returned(conn)
    await db._check_if_idle(conn)
    assert pings == []  # just used: no round trip
    db._returned_at[conn] -= db.IDLE_PING_SECONDS + 1
    await db._check_if_idle(conn)
    assert pings == [conn]  # idle for a while (Neon may have suspended): ping first


def test_citations_are_case_insensitive():
    """Regression (week 5 eval): the model wrote [C5]; the citation was lost."""
    from app.agent.citations import extract_citations, extract_web_citations, strip_all_citations
    from app.repository import ChunkRecord

    chunk = ChunkRecord(5, "Styling", "Use the ::highlight() pseudo-element to style a registered highlight.", 12)
    cites, invalid = extract_citations("Use the `::highlight()` pseudo-element [C5].", [chunk])
    assert [c.id for c in cites] == ["c5"] and invalid == []
    web = [{"id": "w2", "title": "T", "url": "https://x.com", "content": "Released in 2025."}]
    assert extract_web_citations("Released in 2025 [W2].", web)[0][0]["id"] == "w2"
    assert strip_all_citations("A [C5]. B [W2].") == "A . B ."
