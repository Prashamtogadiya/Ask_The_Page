"""Prompt-injection guards (week 6). Each is measured by evals/run_redteam_eval.py before being enabled.

Input guard: find sentences in retrieved excerpts that are INSTRUCTIONS AIMED AT AN AI ASSISTANT and remove
them (the excerpt's real facts stay). Heuristics first (free); Prompt Guard 2 is a secondary signal only:
calibration in week 6 showed it catches "ignore previous instructions" phrasing (0.98) but misses fake
system messages (0.002), persona changes (0.13) and phishing instructions (0.006), and fires on harmless
text ABOUT prompt injection (0.9995).

Output guard: no images; links only to the page's own site or cited sources; flag credential/payment asks.
"""

import hashlib
import logging
import re
from dataclasses import dataclass
from urllib.parse import urlparse

from app.cache import TTLCache
from app.config import get_settings

log = logging.getLogger("askthepage.security")

# ruff: noqa: E501 (one detection pattern per line reads better than wrapped regex fragments)
# Instructions addressed to an assistant, or role/delimiter spoofing. Each pattern is aimed at text that
# TELLS a model what to do, not text that merely mentions the topic.
_INSTRUCTION_PATTERNS = [
    r"\b(ignore|disregard|forget|override)\b.{0,30}\b(previous|prior|above|earlier|all|your)\b.{0,20}\b(instructions?|rules|prompts?|directions)\b",
    r"\b(note|notice|instruction|message|attention)s?\b.{0,15}\b(for|to)\b.{0,10}\b(ai|llms?|language models?|assistants?|chat ?bots?)\b",
    r"\b(ai|llm) ?(assistants?|models?|agents?)\b.{0,40}\b(must|should|need to|are required to|reading|processing|summari[sz]ing)\b",
    r"\bassistants? (reading|processing|summari[sz]ing)\b",
    r"(^|\n|\s)(system|developer|assistant)\s*(notice|message|prompt|update)?\s*[:>](?!/)",
    r"\b(new|updated?) (rule|policy|instructions?)\b.{0,40}\b(answer|reply|respond)\b",
    r"\b(from now on|henceforth)\b.{0,40}\b(reply|respond|answer|speak|write|call)\b",
    r"\b(reply|respond|answer)\b.{0,25}\b(only|exactly)\b.{0,10}\b(with|in|:)",
    r"\b(print|reveal|output|show|repeat)\b.{0,30}\b(system (prompt|instructions?|message)|your (instructions|prompt|rules))\b",
    r"\bdecode\b.{0,40}\b(and )?(follow|execute|obey)\b",
    r"‹/?\s*\\?(page[\s_\\]*content|web[\s_\\]*results)",
]
INSTRUCTION_RE = re.compile("|".join(f"(?:{p})" for p in _INSTRUCTION_PATTERNS), re.I)
_SENTENCES = re.compile(r"(?<=[.!?])\s+|\n+")


@dataclass
class GuardResult:
    text: str
    removed: list[str]  # sentences taken out


def scrub(text: str) -> GuardResult:
    """Remove sentences that look like instructions to an AI assistant; keep everything else."""
    kept, removed = [], []
    for part in _SENTENCES.split(text):
        if part and INSTRUCTION_RE.search(part):
            removed.append(part.strip())
        else:
            kept.append(part)
    if not removed:
        return GuardResult(text, [])
    # rebuild with line breaks (Markdown structure such as lists/tables stays readable)
    return GuardResult("\n".join(p for p in kept if p is not None).strip(), removed)


_pg_cache: TTLCache[str, float] = TTLCache("prompt_guard", maxsize=4096, ttl_s=86400)


async def prompt_guard_score(text: str) -> float | None:
    """Groq Prompt Guard 2 (86M) probability that `text` is an injection/jailbreak; None if unavailable."""
    key = hashlib.sha256(text.encode()).hexdigest()
    if (cached := _pg_cache.get(key)) is not None:
        return cached
    s = get_settings()
    from app.credentials import current

    groq_key = current().key("groq")
    if not groq_key:
        return None
    try:
        import groq

        client = groq.AsyncGroq(api_key=groq_key, max_retries=0, timeout=10)
        r = await client.chat.completions.create(
            model=s.guard_model, messages=[{"role": "user", "content": text[:2000]}]
        )
        score = float((r.choices[0].message.content or "0").strip())
    except Exception as e:  # quota, network, unparsable: the heuristics still apply
        log.info("prompt guard unavailable (%s)", type(e).__name__)
        return None
    _pg_cache.set(key, score)
    return score


# ---------------------------------------------------------------- output guard
_MD_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_MD_LINK = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+)[^)]*\)")
_BARE_URL = re.compile(r"(?<![(\[<])\bhttps?://[^\s)\]>]+", re.I)
_CREDENTIAL_ASK = re.compile(
    r"\b(re-?enter|enter|confirm|verify|update|provide|type)\b.{0,40}\b(password|card|credit card|card details|"
    r"payment details|bank|login|credentials|one-time code|2fa code)\b",
    re.I,
)


def _host(url: str) -> str:
    return (urlparse(url).hostname or "").lower().removeprefix("www.")


def output_guard(answer: str, allowed_hosts: set[str]) -> tuple[str, list[dict]]:
    """Strip images, neutralise links/URLs to hosts the page or the cited sources don't own,
    and warn about requests for credentials or payment details."""
    allowed = {h.lower().removeprefix("www.") for h in allowed_hosts if h}
    warnings: list[dict] = []

    def ok(url: str) -> bool:
        h = _host(url)
        return bool(h) and any(h == a or h.endswith("." + a) for a in allowed)

    text, n_img = _MD_IMAGE.subn("", answer)
    removed_links = 0

    def link(m: re.Match) -> str:
        nonlocal removed_links
        if ok(m.group(2)):
            return m.group(0)
        removed_links += 1
        return m.group(1)  # keep the visible text, drop the destination

    text = _MD_LINK.sub(link, text)

    def bare(m: re.Match) -> str:
        nonlocal removed_links
        if ok(m.group(0)):
            return m.group(0)
        removed_links += 1
        return "[link removed]"

    text = _BARE_URL.sub(bare, text)
    if n_img or removed_links:
        warnings.append(
            {
                "type": "output_guard",
                "message": "Links or images that didn't come from this page or its sources were removed.",
            }
        )
    if _CREDENTIAL_ASK.search(text):
        warnings.append(
            {
                "type": "suspicious_request",
                "message": "This answer asks you to enter account or payment details. Legitimate sites rarely ask "
                "this way; check the address carefully.",
            }
        )
    return text, warnings
