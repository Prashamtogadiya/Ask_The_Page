"""Redaction for data that leaves the machine for observability (Langfuse traces).

Masks emails, card numbers (Luhn-checked, so prices and IDs survive), international phone numbers and
API keys/tokens. With `trace_page_content=False`, page/web excerpts are dropped from traces entirely.
"""

import re
from typing import Any

from app.config import get_settings
from app.security.links import is_secret_name

EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
SECRET = re.compile(
    r"\b(?:gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|tvly-[A-Za-z0-9_-]{16,}|jina_[A-Za-z0-9]{20,}"
    r"|sk-(?:proj-|lf-)?[A-Za-z0-9_-]{20,}|pk-lf-[A-Za-z0-9-]{16,})"
    r"|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}",
)
LINK = re.compile(r"https?://[^\s\"'<>)\]]+")
LINK_PARAM = re.compile(r"(?<=[?&#])([^=&#]+)=([^&#]+)")  # a pasted link may hold a key
CARD = re.compile(r"(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])")
PHONE = re.compile(r"(?<![\w+])\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,4}(?!\w)|\(\d{3}\)\s?\d{3}-\d{4}\b")
# a screenshot (or any image) inlined as a data URL: never traced, whatever the settings
IMAGE_DATA = re.compile(r"data:image/[\w.+-]+;base64,[A-Za-z0-9+/]*=*")
PAGE_BLOCK = re.compile(
    r"(<<<UNTRUSTED_(?:PAGE|WEB)_[0-9a-f]+>>>|<page_content[^>]*>|<web_results[^>]*>).*?"
    r"(<<<END_UNTRUSTED_(?:PAGE|WEB)_[0-9a-f]+>>>|</page_content>|</web_results>)",
    re.S,
)


def _luhn(digits: str) -> bool:
    total, alt = 0, False
    for ch in reversed(digits):
        d = int(ch)
        if alt:
            d = d * 2 - 9 if d > 4 else d * 2
        total += d
        alt = not alt
    return total % 10 == 0


def _hide_key(m: re.Match) -> str:
    return f"{m.group(1)}=[secret]" if is_secret_name(m.group(1)) else m.group(0)


def redact_text(text: str) -> str:
    text = SECRET.sub("[secret]", text)
    text = LINK.sub(lambda m: LINK_PARAM.sub(_hide_key, m.group(0)), text)
    text = EMAIL.sub("[email]", text)
    text = CARD.sub(lambda m: "[card]" if _luhn(re.sub(r"\D", "", m.group(0))) else m.group(0), text)
    return PHONE.sub("[phone]", text)


def mask(*, data: Any, **_kwargs) -> Any:
    """Langfuse `mask` hook: applied to every input/output/metadata value before it is sent."""
    s = get_settings()
    if isinstance(data, str):
        data = IMAGE_DATA.sub("[image not traced]", data)
        if not s.trace_page_content:
            data = PAGE_BLOCK.sub(lambda m: f"{m.group(1)}[page content not traced]{m.group(2)}", data)
        return redact_text(data) if s.trace_redact_pii else data
    if isinstance(data, dict):
        return {k: mask(data=v) for k, v in data.items()}
    if isinstance(data, (list, tuple)):
        return type(data)(mask(data=v) for v in data)
    return data
