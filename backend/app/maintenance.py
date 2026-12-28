"""Retention: old rows nobody needs go away (PROJECT_PLAN.md §25.1). Runs as a job, queued once an hour by
`schedule_loop` (an idempotency key per hour, so several instances still queue it once).

Kept: usage counts 35 days, request windows 1 day, finished jobs 14 days; cached answers past their lifetime and
expired leases are dropped. Pages and conversations are the user's: they go only when the user deletes them.
"""

import asyncio
import datetime as dt
import logging

from app.config import get_settings
from app.jobs import JobContext, enqueue, handler
from app.principal import use_owner

log = logging.getLogger("askthepage.maintenance")
SYSTEM_OWNER = "system"
EVERY_S = 3600

CLEANUP = [
    ("free_usage", "DELETE FROM free_usage WHERE day < (now() - interval '35 days')::date"),
    ("embed_usage", "DELETE FROM embed_usage WHERE day < (now() - interval '35 days')::date"),
    ("rate_windows", "DELETE FROM rate_windows WHERE window_start < now() - interval '1 day'"),
    ("leases", "DELETE FROM leases WHERE expires_at < now() - interval '1 hour'"),
    ("jobs", "DELETE FROM jobs WHERE finished_at < now() - interval '14 days'"),
    ("answer_cache", "DELETE FROM answer_cache WHERE created_at < now() - make_interval(days => %(cache_days)s)"),
]


@handler("maintenance")
async def run_maintenance(ctx: JobContext) -> dict:
    from app.db import get_pool, pool_open

    if not pool_open():
        return {"skipped": "no database"}
    removed: dict[str, int] = {}
    params = {"cache_days": get_settings().answer_cache_days}
    async with get_pool().connection() as conn:
        for i, (table, sql) in enumerate(CLEANUP):
            ctx.progress(i, len(CLEANUP), table)
            cur = await conn.execute(sql, params if "%(" in sql else None)
            removed[table] = cur.rowcount
    log.info("maintenance removed %s", removed)
    return {"removed": removed}


async def schedule_loop() -> None:
    """Queue the maintenance job once an hour (the hour is its idempotency key)."""
    while True:
        hour = dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H")
        try:
            with use_owner(SYSTEM_OWNER):
                await enqueue("maintenance", {}, idempotency_key=f"maintenance:{hour}", max_attempts=2)
        except Exception as e:  # the next hour tries again
            log.warning("couldn't queue maintenance (%s)", type(e).__name__)
        await asyncio.sleep(EVERY_S)
