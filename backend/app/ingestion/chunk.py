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
    keyword and vector search (verified week 3: the LLM article's intro ranked 49/165 for "what is llm").
    Fenced code blocks are left exactly as they are: `handlers[key](event)` is code, not a link."""
    parts = re.split(r"(?ms)(^\s{0,3}```.*?^\s{0,3}```[ \t]*$)", md)
    if len(parts) > 1:
        out = [p if i % 2 else _clean_prose(p) for i, p in enumerate(parts)]
        return re.sub(r"\n{3,}", "\n\n", "\n".join(x.strip("\n") for x in out if x.strip())).strip()
    return _clean_prose(md)


def _clean_prose(md: str) -> str:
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
    # LangChain's header splitter strips every line, code included: protect code indentation through it (§25.2)
    sections = MarkdownHeaderTextSplitter(HEADERS, strip_headers=True).split_text(
        _protect_indent(clean_markdown(markdown))
    )
    for section in sections:
        section.page_content = _restore_indent(section.page_content)
    splitter = RecursiveCharacterTextSplitter.from_tiktoken_encoder(
        encoding_name="o200k_base",  # same tokenizer family as gpt-oss
        chunk_size=chunk_size,
        chunk_overlap=chunk_overlap,
        disallowed_special=(),  # pages may legitimately contain text like "<|endoftext|>"
    )
    pieces: list[_Piece] = []
    for section in sections:
        path = tuple(section.metadata[k] for k in ("h1", "h2", "h3") if k in section.metadata)
        for raw in split_blocks(section.page_content, splitter, chunk_size):
            text = raw.strip()
            if _has_words(text):
                pieces.append(_Piece(path, [(path, text)], count_tokens(text)))

    merged = _merge_small(pieces, chunk_size, min_tokens)
    out = []
    for p in merged:
        content = _render(p)
        out.append(Chunk(len(out), " > ".join(p.path), content, count_tokens(content)))
    return out


# Leading whitespace of lines inside fenced code, as visible markers that survive line.strip() (and the splitter's
# non-printable filter), turned back afterwards. U+2045/U+2046 (⁅ ⁆) don't start lines of real code.
_SP, _TAB = "\u2045", "\u2046"
_LEAD = re.compile(r"^[ \t]+")
_LEAD_MARK = re.compile(f"^[{_SP}{_TAB}]+", re.M)


def _protect_indent(md: str) -> str:
    out, fence = [], ""
    for line in md.split("\n"):
        stripped = line.strip()
        if not fence and (stripped.startswith("```") and stripped.count("```") == 1 or stripped.startswith("~~~")):
            fence = stripped[:3]
            out.append(line)
            continue
        if fence and stripped.startswith(fence):
            fence = ""
            out.append(line)
            continue
        if fence:
            out.append(_LEAD.sub(lambda m: m.group(0).replace(" ", _SP).replace("\t", _TAB), line))
        else:
            out.append(line)
    return "\n".join(out)


def _restore_indent(text: str) -> str:
    return _LEAD_MARK.sub(lambda m: m.group(0).replace(_SP, " ").replace(_TAB, "\t"), text)


_FENCE = re.compile(r"^\s{0,3}(```+|~~~+)\s*([^`\s]*)?.*$")
_TABLE_ROW = re.compile(r"^\s*\|.*\|\s*$")
_TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")


def _blocks(text: str) -> list[tuple[str, str, str]]:
    """The section as (kind, text, info) blocks: "code" (a fenced block, without its fences; info = its language
    tag), "table" (a Markdown table) and "prose" (everything else, exactly as it was)."""
    lines = text.split("\n")
    out: list[tuple[str, str, str]] = []
    prose: list[str] = []

    def flush() -> None:
        if prose:
            out.append(("prose", "\n".join(prose), ""))
            prose.clear()

    i = 0
    while i < len(lines):
        m = _FENCE.match(lines[i])
        if m:
            fence, close = m.group(1), None
            for j in range(i + 1, len(lines)):
                if lines[j].strip().startswith(fence[0] * len(fence)) and not lines[j].strip().strip(fence[0]):
                    close = j
                    break
            if close is not None:
                flush()
                out.append(("code", "\n".join(lines[i + 1 : close]), (m.group(2) or "").strip()))
                i = close + 1
                continue
        if _TABLE_ROW.match(lines[i]) and i + 1 < len(lines) and _TABLE_RULE.match(lines[i + 1]):
            end = i + 2
            while end < len(lines) and _TABLE_ROW.match(lines[end]):
                end += 1
            flush()
            out.append(("table", "\n".join(lines[i:end]), ""))
            i = end
            continue
        prose.append(lines[i])
        i += 1
    flush()
    return out


def split_blocks(text: str, splitter: RecursiveCharacterTextSplitter, chunk_size: int) -> list[str]:
    """Split a section to ≤ chunk_size tokens without cutting code or tables in the wrong place (§25.2):
    prose as before; a code block whole when it fits, else along its syntax tree (cAST, by its language tag), each
    piece still a fenced block; a table whole when it fits, else by rows with its header row repeated."""
    out: list[str] = []
    for kind, body, info in _blocks(text):
        if kind == "prose":
            out.extend(splitter.split_text(body))
        elif kind == "code":
            fenced = f"```{info}\n{body}\n```"
            if count_tokens(fenced) <= chunk_size:
                out.append(fenced)
                continue
            from app.code.chunker import chunk_source, line_chunks
            from app.code.languages import language_for_fence

            lang = language_for_fence(info)
            budget = chunk_size * 3  # non-whitespace characters: code runs ~3 per token
            pieces = chunk_source("block", body, lang, budget)[0] if lang else line_chunks("block", body, None, budget)
            out.extend(f"```{info}\n{piece.content}\n```" for piece in pieces)
        else:
            if count_tokens(body) <= chunk_size:
                out.append(body)
                continue
            rows = body.split("\n")
            head, rest = rows[:2], rows[2:]
            group: list[str] = []
            for row in rest:
                if group and count_tokens("\n".join(head + group + [row])) > chunk_size:
                    out.append("\n".join(head + group))
                    group = []
                group.append(row)
            if group:
                out.append("\n".join(head + group))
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
