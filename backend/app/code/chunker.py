"""Code chunks that follow the syntax tree: cAST (Zhang et al., EMNLP 2025 Findings, arXiv 2506.15655).

Deterministic, no LLM anywhere:
1. Parse the file with tree-sitter.
2. Split-then-merge over the syntax tree: walk sibling nodes, packing them into a chunk while it stays under the
   budget; a node too big on its own is split into its children, recursively; a leaf still too big (a huge string)
   is cut by lines. Then adjacent small chunks are merged while they fit.
3. Size is measured in non-whitespace characters (as the paper does), so indentation doesn't count.
Chunks are whole lines, never overlap, and keep the file's exact text. Each carries its line range, its scope (the
enclosing definitions' signatures, e.g. `class Repo > def get_page(self, page_id)`) and the symbols it defines.
A file the parser doesn't know (or can't parse) falls back to line chunks that prefer blank-line boundaries.
"""

from dataclasses import dataclass, field

from tree_sitter import Node

from app.code.languages import LANGS, is_definition, language_for_path, parser_for, signature, symbol_name

MAX_NWS = 1500  # non-whitespace characters per chunk (≈ 400–500 tokens of code)


@dataclass
class Symbol:
    name: str
    qualified: str  # Repo.get_page
    kind: str
    path: str
    start_line: int
    end_line: int
    signature: str


@dataclass
class CodeChunk:
    path: str
    language: str | None
    start_line: int  # 1-based, inclusive
    end_line: int
    content: str
    scope: list[str] = field(default_factory=list)  # signatures of the enclosing definitions, outermost first
    defines: list[str] = field(default_factory=list)  # qualified names of symbols starting in this chunk

    def header(self) -> str:
        """Context for search (BM25 and embeddings), never shown as code: where this chunk lives."""
        parts = [f"{self.path}:{self.start_line}-{self.end_line}"]
        if self.scope:
            parts.append(" > ".join(self.scope))
        if self.defines:
            parts.append("defines " + ", ".join(self.defines[:12]))
        return " · ".join(parts)


class _Sizer:
    """Non-whitespace characters in any byte span, in O(1) (a prefix sum)."""

    def __init__(self, source: bytes) -> None:
        acc, total = [0], 0
        for b in source:
            total += b not in b" \t\r\n\f\v"
            acc.append(total)
        self.acc = acc

    def span(self, start: int, end: int) -> int:
        return self.acc[end] - self.acc[start]

    def node(self, n: Node) -> int:
        return self.span(n.start_byte, n.end_byte)


def chunk_code(path: str, text: str, budget: int = MAX_NWS) -> tuple[list[CodeChunk], list[Symbol]]:
    lang = language_for_path(path)
    if lang is None:
        return line_chunks(path, text, None, budget), []
    return chunk_source(path, text, lang, budget)


def chunk_source(path: str, text: str, lang: str, budget: int = MAX_NWS) -> tuple[list[CodeChunk], list[Symbol]]:
    source = text.encode("utf-8")
    try:
        tree = parser_for(lang).parse(source)
    except Exception:  # a grammar problem must never stop indexing: plain line chunks instead
        return line_chunks(path, text, lang, budget), []
    sizer = _Sizer(source)
    lines = text.split("\n")

    # 1–2. split: groups of sibling nodes, each within the budget (or a single oversized leaf)
    groups = _split(list(tree.root_node.children), sizer, budget)
    spans: list[tuple[int, int]] = []
    for g in groups:
        first, last = g[0], g[-1]
        if sizer.span(first.start_byte, last.end_byte) > budget and len(g) == 1 and not first.children:
            spans.extend(_line_spans(lines, first.start_point[0], last.end_point[0], budget))
        else:
            spans.append((first.start_point[0], _end_row(last)))
    spans = _normalize(spans)
    # 2b. merge: adjacent small chunks while they fit
    spans = _merge(spans, lines, budget)
    # whole lines can carry a little more than their nodes (a trailing comment is a node of its own on the same
    # line): any span still over the budget is cut by lines, so the limit always holds
    spans = [
        piece
        for s, e in spans
        for piece in (_line_spans(lines, s, e, budget) if _nws(lines, s, e) > budget else [(s, e)])
    ]

    defs = _definitions(tree.root_node, lang, source, path)
    chunks = []
    for start, end in spans:
        end = _last_text_row(lines, start, end)
        content = "\n".join(lines[start : end + 1]).rstrip()
        if not content.strip():
            continue
        s, e = start + 1, end + 1
        scope = [d.signature for d in defs if d.start_line < s and d.end_line >= e]
        defines = [d.qualified for d in defs if s <= d.start_line <= e]
        chunks.append(CodeChunk(path, lang, s, e, content, scope, defines))
    return chunks, defs


def _last_text_row(lines: list[str], start: int, end: int) -> int:
    """A chunk ends on its last line with text: a citation must not point past the code (or the file's end)."""
    while end > start and not lines[end].strip():
        end -= 1
    return end


def _end_row(n: Node) -> int:
    """The last row with text: a node ending at column 0 really ended on the previous line."""
    row, col = n.end_point
    return row - 1 if col == 0 and row > n.start_point[0] else row


def _split(nodes: list[Node], sizer: _Sizer, budget: int, first_room: int | None = None) -> list[list[Node]]:
    """Pack sibling nodes into groups within the budget; split an oversized node into its children. `first_room`:
    the space left in the first group (its head is waiting to be prepended)."""
    groups: list[list[Node]] = []
    cur: list[Node] = []
    cur_size = 0

    def room() -> int:
        return first_room if first_room is not None and not groups else budget

    for n in nodes:
        size = sizer.node(n)
        if size > room() and not cur and n.children:
            sub = _split(list(n.children), sizer, budget, room() if first_room is not None and not groups else None)
            groups.extend(sub)
        elif size > budget:
            if n.children:
                # the small siblings before it (a definition's head: `def huge(factor):`, decorators, a comment)
                # go with its first piece: split it leaving room for them, rather than leave a one-line chunk
                head = sizer.span(cur[0].start_byte, cur[-1].end_byte) if cur else 0
                if cur and head <= budget // 4:
                    sub = _split(list(n.children), sizer, budget, first_room=room() - head)
                    sub[0] = cur + sub[0]
                else:
                    if cur:
                        groups.append(cur)
                    sub = _split(list(n.children), sizer, budget)
                groups.extend(sub)
            else:
                if cur:
                    groups.append(cur)
                groups.append([n])  # an oversized leaf (a huge string): cut by lines later
            cur, cur_size = [], 0
        elif cur and cur_size + size > room():
            groups.append(cur)
            cur, cur_size = [n], size
        else:
            cur.append(n)
            cur_size += size
    if cur:
        groups.append(cur)
    return groups


def _normalize(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Whole lines, in order, never overlapping (two nodes can share a line: the later one starts below it)."""
    out: list[tuple[int, int]] = []
    for start, end in sorted(spans):
        if out and start <= out[-1][1]:
            start = out[-1][1] + 1
        if start <= end:
            out.append((start, end))
    return out


def _nws(lines: list[str], start: int, end: int) -> int:
    return sum(len("".join(line.split())) for line in lines[start : end + 1])


def _merge(spans: list[tuple[int, int]], lines: list[str], budget: int) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for start, end in spans:
        if out and _nws(lines, out[-1][0], end) <= budget:
            out[-1] = (out[-1][0], end)
        else:
            out.append((start, end))
    return out


def _line_spans(lines: list[str], start: int, end: int, budget: int) -> list[tuple[int, int]]:
    """Cut rows start..end into pieces within the budget, preferring to end a piece at a blank line."""
    out: list[tuple[int, int]] = []
    piece_start, size, last_blank = start, 0, None
    for row in range(start, end + 1):
        line = lines[row] if row < len(lines) else ""
        n = len("".join(line.split()))
        if size + n > budget and row > piece_start:
            cut = last_blank if last_blank is not None and last_blank > piece_start else row - 1
            out.append((piece_start, cut))
            piece_start = cut + 1
            size = _nws(lines, piece_start, row - 1) if piece_start <= row - 1 else 0
            last_blank = None
        size += n
        if not line.strip():
            last_blank = row
    if piece_start <= end:
        out.append((piece_start, end))
    return out


def line_chunks(path: str, text: str, lang: str | None, budget: int = MAX_NWS) -> list[CodeChunk]:
    lines = text.split("\n")
    chunks = []
    for start, end in _line_spans(lines, 0, len(lines) - 1, budget):
        end = _last_text_row(lines, start, end)
        content = "\n".join(lines[start : end + 1]).rstrip()
        if content.strip():
            chunks.append(CodeChunk(path, lang, start + 1, end + 1, content))
    return chunks


def _definitions(root: Node, lang: str, source: bytes, path: str) -> list[Symbol]:
    """Every named definition, with its qualified name (Outer.inner) and signature, outermost first."""
    spec = LANGS[lang]
    out: list[Symbol] = []

    def walk(node: Node, parents: list[str]) -> None:
        for child in node.children:
            if is_definition(child, spec):
                name = symbol_name(child) or "?"
                target = child.parent if child.type == "variable_declarator" and child.parent else child
                out.append(
                    Symbol(
                        name=name,
                        qualified=".".join([*parents, name]),
                        kind=spec.kinds.get(child.type, "symbol"),
                        path=path,
                        start_line=target.start_point[0] + 1,
                        end_line=_end_row(target) + 1,
                        signature=signature(child, source)
                        if child.type != "variable_declarator"
                        else _decl_head(target, source),
                    )
                )
                walk(child, [*parents, name])
            else:
                walk(child, parents)

    walk(root, [])
    return out


def _decl_head(node: Node, source: bytes) -> str:
    """`const handler = async (req, res) =>`: the declaration up to the arrow function's body."""
    text = source[node.start_byte : node.end_byte].decode("utf-8", "replace")
    head = text.split("{", 1)[0] if "=>" not in text.split("{", 1)[0] else text.split("=>", 1)[0] + "=>"
    return " ".join(head.split())[:300]
