"""Free questions on a hosted backend's own keys (PROJECT_PLAN.md §24.5b).

A signed-in user's question runs on this backend's keys unless their own keys cover the jobs that cost money on
every question (answers and the helper). Those free questions are limited per user per day, and all users together
share a daily pool (the cap on what free questions can cost). When either runs out, the panel offers "use your own
key to continue": with their own keys, questions are unlimited (within the per-minute rate).

Pages indexed on this backend's keys (embeddings, the injection scan) are limited per user per day the same way.
A self-hosted backend has no limits: its keys belong to whoever runs it.
"""

import datetime as dt

from app.config import get_settings
from app.credentials import current, grant_free_tier
from app.principal import current_owner
from app.repository import get_repository

POOL = "*"


class FreeLimitError(Exception):
    """scope: "user" (this user's daily free questions or pages) or "pool" (everyone's, for today)."""

    def __init__(self, scope: str, what: str = "questions") -> None:
        self.scope, self.what = scope, what
        super().__init__(f"free {what} used up ({scope})")

    def message(self) -> str:
        if self.scope == "pool":
            return (
                "Today's free questions for everyone are used up. Add your own AI key to keep going right now "
                "(it takes a minute), or come back tomorrow."
            )
        s = get_settings()
        n = s.free_questions_per_day if self.what == "questions" else s.free_pages_per_day
        return f"You've used today's {n} free {self.what}. Add your own AI key to keep going, or come back tomorrow."

    def body(self) -> dict:
        return {
            "code": "free_limit",
            "message": self.message(),
            "scope": self.scope,
            "what": self.what,
            "resets_at": next_reset().isoformat(),
        }


def today() -> dt.date:
    return dt.datetime.now(dt.UTC).date()


def next_reset() -> dt.datetime:
    return dt.datetime.combine(today() + dt.timedelta(days=1), dt.time(), dt.UTC)


def hosted() -> bool:
    return get_settings().deployment == "hosted"


def uses_our_keys(roles: tuple[str, ...] = ("answer", "helper")) -> bool:
    """Would this request spend this backend's keys? Only on a hosted backend, and only for the roles whose
    provider key didn't come from the user."""
    if not hosted():
        return False
    creds = current()
    for role in roles:
        choice = creds.model(role)
        if choice is not None and not creds.from_request(choice.provider):
            return True
    return False


async def take_free_question() -> None:
    """Count one free question for this user and the pool, or raise FreeLimitError (nothing counted then)."""
    await _take(f"q:{current_owner()}", get_settings().free_questions_per_day, POOL, get_settings().free_pool_per_day)


async def take_free_page() -> None:
    await _take(f"p:{current_owner()}", get_settings().free_pages_per_day, None, 0, what="pages")


async def _take(user_subject: str, user_limit: int, pool: str | None, pool_limit: int, what: str = "questions"):
    repo, day = get_repository(), today()
    if user_limit <= 0 or not await repo.count_free_question(day, user_subject, user_limit):
        raise FreeLimitError("user", what)
    if pool is not None and (pool_limit <= 0 or not await repo.count_free_question(day, pool, pool_limit)):
        await repo.refund_free_question(day, user_subject)  # the user's count shouldn't pay for a full pool
        raise FreeLimitError("pool", what)
    grant_free_tier()  # counted: this request may use the backend's own keys


async def status() -> dict:
    """What's left today, for the panel."""
    s, owner = get_settings(), current_owner()
    used = await get_repository().free_questions(today(), [f"q:{owner}", f"p:{owner}", POOL])
    return {
        "questions_used": used.get(f"q:{owner}", 0),
        "questions_per_day": s.free_questions_per_day,
        "pages_used": used.get(f"p:{owner}", 0),
        "pages_per_day": s.free_pages_per_day,
        "pool_left": max(0, s.free_pool_per_day - used.get(POOL, 0)),
        "resets_at": next_reset().isoformat(),
    }
