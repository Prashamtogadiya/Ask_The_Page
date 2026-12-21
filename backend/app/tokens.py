"""Token counting. o200k_base is the tokenizer family gpt-oss uses, so counts are close to what Groq bills.

(tiktoken is a tokenizer — a word-splitting table — not a model.)
"""

from functools import lru_cache

import tiktoken


@lru_cache
def _enc() -> tiktoken.Encoding:
    return tiktoken.get_encoding("o200k_base")


def count_tokens(text: str) -> int:
    return len(_enc().encode(text, disallowed_special=()))


def truncate_to_tokens(text: str, max_tokens: int) -> tuple[str, bool]:
    """Cut text to at most max_tokens. Returns (text, was_truncated)."""
    ids = _enc().encode(text, disallowed_special=())
    if len(ids) <= max_tokens:
        return text, False
    return _enc().decode(ids[:max_tokens]), True
