"""Langfuse tracing (Langfuse Cloud, free tier). Every chat run becomes one trace with a span per graph
node and LLM call; the trace id is sent to the side panel so 👍/👎 feedback lands on the right trace."""

import logging

from app.config import get_settings

log = logging.getLogger("askthepage.observability")
_client = None


def enabled() -> bool:
    s = get_settings()
    return s.tracing_enabled and s.configured()["langfuse"]


def _get_client():
    global _client
    if _client is None:
        from langfuse import Langfuse

        s = get_settings()
        from app.security.redact import mask

        _client = Langfuse(
            public_key=s.langfuse_public_key,
            secret_key=s.langfuse_secret_key.get_secret_value(),
            base_url=s.langfuse_base_url,
            mask=mask,  # emails, card/phone numbers and keys are masked before traces leave the machine
        )
    return _client


def new_trace_handler():
    """Returns (callback_handler, trace_id), or (None, None) when tracing is off."""
    if not enabled():
        return None, None
    try:
        from langfuse.langchain import CallbackHandler

        client = _get_client()
        trace_id = client.create_trace_id()
        handler = CallbackHandler(public_key=get_settings().langfuse_public_key, trace_context={"trace_id": trace_id})
        return handler, trace_id
    except Exception:  # tracing must never break answering
        log.exception("could not create Langfuse handler")
        return None, None


def score_feedback(trace_id: str, value: int, comment: str | None = None) -> bool:
    if not enabled():
        return False
    try:
        _get_client().create_score(
            name="user_feedback", value=value, trace_id=trace_id, data_type="NUMERIC", comment=comment
        )
        return True
    except Exception:
        log.exception("could not record feedback score")
        return False


def shutdown() -> None:
    if _client is not None:
        try:
            _client.flush()
        except Exception:
            log.exception("Langfuse flush failed")
