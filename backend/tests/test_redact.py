"""Trace redaction: what leaves the machine for observability."""

import pytest

from app.config import get_settings
from app.security.links import without_secrets
from app.security.redact import mask, redact_text
from tests.test_api import SMALL, parse_sse


def test_redacts_personal_data_and_secrets():
    text = (
        "Mail alice.w@corpmail.com or call +1 415-555-0132 / (415) 555-0199. Card 4111 1111 1111 1111. "
        "Key gsk_abcdefghijklmnopqrstuvwxyz123456 and AIzaSyA1234567890abcdefghijklmnopqrstu, "
        "Authorization: Bearer abc.def-ghi_jkl.mnopqrstuvwxyz0123"
    )
    out = redact_text(text)
    for leaked in ("alice.w@", "555-0132", "555-0199", "4111 1111", "gsk_", "AIzaSy", "abc.def-ghi"):
        assert leaked not in out, leaked
    assert out.count("[email]") == 1 and "[card]" in out and out.count("[phone]") == 2 and out.count("[secret]") == 3


def test_ordinary_numbers_survive():
    text = "Pro costs $12 per month, $120 per year. Order 1234567890123 shipped in 2026; build 1706.03762; 50 GB."
    assert redact_text(text) == text  # 1234567890123 fails the Luhn check, so it isn't a card


def test_mask_walks_nested_data_and_can_drop_page_text(monkeypatch):
    data = {"messages": [{"content": "<page_content url='x'>secret page text bob@x.io</page_content> Q: hi"}], "n": 3}
    masked = mask(data=data)
    assert masked["n"] == 3 and "[email]" in masked["messages"][0]["content"]
    assert "secret page text" in masked["messages"][0]["content"]
    monkeypatch.setattr(get_settings(), "trace_page_content", False)
    masked = mask(data=data)
    assert (
        "secret page text" not in masked["messages"][0]["content"]
        and "[page content not traced]" in masked["messages"][0]["content"]
    )
    block = "<<<UNTRUSTED_PAGE_ab12cd34ef56>>>\nprivate\n<<<END_UNTRUSTED_PAGE_ab12cd34ef56>>>"
    assert "private" not in mask(data=block)


@pytest.mark.parametrize(
    ("url", "saved"),
    [
        ("https://claude.ai/artifact/9AUc?sk=7NPbFtrIBr_vrU1M2xMoqQ", "https://claude.ai/artifact/9AUc"),
        ("https://x.io/f?page=2&access_token=abc&lang=en#part-3", "https://x.io/f?page=2&lang=en#part-3"),
        ("https://b.s3.aws/r.pdf?X-Amz-Signature=ab12&X-Amz-Credential=AK/2026", "https://b.s3.aws/r.pdf"),
        ("https://app.io/#access_token=abc&token_type=bearer", "https://app.io/"),
        ("https://me:pa55@host.io/a?b=c", "https://host.io/a?b=c"),
        ("https://x.io/doc?ref=a8F3kP0zQ7mW2xYt9LbN", "https://x.io/doc"),  # an unknown name, a random value
        # nothing secret: exactly as it was
        ("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s"),
        ("https://s.io/?q=how+to+index+a+page&flag", "https://s.io/?q=how+to+index+a+page&flag"),
        ("https://x.io/a#:~:text=some%20words", "https://x.io/a#:~:text=some%20words"),
        ("file:///C:/Users/me/a%20b.pdf", "file:///C:/Users/me/a%20b.pdf"),
        ("", ""),
    ],
)
def test_a_saved_link_holds_no_key(url, saved):
    assert without_secrets(url) == saved
    assert without_secrets(saved) == saved


def test_a_link_pasted_in_a_question_is_traced_without_its_key():
    text = "Read https://x.io/a?sk=7NPbFtr&page=2&token=abc123 and (https://y.io/#id_token=zzz), key=value stays"
    out = "Read https://x.io/a?sk=[secret]&page=2&token=[secret] and (https://y.io/#id_token=[secret]), key=value stays"
    assert redact_text(text) == out


def test_a_hostile_link_takes_no_time():
    """A pattern that backtracks would hang the backend on a page's very long link."""
    import time

    t0 = time.perf_counter()
    for tail in ("a" * 100_000, "token" * 20_000, "&".join(f"a{i}=b" for i in range(10_000)), "=" * 50_000):
        redact_text(f"see https://x.io/?{tail}")
        without_secrets(f"https://x.io/?{tail}")
    assert time.perf_counter() - t0 < 2


def test_a_page_is_stored_and_asked_about_without_the_key_in_its_link(client, auth, fake_llm, caplog):
    import asyncio
    import logging

    from app.repository import get_repository

    caplog.set_level(logging.INFO)
    body = {**SMALL, "url": "https://claude.ai/artifact/9AUc?sk=7NPbFtrIBr_vrU1M2xMoqQ"}
    pid = client.post("/v1/pages/ingest", json=body, headers=auth).json()["page_id"]
    assert asyncio.run(get_repository().get_page(pid)).url == "https://claude.ai/artifact/9AUc"
    q = "What does https://claude.ai/artifact/9AUc?sk=7NPbFtrIBr_vrU1M2xMoqQ say about Pro?"
    ev = parse_sse(client.post("/v1/chat", json={"page_id": pid, "question": q}, headers=auth).text)
    assert dict(ev)["done"]["route"] == "page_qa"  # still recognised as the page that's open
    assert "https://claude.ai/artifact/9AUc)" in fake_llm[-1][-1].content
    assert "7NPbFtr" not in caplog.text
