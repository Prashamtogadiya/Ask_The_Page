"""Daily embedding quota bookkeeping and model planning.

Google's free-tier daily quotas reset at midnight Pacific time, so usage is keyed by the Pacific date.
Our counts are an estimate (other apps using the same key also count); when an API says "daily quota
used up", the model is marked exhausted for the day and the next model in the chain is used.

Each key has its own quota (bring-your-own-keys, PROJECT_PLAN.md §24.3), so a row's `model` column holds
"<model>#<key fingerprint>": an HMAC fingerprint, never the key (credentials.Credentials.fingerprint).
"""

import datetime as dt
from zoneinfo import ZoneInfo

from app.config import get_settings
from app.credentials import current
from app.ingestion.embed import REGISTRY, chain
from app.repository import get_repository

PACIFIC = ZoneInfo("America/Los_Angeles")


def today_pt() -> dt.date:
    return dt.datetime.now(PACIFIC).date()


def usage_key(model: str | None) -> str:
    """The usage row for this model with this request's key."""
    if not model:
        return ""
    spec = REGISTRY.get(model)
    fp = current().fingerprint(spec.provider) if spec else ""
    return f"{model}#{fp}" if fp else model


async def usage_snapshot() -> list[dict]:
    rows = await get_repository().get_usage(today_pt())
    out = []
    for m in chain():
        spec = REGISTRY[m]
        row = rows.get(usage_key(m))
        used = row.texts if row else 0
        exhausted = bool(row and row.exhausted)
        remaining = None if spec.daily_texts is None else (0 if exhausted else max(0, spec.daily_texts - used))
        out.append(
            {"model": m, "used": used, "limit": spec.daily_texts, "remaining": remaining, "exhausted": exhausted}
        )
    return out


async def plan_models(n_texts: int) -> list[str]:
    """Models (in chain order) that can embed n_texts today, keeping a reserve for question embeddings."""
    reserve = get_settings().query_reserve
    ok = []
    for u in await usage_snapshot():
        if u["exhausted"]:
            continue
        if u["remaining"] is None or u["remaining"] - reserve >= n_texts:
            ok.append(u["model"])
    return ok


def estimate_seconds(model: str | None, tokens: int) -> int:
    if not model or tokens == 0:
        return 0
    return round(tokens / REGISTRY[model].tokens_per_minute * 60)
