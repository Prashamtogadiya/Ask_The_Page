"""Chunking: header-aware split → recursive split to ≤ chunk_size tokens → merge tiny neighbours.

Each chunk keeps its heading path ("Installation > Requirements"), used both as a prefix when
embedding (cheap contextual retrieval) and as a label in the prompt and the UI.

Why merge? Gemini's free tier counts every embedded chunk as one request (100/minute), and many web
pages have lots of tiny sections. Merging small neighbours from the same section cuts the chunk count
a lot while keeping each sub-heading inside the merged text, so nothing is lost.
"""

import re
from dataclasses import dataclass, field

from langchain_text_splitters import MarkdownHeaderTextSplitter, RecursiveCharacterTextSplitter

from app.tokens import count_tokens

HEADERS = [("#", "h1"), ("##", "h2"), ("###", "h3")]
CHUNKER_VERSION = 3  # bump when cleaning/chunking changes → older pages are flagged "stale"

_IMAGE = re.compile(r"!\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)")
_REF_LINK = re.compile(r"\[\[(?:\d+|[a-z]|note \d+|citation needed)\]\]\((?:[^()]|\([^()]*\))*\)", re.I)
_LINK = re.compile(r"\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)")  # [text](url "title"), URLs may contain (...)
_EDIT = re.compile(r"\[\s*edit\s*\]", re.I)
_AUTOLINK = re.compile(r"<https?://[^>\s]+>")
# Defuddle writes Wikipedia references as Markdown footnotes: "[^34]" in the text plus a "[^34]: …"
# definition per reference (306 on the 1971 war page). Inline HTML (<sup>2</sup>, <span>) also survives.
_FOOTNOTE_REF = re.compile(r"\[\^[^\]\s]+\]")
_FOOTNOTE_DEF = re.compile(r"(?m)^\[\^[^\]\s]+\]:.*(?:\n(?:[ \t]+.*)?)*?(?=\n\S|\Z)")
_INLINE_HTML = re.compile(
    r"</?(?:sup|sub|span|small|abbr|cite|br|wbr|bdi|i|b|em|strong|u|s|mark|time|data)\b[^>]*>", re.I
)


def clean_markdown(md: str) -> str:
    """Keep what a reader sees, drop what only a browser needs (PROJECT_PLAN.md §12.1).
    Link URLs, Wikipedia reference markers ([1]) and [edit] links add tokens and noise for both
    keyword and vector search (verified week 3: the LLM article's intro ranked 49/165 for "what is llm")."""
    s = _FOOTNOTE_DEF.sub("", md)  # before removing refs: definitions start with "[^n]:"
    s = _FOOTNOTE_REF.sub("", s)
    s = _INLINE_HTML.sub("", s)
    s = _IMAGE.sub(lambda m: m.group(1), s)
    s = _REF_LINK.sub("", s)
    s = _LINK.sub(lambda m: m.group(1), s)
    s = _AUTOLINK.sub("", s)
    s = _EDIT.sub("", s)
    s = re.sub(r"\[\s*\]", "", s)  # empty link texts left behind
    s = re.sub(r"[ \t]+\n", "\n", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


@dataclass(frozen=True)
class Chunk:
    chunk_no: int
    heading_path: str
    content: str
    token_count: int
    meta: dict | None = None  # code chunks: path, lines, language, scope, defines


@dataclass
class _Piece:
    path: tuple[str, ...]
    parts: list[tuple[tuple[str, ...], str]] = field(default_factory=list)  # (own path, text)
    tokens: int = 0


def chunk_markdown(
    markdown: str, *, chunk_size: int = 400, chunk_overlap: int = 50, min_tokens: int = 120
) -> list[Chunk]:
    sections = MarkdownHeaderTextSplitter(HEADERS, strip_headers=True).split_text(clean_markdown(markdown))
    splitter = RecursiveCharacterTextSplitter.from_tiktoken_encoder(
        encoding_name="o200k_base",  # same tokenizer family as gpt-oss
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        disallowed_special=(),  # pages may legitimately contain text like "<|endoftext|>"
    )
    pieces: list[_Piece] = []
    for section in sections:
        path = tuple(section.metadata[k] for k in ("h1", "h2", "h3") if k in section.metadata)
        for raw in splitter.split_text(section.page_content):
            text = raw.strip()
            if _has_words(text):
                pieces.append(_Piece(path, [(path, text)], count_tokens(text)))

    merged = _merge_small(pieces, chunk_size, min_tokens)
    out = []
    for p in merged:
        content = _render(p)
        out.append(Chunk(len(out), " > ".join(p.path), content, count_tokens(content)))
    return out


def _merge_small(pieces: list[_Piece], chunk_size: int, min_tokens: int) -> list[_Piece]:
    merged: list[_Piece] = []
    for p in pieces:
        prev = merged[-1] if merged else None
        if prev and (prev.tokens < min_tokens or p.tokens < min_tokens):
            common = _common_prefix(prev.path, p.path)
            same_parent = len(common) >= min(2, len(prev.path), len(p.path))  # same h1 > h2
            # +12 tokens of headroom for sub-heading lines added when rendering
            if same_parent and prev.tokens + p.tokens + 12 <= chunk_size:
                prev.parts.extend(p.parts)
                prev.path, prev.tokens = common, prev.tokens + p.tokens + 12
                continue
        merged.append(_Piece(p.path, list(p.parts), p.tokens))
    return merged


def _render(p: _Piece) -> str:
    """Text of a (possibly merged) chunk; parts from deeper sections keep their sub-heading."""
    lines, last_heading = [], None
    for own_path, text in p.parts:
        if len(own_path) > len(p.path) and own_path != last_heading:
            lines.append(f"**{own_path[-1]}**")
        last_heading = own_path
        lines.append(text)
    return "\n\n".join(lines)


def _common_prefix(a: tuple[str, ...], b: tuple[str, ...]) -> tuple[str, ...]:
    n = 0
    while n < min(len(a), len(b)) and a[n] == b[n]:
        n += 1
    return a[:n]


def embedding_text(chunk: Chunk, page_title: str = "") -> str:
    """What gets embedded: title + heading path + content (the path often names the topic)."""
    path = " > ".join(p for p in (page_title.strip(), chunk.heading_path) if p)
    return f"{path}\n\n{chunk.content}" if path else chunk.content


def _has_words(text: str) -> bool:
    return bool(re.search(r"\w{2,}", text))
