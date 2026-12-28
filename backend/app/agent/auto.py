"""Auto, in the panel's model picker: each question goes to the answer model (strong) or the helper's model
(fast, cheap), by a few deterministic rules. No extra model call: the choice is instant, free, and explainable
(the panel shows the reason). When in doubt, the strong model: a fast model is chosen only for questions that are
clearly simple lookups over a little text."""

import re
from dataclasses import dataclass
from typing import Literal

# words that ask for reasoning rather than a lookup
_REASONING = re.compile(
    r"\b(why|how (?:does|do|did|can|could|would|should|is|are)|explain|compare|comparison|differen(?:ce|t)|differ|"
    r"vs\.?|versus|pros and cons|trade-?offs?|analy[sz]e|evaluate|implications?|step by step|calculate|derive|"
    r"prove|reason(?:ing)?|best way|should (?:i|we)|recommend|summari[sz]e|summary|overview|in detail)\b",
    re.I,
)
_WHOLE = {"summarize": "a summary", "web": "several web sources", "link": "a whole page"}
LONG_QUESTION_WORDS = 25
LONG_CONTEXT_TOKENS = 2500


@dataclass(frozen=True)
class AutoPick:
    tier: Literal["fast", "strong"]
    reason: str  # shown in the answer's footer: "Auto: fast model (a simple lookup)"


def pick(question: str, *, route: str, context_tokens: int, code: bool = False) -> AutoPick:
    """route: page_qa / summarize / visual / web / link / chitchat. context_tokens: the excerpts sent."""
    if route == "chitchat":
        return AutoPick("fast", "small talk")
    if route in ("summarize", "web", "link"):
        return AutoPick("strong", _WHOLE[route])
    if code:
        return AutoPick("strong", "code")
    if context_tokens > LONG_CONTEXT_TOKENS:
        return AutoPick("strong", "long excerpts")
    if len(question.split()) > LONG_QUESTION_WORDS:
        return AutoPick("strong", "a long question")
    if question.count("?") >= 2:
        return AutoPick("strong", "several questions")
    if _REASONING.search(question):
        return AutoPick("strong", "needs reasoning")
    return AutoPick("fast", "a simple lookup")
