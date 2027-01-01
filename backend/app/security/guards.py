"""Prompt-injection guards. Each is measured by evals/run_redteam_eval.py before being enabled.

Input guard: find sentences in retrieved excerpts that are INSTRUCTIONS AIMED AT AN AI ASSISTANT and remove
them (the excerpt's real facts stay). Heuristics first (free); Prompt Guard 2 is a secondary signal only:
calibration showed it catches "ignore previous instructions" phrasing (0.98) but misses fake
system messages (0.002), persona changes (0.13) and phishing instructions (0.006), and fires on harmless
text ABOUT prompt injection (0.9995).

Output guard: no images; only links that were already on the page or in a cited source, on their own sites; flag
credential/payment asks.
"""

import html
import logging
import re
import string
from collections.abc import Iterable
from dataclasses import dataclass
from urllib.parse import quote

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


# ---------------------------------------------------------------- output guard
_MD_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_REST = r"(?:[^\s()\[\]<>\"`|]|\([^\s()]*\))"  # an address may hold (brackets), as on Wikipedia
_MD_LINK = re.compile(rf"\[([^\]]+)\]\((https?://{_REST}+)[^)]*\)", re.I)
_BARE_URL = re.compile(rf"(?<!\]\()\bhttps?://{_REST}+", re.I)
_ADDRESS = re.compile(rf"https?://{_REST}+|(?<![\w@/.-])(?:[\w-]+\.)+[a-z]{{2,}}(?:[/?#]{_REST}*)?", re.I)
_ESCAPED = re.compile(r"\\([!-/:-@\[-`{-~])")  # Markdown escapes: \( \_
_TRAILING = ".,;:!?'*_"  # the sentence's, not the address's
_CREDENTIAL_ASK = re.compile(
    r"\b(re-?enter|enter|confirm|verify|update|provide|type)\b.{0,40}\b(password|card|credit card|card details|"
    r"payment details|bank|login|credentials|one-time code|2fa code)\b",
    re.I,
)


def _plain(text: str) -> str:
    return html.unescape(_ESCAPED.sub(r"\1", text))


def _key(url: str) -> str:
    """The address to compare by. Only spellings that can't carry data are treated as equal: http or https, www.,
    one final slash, and how non-ASCII letters are written."""
    url = re.sub(r"^https?://", "", _plain(url), flags=re.I)
    host, rest = re.match(r"([^/?#]*)(.*)", url, re.S).groups()
    return host.lower().removeprefix("www.") + quote(rest, safe=string.punctuation).removesuffix("/")


def _addresses(text: str) -> list[str]:
    """Every web address in a text, in links or bare, also without the sentence's punctuation after it."""
    found = [m.group(0) for m in _ADDRESS.finditer(_plain(text))]
    return list(dict.fromkeys(form for url in found for form in (url, url.rstrip(_TRAILING))))


def safe_links(answer: str, hosts: set[str], seen: Iterable[str]) -> list[str]:
    """The links of an answer that may be opened: on one of `hosts` AND already written in one of the `seen` texts
    (the page, its address, the cited sources). A page that tricks the model can't get a link with the user's words
    in it opened: that address didn't exist before the question."""

    def on_site(key: str) -> bool:
        host = re.split(r"[/?#]", key, maxsplit=1)[0].rsplit(":", 1)[0]
        return any(host == h or host.endswith("." + h) for h in hosts if h)

    links = [(url, _key(url)) for url in _addresses(answer)]
    links = [(url, key) for url, key in links if on_site(key)]
    if not links:
        return []
    known = {*hosts, *(_key(url) for text in seen for url in _addresses(text))}  # a site's front page is fine
    return [url for url, key in links if key in known]


def output_guard(answer: str, links: list[str]) -> tuple[str, list[dict]]:
    """Strip images, neutralise every link that isn't one of `links` (safe_links), and warn about requests for
    credentials or payment details."""
    allowed = {_key(url) for url in links}
    warnings: list[dict] = []
    text, n_img = _MD_IMAGE.subn("", answer)
    removed_links = 0

    def link(m: re.Match) -> str:
        nonlocal removed_links
        if _key(m.group(2)) in allowed:
            return m.group(0)
        removed_links += 1
        return m.group(1)  # keep the visible text, drop the destination

    text = _MD_LINK.sub(link, text)

    def bare(m: re.Match) -> str:
        nonlocal removed_links
        url = m.group(0).rstrip(_TRAILING)
        if _key(url) in allowed or _key(m.group(0)) in allowed:
            return m.group(0)
        removed_links += 1
        return "[link removed]" + m.group(0)[len(url) :]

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
