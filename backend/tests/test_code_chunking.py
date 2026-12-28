"""Code chunks that follow the syntax tree (cAST), secrets redacted, files filtered (PROJECT_PLAN.md §25.2).
Deterministic: no model is involved anywhere here."""

import pytest

from app.code.chunker import MAX_NWS, chunk_code, chunk_source, line_chunks
from app.code.files import attribute_patterns, decide
from app.code.languages import LANGS, language_for_fence, language_for_path, parser_for
from app.code.secrets import REDACTED, is_secret_file, redact

PY = '''"""A module."""
import os


def top(a, b):
    """Add."""
    return a + b


class Repo:
    """Stores pages."""

    def __init__(self, url: str) -> None:
        self.url = url

    def get_page(self, page_id: str) -> dict:
        return {"id": page_id}

    async def delete(self, page_id: str) -> bool:
        return True
'''


def nws(text: str) -> int:
    return len("".join(text.split()))


def test_every_supported_grammar_loads_offline():
    for lang in LANGS:
        assert parser_for(lang).parse(b"x") is not None


def test_small_files_stay_whole_with_symbols_and_signatures():
    chunks, symbols = chunk_code("src/repo.py", PY)
    assert len(chunks) == 1 and chunks[0].start_line == 1 and chunks[0].end_line == 20
    assert [s.qualified for s in symbols] == ["top", "Repo", "Repo.__init__", "Repo.get_page", "Repo.delete"]
    get_page = next(s for s in symbols if s.name == "get_page")
    assert get_page.kind == "function" and get_page.signature == "def get_page(self, page_id: str) -> dict"
    assert (get_page.start_line, get_page.end_line) == (16, 17)


def test_big_files_split_at_definition_boundaries_never_inside_one():
    methods = "\n".join(
        f"    def method_{i}(self, value):\n" + "".join(f"        x{j} = value * {j} + {i}\n" for j in range(12))
        for i in range(20)
    )
    src = f"class Big:\n{methods}\n"
    chunks, symbols = chunk_code("big.py", src, budget=400)
    assert len(chunks) > 3
    for s in symbols:
        if s.kind == "function":  # each method lies inside exactly one chunk
            inside = [c for c in chunks if c.start_line <= s.start_line and s.end_line <= c.end_line]
            assert len(inside) == 1, s.qualified
    assert all(nws(c.content) <= 400 for c in chunks)
    assert all(c.scope == ["class Big"] for c in chunks[1:])  # where each slice lives


def test_chunks_are_whole_lines_in_order_without_overlap_and_lose_no_code():
    src = open("app/repository.py", encoding="utf-8").read()
    chunks, _ = chunk_code("app/repository.py", src)
    lines = src.split("\n")
    last = 0
    for c in chunks:
        assert c.start_line > last and c.end_line >= c.start_line
        assert c.content == "\n".join(lines[c.start_line - 1 : c.end_line]).rstrip()
        last = c.end_line
    kept = "".join("".join(c.content.split()) for c in chunks)
    assert len(kept) == nws(src)  # every non-blank character is in exactly one chunk
    assert all(nws(c.content) <= MAX_NWS for c in chunks)


def test_an_oversized_function_is_split_inside_by_statements():
    body = "".join(f"    total = total + {i} * factor  # step {i}\n" for i in range(200))
    src = f"def huge(factor):\n    total = 0\n{body}    return total\n"
    chunks, _ = chunk_code("huge.py", src, budget=600)
    assert len(chunks) > 3 and all(nws(c.content) <= 600 for c in chunks)
    assert chunks[0].content.startswith("def huge(factor):\n    total = 0")  # the head stays with its code
    assert all(c.scope == ["def huge(factor)"] for c in chunks[1:])


@pytest.mark.parametrize(
    ("path", "src", "names"),
    [
        (
            "a.ts",
            "export class A { run(x: number): string { return ''; } }\nconst f = (a) => a;\n",
            ["A", "A.run", "f"],
        ),
        ("a.go", "package m\nfunc F() {}\ntype T struct{}\nfunc (t T) M() {}\n", ["F", "T", "M"]),
        ("a.rs", "struct S;\nimpl S { fn new() -> S { S } }\nfn main() {}\n", ["S", "S", "S.new", "main"]),
        ("A.java", "class A { void run() {} A() {} }\n", ["A", "A.run", "A.A"]),
        ("a.c", "int add(int a, int b) { return a + b; }\nstruct P { int x; };\n", ["add", "P"]),
        ("a.rb", "class A\n  def run\n  end\nend\n", ["A", "A.run"]),
    ],
)
def test_definitions_are_found_in_each_language(path, src, names):
    _, symbols = chunk_code(path, src)
    assert [s.qualified for s in symbols] == names


def test_unknown_languages_fall_back_to_line_chunks_at_blank_lines():
    text = "\n\n".join("\n".join(f"line {p}.{i} with some words" for i in range(10)) for p in range(30))
    chunks, symbols = chunk_code("notes.unknownext", text)
    assert symbols == [] and len(chunks) > 1 and chunks[0].language is None
    assert all(nws(c.content) <= MAX_NWS for c in chunks)
    assert line_chunks("x", "", None) == []


def test_fenced_code_languages_and_paths():
    assert language_for_fence("py") == "python" and language_for_fence("ts title=a.ts") == "typescript"
    assert language_for_fence("mermaid") is None and language_for_fence("") is None
    assert language_for_path("src/App.TSX") == "tsx" and language_for_path("README") is None
    chunks, _ = chunk_source("page#block-1", "def f():\n    return 1\n", "python")
    assert chunks[0].defines == ["f"]


def test_headers_say_where_a_chunk_lives():
    chunks, _ = chunk_code(
        "big.py", "class C:\n" + "".join(f"    def m{i}(self):\n        return {i}\n" for i in range(80)), 300
    )
    h = chunks[2].header()
    assert h.startswith("big.py:") and "class C" in h and "defines C.m" in h


# ---------------------------------------------------------------- secrets
def test_credentials_are_redacted_and_placeholders_kept():
    src = (
        'OPENAI_API_KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz012345"\n'
        "aws = 'AKIAABCDEFGHIJKLMNOP'\n"
        'db_password: "hunter2hunter2"\n'
        'tokenizer = "cl100k_base"\n'
        'api_key = "your-api-key"\n'
        'token = os.environ["GITHUB_TOKEN"]\n'
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\n"
    )
    out, n = redact(src)
    assert n == 4
    assert "sk-proj-abc" not in out and "AKIAABCD" not in out and "hunter2" not in out and "MIIEow" not in out
    assert 'tokenizer = "cl100k_base"' in out and 'api_key = "your-api-key"' in out  # not secrets
    assert out.count(REDACTED) == 4


@pytest.mark.parametrize(
    ("path", "secret"),
    [(".env", True), ("config/.env.production", True), (".env.example", False), ("certs/server.pem", True),
     ("~/.ssh/id_ed25519", True), ("app/secrets.yaml", True), ("src/secret_santa.py", False)],
)  # fmt: skip
def test_secret_files_are_skipped_whole(path, secret):
    assert is_secret_file(path) is secret


# ---------------------------------------------------------------- files
@pytest.mark.parametrize(
    ("path", "size", "head", "keep", "reason"),
    [
        ("src/app.py", 100, b"import os\n", True, ""),
        ("README.md", 100, b"# Hi\n", True, ""),
        ("package.json", 900, b"{}", True, ""),
        ("node_modules/x/index.js", 100, b"x", False, "dependency or build folder"),
        ("web/dist/app.js", 100, b"x", False, "dependency or build folder"),
        ("uv.lock", 100, b"x", False, "lockfile"),
        ("logo.png", 100, b"\x89PNG\x00\x00", False, "binary"),
        ("app.min.js", 100, b"x", False, "minified"),
        ("big.js", 10_000_000, b"x", False, "too large"),
        ("gen/api.pb.go", 100, b"// Code generated by protoc-gen-go. DO NOT EDIT.\n", False, "generated"),
        (".env", 100, b"KEY=1", False, "secrets file"),
        ("photo.jpg", 100, b"\xff\xd8\xff\xe0abc", False, "binary or not UTF-8"),
    ],
)
def test_file_filters(path, size, head, keep, reason):
    d = decide(path, size, head)
    assert d.keep is keep and (keep or d.reason == reason), d


def test_gitattributes_mark_generated_and_vendored_files():
    patterns = attribute_patterns("*.pb.go linguist-generated\nthird/** linguist-vendored=true\n*.md text\n")
    assert patterns == ["*.pb.go", "third/**"]
    assert decide("api/x.pb.go", 10, b"package x", patterns).reason == "marked generated or vendored"


def test_chunks_end_on_their_last_line_with_text():
    chunks = line_chunks("README.md", "# Demo\n\nA tiny repository.\n\n\n", None)
    assert [(c.start_line, c.end_line) for c in chunks] == [(1, 3)]
    code, _ = chunk_code("a.py", "def f():\n    return 1\n\n\n")
    assert code[0].end_line == 2


# ---------------------------------------------------------------- code and tables inside pages (D6)
def _page_with(code: str, table_rows: int = 0) -> str:
    table = ""
    if table_rows:
        table = "| Plan | Price | Seats |\n|---|---|---|\n" + "".join(
            f"| Plan {i} with a longer description | ${i}.00 per month | {i} seats |\n" for i in range(table_rows)
        )
    return f"# Guide\n\nSome text before the code.\n\n```python\n{code}```\n\n## Pricing\n\n{table}\nAfter the table.\n"


def test_a_long_code_block_in_a_page_is_split_along_its_syntax_and_stays_fenced():
    from app.ingestion.chunk import chunk_markdown

    funcs = "".join(
        f"def handler_{i}(event, context):\n" + "".join(f"    step_{j} = event.get('k{j}') or {i}\n" for j in range(14))
        + "    return step_0\n\n"
        for i in range(12)
    )  # fmt: skip
    chunks = chunk_markdown(_page_with(funcs))
    code_chunks = [c for c in chunks if "def handler_" in c.content]
    assert len(code_chunks) > 1
    for c in code_chunks:
        assert c.content.count("```python") == c.content.count("```") - c.content.count("```python")  # fenced pairs
        for i in range(12):  # a function is never cut: if it starts here, it ends here
            if f"def handler_{i}(" in c.content:
                body = c.content.split(f"def handler_{i}(", 1)[1]
                assert "return step_0" in body.split("def handler_", 1)[0]


def test_a_long_table_keeps_its_header_row_in_every_piece():
    from app.ingestion.chunk import chunk_markdown

    chunks = chunk_markdown(_page_with("x = 1\n", table_rows=60))
    table_chunks = [c for c in chunks if "Plan 1" in c.content or "| Plan 5" in c.content or "seats |" in c.content]
    assert len(table_chunks) > 1
    assert all("| Plan | Price | Seats |" in c.content for c in table_chunks)


def test_prose_only_sections_are_untouched_and_code_is_never_cleaned_like_links():
    from app.ingestion.chunk import _blocks, clean_markdown

    prose = "Para one.\n\nPara two with [a link](https://x.test)."
    assert _blocks(prose) == [("prose", prose, "")]
    md = "See [the docs](https://x.test).\n\n```js\nhandlers[key](event);\nconst a = [b](c);\n```\n"
    out = clean_markdown(md)
    assert "See the docs." in out and "handlers[key](event);" in out and "const a = [b](c);" in out
