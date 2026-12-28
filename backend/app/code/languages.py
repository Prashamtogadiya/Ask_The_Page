"""Languages the code chunker parses, and what counts as a definition in each (PROJECT_PLAN.md §25.2).

Grammars come from the tree-sitter project's own per-language wheels (pinned in pyproject.toml): the compiled
grammar ships inside the package, so nothing is downloaded at run time. (tree-sitter-language-pack 2.x was tried and
dropped: it fetched 27 MB of grammars from the network on first use.)
"""

import importlib
from dataclasses import dataclass
from functools import cache

from tree_sitter import Language, Node, Parser


@dataclass(frozen=True)
class LangSpec:
    name: str
    module: str
    factory: str
    definitions: frozenset[str]  # node types that define a named symbol
    kinds: dict[str, str]  # node type → symbol kind (function, class, method, …)


def _spec(name, module, factory, kinds: dict[str, str]) -> LangSpec:
    return LangSpec(name, module, factory, frozenset(kinds), kinds)


_JS_KINDS = {
    "function_declaration": "function",
    "generator_function_declaration": "function",
    "class_declaration": "class",
    "method_definition": "method",
    "variable_declarator": "function",  # const f = () => …  (only when its value is a function: see is_definition)
}
_TS_KINDS = {
    **_JS_KINDS,
    "abstract_class_declaration": "class",
    "interface_declaration": "interface",
    "type_alias_declaration": "type",
    "enum_declaration": "enum",
    "function_signature": "function",
}

LANGS: dict[str, LangSpec] = {
    s.name: s
    for s in [
        _spec(
            "python", "tree_sitter_python", "language", {"function_definition": "function", "class_definition": "class"}
        ),
        _spec("javascript", "tree_sitter_javascript", "language", _JS_KINDS),
        _spec("typescript", "tree_sitter_typescript", "language_typescript", _TS_KINDS),
        _spec("tsx", "tree_sitter_typescript", "language_tsx", _TS_KINDS),
        _spec(
            "java",
            "tree_sitter_java",
            "language",
            {
                "class_declaration": "class",
                "interface_declaration": "interface",
                "enum_declaration": "enum",
                "record_declaration": "class",
                "method_declaration": "method",
                "constructor_declaration": "method",
            },
        ),
        _spec(
            "go",
            "tree_sitter_go",
            "language",
            {"function_declaration": "function", "method_declaration": "method", "type_spec": "type"},
        ),
        _spec(
            "rust",
            "tree_sitter_rust",
            "language",
            {
                "function_item": "function",
                "struct_item": "struct",
                "enum_item": "enum",
                "trait_item": "trait",
                "impl_item": "impl",
                "mod_item": "module",
            },
        ),
        _spec(
            "c",
            "tree_sitter_c",
            "language",
            {"function_definition": "function", "struct_specifier": "struct", "enum_specifier": "enum"},
        ),
        _spec(
            "cpp",
            "tree_sitter_cpp",
            "language",
            {
                "function_definition": "function",
                "class_specifier": "class",
                "struct_specifier": "struct",
                "enum_specifier": "enum",
                "namespace_definition": "namespace",
            },
        ),
        _spec(
            "csharp",
            "tree_sitter_c_sharp",
            "language",
            {
                "class_declaration": "class",
                "interface_declaration": "interface",
                "struct_declaration": "struct",
                "enum_declaration": "enum",
                "record_declaration": "class",
                "method_declaration": "method",
                "constructor_declaration": "method",
                "namespace_declaration": "namespace",
            },
        ),
        _spec(
            "ruby",
            "tree_sitter_ruby",
            "language",
            {"method": "method", "singleton_method": "method", "class": "class", "module": "module"},
        ),
        _spec(
            "php",
            "tree_sitter_php",
            "language_php",
            {
                "function_definition": "function",
                "class_declaration": "class",
                "interface_declaration": "interface",
                "trait_declaration": "trait",
                "method_declaration": "method",
            },
        ),
        _spec("bash", "tree_sitter_bash", "language", {"function_definition": "function"}),
    ]
}

EXTENSIONS: dict[str, str] = {
    ".py": "python",
    ".pyi": "python",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "javascript",
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "tsx",
    ".java": "java",
    ".go": "go",
    ".rs": "rust",
    ".c": "c",
    ".h": "c",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".cxx": "cpp",
    ".hpp": "cpp",
    ".hh": "cpp",
    ".cs": "csharp",
    ".rb": "ruby",
    ".php": "php",
    ".sh": "bash",
    ".bash": "bash",
}
# fenced code blocks in pages and PDFs: ```py, ```js, …
FENCE_ALIASES = {
    "py": "python",
    "python3": "python",
    "js": "javascript",
    "node": "javascript",
    "ts": "typescript",
    "golang": "go",
    "rs": "rust",
    "c++": "cpp",
    "cs": "csharp",
    "c#": "csharp",
    "rb": "ruby",
    "sh": "bash",
    "shell": "bash",
    "zsh": "bash",
    "console": "bash",
}


def language_for_path(path: str) -> str | None:
    lower = path.lower()
    dot = lower.rfind(".")
    return EXTENSIONS.get(lower[dot:]) if dot != -1 else None


def language_for_fence(info: str) -> str | None:
    tag = (info or "").strip().split()[0].lower() if (info or "").strip() else ""
    tag = FENCE_ALIASES.get(tag, tag)
    return tag if tag in LANGS else None


@cache
def parser_for(lang: str) -> Parser:
    spec = LANGS[lang]
    return Parser(Language(getattr(importlib.import_module(spec.module), spec.factory)()))


def is_definition(node: Node, spec: LangSpec) -> bool:
    if node.type not in spec.definitions:
        return False
    if node.type == "variable_declarator":  # only `const f = () => …` / `= function …`, not every variable
        value = node.child_by_field_name("value")
        return value is not None and value.type in ("arrow_function", "function_expression", "function")
    return symbol_name(node) is not None


def symbol_name(node: Node) -> str | None:
    """The defined name: the `name` field in most grammars; C/C++ functions keep it inside the declarator; Rust
    `impl` blocks are named after their type."""
    for field in ("name", "type"):
        n = node.child_by_field_name(field)
        if n is not None and n.type not in ("primitive_type",) and n.text:
            return n.text.decode("utf-8", "replace")[:200]
    declarator = node.child_by_field_name("declarator")
    while declarator is not None:
        if declarator.type in ("identifier", "field_identifier", "qualified_identifier", "destructor_name"):
            return declarator.text.decode("utf-8", "replace")[:200]
        declarator = declarator.child_by_field_name("declarator")
    return None


def signature(node: Node, source: bytes) -> str:
    """The definition's head: up to its body (`def f(x: int) -> str:`), on one line."""
    body = node.child_by_field_name("body")
    end = body.start_byte if body is not None else min(node.end_byte, node.start_byte + 300)
    head = source[node.start_byte : end].decode("utf-8", "replace")
    return " ".join(head.split())[:300].rstrip("{: ").strip()
