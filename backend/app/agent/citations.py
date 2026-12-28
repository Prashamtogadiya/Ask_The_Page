"""Turn [c3]-style markers in the answer into citations with short, highlightable quotes.

The quote is the 1–2 sentences of the cited chunk that overlap most with the answer sentence that
cites it (word overlap — no model needed), converted from Markdown to plain text so the extension
can find it in the page's DOM.
"""

import re
from dataclasses import asdict, dataclass

from app.repository import ChunkRecord

# Accepts [c3], [c3, c5], [c3][c5], gpt-oss's native 【c3】 / 【c3†L1-L4】, full-width ［c3］ and
# markdown-escaped \[c3\]. Invisible characters (zero-width spaces etc.) are removed first: the model
# really emitted "[\u200bc54]" (verified week 2).
# Case-insensitive: the model also wrote [C5] (week 5 eval).
CITE_RE = re.compile(r"\\?[\[【［]\s*c\d+(?:†[^\]】］]*)?(?:\s*[,;]\s*c\d+(?:†[^\]】］]*)?)*\s*\\?[\]】］]", re.I)
_INVISIBLE = re.compile(r"[\u200b-\u200f\u2060\ufeff\u00ad]")


def clean_invisible(text: str) -> str:
    return _INVISIBLE.sub("", text)


_ID_RE = re.compile(r"c(\d+)", re.I)
_WORD = re.compile(r"[a-z0-9]+")
_STOP = set("the a an and or of to in on for is are was were be by with as at it this that from which".split())


@dataclass
class Citation:
    id: str  # "c3"
    chunk_no: int
    heading_path: str
    quote: str  # plain text, as it should appear on the page
    url: str | None = None  # code: the file at that commit and lines (github.com/…/blob/<sha>/path#L12-L30)
    kind: str | None = None  # "code" for a repository's files


def strip_markdown(md: str) -> str:
    s = re.sub(r"```.*?```", " ", md, flags=re.S)  # code fences
    s = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", s)  # images → alt
    s = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", s)  # links → text
    s = re.sub(r"`([^`]*)`", r"\1", s)
    # bold/italic/strike only at word boundaries, so identifiers like task_type survive
    s = re.sub(r"(?<![\w*_~])(\*\*|__|\*|_|~~)(?=\S)(.+?)(?<=\S)\1(?![\w*_~])", r"\2", s)
    s = re.sub(r"^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)", "", s, flags=re.M)  # headings, quotes, lists
    s = re.sub(r"^\s*\|?[\s:|-]+\|?\s*$", "", s, flags=re.M)  # table separator rows
    s = re.sub(r"\s*\|\s*", " ", s)  # table pipes
    return re.sub(r"\s+", " ", s).strip()


def _units(md: str) -> list[str]:
    """Candidate quotes: each table row / list item / line, split further into sentences."""
    md = re.sub(r"```.*?```", " ", md, flags=re.S)
    out: list[str] = []
    for line in md.splitlines():
        plain = strip_markdown(line)
        if len(plain) < 8:
            continue
        out.extend(_sentences(plain) or [plain])
    return out


def _sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(])", text)
    return [p.strip() for p in parts if len(p.strip()) > 8]


def _words(text: str) -> set[str]:
    return {w for w in _WORD.findall(text.lower()) if w not in _STOP and len(w) > 1}


def best_quote(chunk_text: str, claim: str, max_chars: int = 300) -> str:
    units = _units(chunk_text) or [strip_markdown(chunk_text)]
    claim_w = _words(claim)
    scores = [len(claim_w & _words(u)) for u in units]
    i = max(range(len(units)), key=lambda j: scores[j])
    quote = units[i]
    if i + 1 < len(units) and scores[i + 1] > 0 and len(quote) + len(units[i + 1]) < max_chars:
        quote += " " + units[i + 1]  # take a neighbour if it also matches
    return quote[:max_chars]


def extract_citations(answer: str, chunks: list[ChunkRecord]) -> tuple[list[Citation], list[str]]:
    """Returns (citations in first-mention order, cited ids that weren't in the context)."""
    answer = clean_invisible(answer)
    by_no = {c.chunk_no: c for c in chunks}
    claims: dict[int, str] = {}
    invalid: list[str] = []
    # attribute each marker to the sentence it appears in
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", answer):
        for m in CITE_RE.finditer(sentence):
            for n in (int(x) for x in _ID_RE.findall(m.group(0))):
                if n not in by_no:
                    if f"c{n}" not in invalid:
                        invalid.append(f"c{n}")
                    continue
                claims[n] = claims.get(n, "") + " " + CITE_RE.sub("", sentence)
    cites = [
        Citation(f"c{n}", n, by_no[n].heading_path, best_quote(by_no[n].content, claim)) for n, claim in claims.items()
    ]
    return cites, invalid


# Web results are cited [w1], [w1, w3], 【w2】 … (same forms as page citations).
WEB_CITE_RE = re.compile(r"\\?[\[【［]\s*w\d+(?:†[^\]】］]*)?(?:\s*[,;]\s*w\d+(?:†[^\]】］]*)?)*\s*\\?[\]】］]", re.I)
_WEB_ID_RE = re.compile(r"w(\d+)", re.I)


def strip_all_citations(text: str) -> str:
    return WEB_CITE_RE.sub("", CITE_RE.sub("", clean_invisible(text))).strip()


def extract_web_citations(answer: str, results: list[dict]) -> tuple[list[dict], list[str]]:
    """Web citations in first-mention order: {id, kind: "web", chunk_no, heading_path, quote, url, title}.
    chunk_no is the result number (w3 → 3); the quote is the result sentence closest to the claim."""
    answer = clean_invisible(answer)
    by_no = {int(r["id"][1:]): r for r in results}
    claims: dict[int, str] = {}
    invalid: list[str] = []
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", answer):
        for m in WEB_CITE_RE.finditer(sentence):
            for n in (int(x) for x in _WEB_ID_RE.findall(m.group(0))):
                if n not in by_no:
                    if f"w{n}" not in invalid:
                        invalid.append(f"w{n}")
                    continue
                claims[n] = claims.get(n, "") + " " + WEB_CITE_RE.sub("", sentence)
    cites = [
        {
            "id": f"w{n}",
            "kind": "web",
            "chunk_no": n,
            "heading_path": by_no[n]["title"],
            "quote": best_quote(by_no[n]["content"], claim),
            "url": by_no[n]["url"],
            "title": by_no[n]["title"],
        }
        for n, claim in claims.items()
    ]
    return cites, invalid


def as_dicts(cites: list[Citation]) -> list[dict]:
    return [asdict(c) for c in cites]
