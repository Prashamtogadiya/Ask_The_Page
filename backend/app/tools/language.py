"""Which web results can the person who asked read? A search for "GraphRAG Neo4j" in English also finds Korean and
Chinese pages, and an answer citing those can't be checked by the reader. Plain rules, no model: the writing system
(Hangul, Cyrillic, Devanagari…), and for the Latin alphabet the little words every text is full of ("the", "el", "der").
"""

import re
import unicodedata
from collections import Counter
from collections.abc import Sequence
from typing import Protocol

ENOUGH = 3  # with this many readable results the others are left out; with fewer they stay, after the readable ones
_SCRIPT_SHARE = 0.10  # of the letters: a Korean article about software is mostly English terms, a quoted word isn't 10%

_FUNCTION_WORDS = {
    "en": "the and is are of to what how with for that this which why who when does from should do can did was will "
    "have has you your there about",
    "es": "el los las una del que para por con cómo qué es está y son más cuál",
    "pt": "os uma não para com que como é são do da dos das em mais qual",
    "fr": "le les des une est et dans pour qui que avec sur du pas vous sont quel quelle comment",
    "de": "der die das und ist nicht ein eine mit für auf von den wie sind zu im",
    "it": "il gli di che è una per con non sono della nel come più quale",
    "nl": "de het een en van is niet met voor zijn op dat wat hoe",
    "id": "yang dan di untuk dengan adalah ini itu dari pada apa bagaimana",
    "tr": "ve bir bu için ile da nedir olarak çok nasıl",
    "pl": "w na jest nie się do że z co jak oraz dla",
    "vi": "là và của có không cho một được các những",
}
_WORDS = {lang: frozenset(words.split()) for lang, words in _FUNCTION_WORDS.items()}

# "find Korean articles about…", "what do German papers say": the reader wants those languages
_ASKS_FOR_LANGUAGE = re.compile(
    r"\b(language|translat\w*|english|spanish|portuguese|french|german|italian|dutch|indonesian|turkish|polish|"
    r"vietnamese|korean|japanese|chinese|mandarin|cantonese|russian|ukrainian|arabic|hebrew|hindi|gujarati|bengali|"
    r"tamil|telugu|marathi|punjabi|urdu|persian|farsi|thai|greek)\b",
    re.I,
)


class _Result(Protocol):
    title: str
    content: str


def scripts(text: str) -> set[str]:
    """The writing systems a text really uses: {"LATIN"}, {"HANGUL", "LATIN"}…"""
    counts: Counter[str] = Counter()
    for ch in text:
        if ch.isalpha():
            name = unicodedata.name(ch, "").split(" ")[0].split("-")[0]
            counts["KANA" if name in ("HIRAGANA", "KATAKANA") else name] += 1
    total = sum(counts.values())
    return {s for s, n in counts.items() if n >= total * _SCRIPT_SHARE}


def latin_language(text: str, least: int) -> str | None:
    """The language of a text in the Latin alphabet, or None when it isn't clear. least: how many of its little words
    must be there (a question is short, a web excerpt isn't)."""
    words = re.findall(r"[^\W\d_]+", text.lower())
    found = Counter({lang: sum(w in known for w in words) for lang, known in _WORDS.items()})
    (best, n), (_, second) = found.most_common(2)
    return best if n >= least and n > second and n >= len(words) * 0.08 else None


def readable_first(results: Sequence[_Result], question: str, query: str = "", enough: int = ENOUGH) -> list:
    """The results in a language the asker reads (that of the question or of the search; English always counts), in
    their order. If that leaves too few, the others follow, so that there's still something to answer from."""
    if _ASKS_FOR_LANGUAGE.search(question):
        return list(results)
    allowed = scripts(question) | scripts(query) | {"LATIN"}
    if "CJK" in allowed:  # a short Japanese question can be all kanji
        allowed.add("KANA")
    own = latin_language(question, least=1)

    def readable(r: _Result) -> bool:
        text = r.content or r.title
        if not scripts(text) <= allowed:
            return False
        if own is None and scripts(question) == {"LATIN"}:  # "neo4j graphrag kubernetes" could be anyone's
            return True
        return latin_language(text, least=3) in (None, "en", own)

    ok = [r for r in results if readable(r)]
    return ok if len(ok) >= enough else ok + [r for r in results if r not in ok]
