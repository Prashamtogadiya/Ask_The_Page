"""Trace redaction: what leaves the machine for observability."""

from app.config import get_settings
from app.security.redact import mask, redact_text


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
