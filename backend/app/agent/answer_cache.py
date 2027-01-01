"""Answer cache: first questions on an unchanged page are answered without a model call.

Only answers that are safe to replay are stored: first question of a conversation (follow-ups depend on
history), page Q&A or summary, verified as supported (or a whole-page answer, which isn't verified), no
abstention, no web answer. The key covers everything that changes the answer: page content, normalised
question, answer model, prompt version, retrieval and defense settings. Entries expire after
`answer_cache_days`; "Forget this page" removes them; the panel can ask for a fresh answer.
"""

import hashlib
import re

from app.agent.prompts import PROMPT_VERSION
from app.config import get_settings
from app.credentials import current
from app.ingestion.chunk import CHUNKER_VERSION
from app.principal import current_owner
from app.repository import PageRecord

_ABSTAIN = re.compile(r"this page doesn['’]t say", re.I)


def normalize_question(q: str) -> str:
    q = re.sub(r"\s+", " ", q.strip().lower())
    return re.sub(r"[\s?.!]+$", "", q)


def cache_key(page: PageRecord, question: str) -> str:
    s = get_settings()
    creds = current()
    parts = [
        current_owner(),  # each user's own cache (a shared one would tell one user what pages another asked about)
        page.content_hash,
        normalize_question(question),
        str(creds.model("answer")),  # provider:model (the user's choice, or this installation's default)
        f"auto{creds.auto_answer}",  # Auto may answer with the helper's model: its answers are kept apart
        PROMPT_VERSION,
        f"chunker{CHUNKER_VERSION}",
        f"budget{s.context_budget_tokens}",
        f"rerank{creds.usable('rerank')}",
        f"defenses:{s.defense_prompt}{s.defense_spotlight}{s.defense_guard}{s.defense_output}",
    ]
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def cacheable(state: dict) -> bool:
    answer = state.get("answer") or ""
    return (
        state.get("route") in ("page_qa", "summarize")
        and bool(answer.strip())
        and not _ABSTAIN.search(answer)
        and not state.get("web_results")
        # asked to search the web but answered from the page (Page only, web off, no key): not the answer to keep,
        # or the next asker who can search would get this one back
        and not any(w.get("type") == "web_unavailable" for w in state.get("warnings") or [])
        and state.get("verdict") in ("supported", "skipped")
        # don't pin a fallback-model answer for a week (Auto's own pick of the helper's model is fine)
        and state.get("model") in _intended_model_ids(state)
    )


def _answer_model_id() -> str | None:
    choice = current().model("answer")
    return choice.model if choice else None


def intended_model_ids(state: dict) -> set[str]:
    """The models meant to write this answer: the answer model, or (Auto's fast pick) the helper's."""
    return _intended_model_ids(state)


def _intended_model_ids(state: dict) -> set[str | None]:
    ids = {_answer_model_id()}
    if current().auto_answer and (state.get("auto") or {}).get("tier") == "fast":
        helper = current().model("helper")
        ids.add(helper.model if helper else None)
    return ids - {None}


def entry(state: dict) -> dict:
    """What gets stored: enough to replay the answer and its 'done' details."""
    return {
        "answer": state["answer"],
        "citations": state.get("citations", []),
        "links": state.get("links", []),
        "warnings": state.get("warnings", []),
        "route": state.get("route"),
        "verdict": state.get("verdict"),
        "strategy": state.get("strategy"),
        "chunks": [c["chunk_no"] for c in state.get("chunks", [])],
        "ctx_tokens": state.get("ctx_tokens", 0),
        "model": state.get("model"),
        **(
            {"auto": state["auto"]} if current().auto_answer and state.get("auto") else {}
        ),  # this run's, never an old one
    }
