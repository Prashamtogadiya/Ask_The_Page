"""Durable background jobs (PROJECT_PLAN.md §25.1): work that outlives a request, such as indexing a repository.

- **Durable**: a job is a row in Postgres (`jobs`). Workers claim one with `FOR UPDATE SKIP LOCKED` (two workers
  never take the same job), hold a lease renewed by a heartbeat, and a job whose lease ran out (its worker crashed)
  is claimed again.
- **Retries** with jittered exponential backoff, up to `max_attempts`; a `JobError` is final at once (bad input).
- **Idempotent**: the same idempotency key, while the job isn't finished, returns the same job.
- **Progress and cancel**: handlers report progress through the heartbeat, which also delivers a cancel request.
- **The user's own keys are never stored**: they're kept in memory for the job's lifetime only. After a restart a
  job that needs them waits (`waiting_keys`) until the panel checks on it again, with the keys attached.
- **Graceful shutdown**: running jobs go back to the queue without counting an attempt.
"""

import asyncio
import datetime as dt
import logging
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol

from psycopg.types.json import Jsonb

from app.cache import TTLCache
from app.credentials import Credentials, as_free_tier, current, installation_keys_allowed, use
from app.principal import current_owner, use_owner
from app.resilience import backoff
from app.telemetry import JOB_DURATION, JOBS, JOBS_QUEUED

log = logging.getLogger("askthepage.jobs")

LEASE_S = 60.0
RETRY_MIN_S = 2.0
FINISHED = ("succeeded", "failed", "cancelled")
ACTIVE = ("queued", "running", "waiting_keys")


@dataclass
class Job:
    id: str
    owner_id: str
    kind: str
    status: str
    payload: dict = field(default_factory=dict)
    progress: dict = field(default_factory=dict)
    result: dict | None = None
    error: dict | None = None
    attempts: int = 0
    max_attempts: int = 3
    cancel_requested: bool = False
    created_at: dt.datetime | None = None
    finished_at: dt.datetime | None = None

    def public(self) -> dict:
        """What the panel sees (never the payload's internals)."""
        return {
            "id": self.id,
            "kind": self.kind,
            "status": self.status,
            "progress": self.progress,
            "result": self.result,
            "error": self.error,
            "attempts": self.attempts,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "finished_at": self.finished_at.isoformat() if self.finished_at else None,
        }


class JobError(Exception):
    """A final failure (bad input, nothing to retry). `message` is shown to the user."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code, self.message = code, message


class JobCancelled(Exception):
    pass


class JobStore(Protocol):
    async def enqueue(
        self, owner: str, kind: str, payload: dict, idempotency_key: str | None, max_attempts: int
    ) -> Job: ...
    async def get(self, job_id: str, owner: str) -> Job | None: ...
    async def list(self, owner: str, kind: str | None, limit: int) -> list[Job]: ...
    async def claim(self, worker: str, lease_s: float) -> Job | None: ...
    async def heartbeat(self, job_id: str, worker: str, lease_s: float, progress: dict) -> tuple[bool, bool]: ...
    async def finish(self, job_id: str, worker: str, status: str, result: dict | None, error: dict | None) -> None: ...
    async def retry_later(self, job_id: str, worker: str, delay_s: float, error: dict) -> None: ...
    async def release(self, job_id: str, worker: str, status: str = "queued") -> None: ...
    async def request_cancel(self, job_id: str, owner: str) -> Job | None: ...
    async def requeue_waiting(self, job_id: str, owner: str) -> bool: ...
    async def queued_count(self) -> int: ...


# ---------------------------------------------------------------- Postgres
def _job(row: dict) -> Job:
    return Job(
        id=str(row["id"]),
        owner_id=row["owner_id"],
        kind=row["kind"],
        status=row["status"],
        payload=row["payload"] or {},
        progress=row["progress"] or {},
        result=row["result"],
        error=row["error"],
        attempts=row["attempts"],
        max_attempts=row["max_attempts"],
        cancel_requested=row["cancel_requested"],
        created_at=row["created_at"],
        finished_at=row["finished_at"],
    )


def _valid_uuid(s: str) -> bool:
    try:
        uuid.UUID(s)
        return True
    except ValueError:
        return False


class PgJobStore:
    async def enqueue(self, owner, kind, payload, idempotency_key, max_attempts):
        from app.db import get_pool

        async with get_pool().connection() as conn, conn.transaction():
            row = await (
                await conn.execute(
                    """INSERT INTO jobs (owner_id, kind, idempotency_key, payload, max_attempts)
                       VALUES (%s, %s, %s, %s, %s)
                       ON CONFLICT (owner_id, kind, idempotency_key)
                         WHERE idempotency_key IS NOT NULL AND status IN ('queued', 'running', 'waiting_keys')
                         DO NOTHING
                       RETURNING *""",
                    (owner, kind, idempotency_key, Jsonb(payload), max_attempts),
                )
            ).fetchone()
            if row is None:  # the same work is already queued or running: that job
                row = await (
                    await conn.execute(
                        "SELECT * FROM jobs WHERE owner_id = %s AND kind = %s AND idempotency_key = %s "
                        "AND status IN ('queued', 'running', 'waiting_keys')",
                        (owner, kind, idempotency_key),
                    )
                ).fetchone()
        return _job(row)

    async def get(self, job_id, owner):
        from app.db import get_pool

        if not _valid_uuid(job_id):
            return None
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute("SELECT * FROM jobs WHERE id = %s AND owner_id = %s", (job_id, owner))
            ).fetchone()
        return _job(row) if row else None

    async def list(self, owner, kind, limit):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    "SELECT * FROM jobs WHERE owner_id = %s AND (%s::text IS NULL OR kind = %s) "
                    "ORDER BY created_at DESC LIMIT %s",
                    (owner, kind, kind, limit),
                )
            ).fetchall()
        return [_job(r) for r in rows]

    async def claim(self, worker, lease_s):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    """UPDATE jobs SET status = 'running', locked_by = %(w)s,
                              locked_until = now() + make_interval(secs => %(l)s),
                              attempts = attempts + 1, updated_at = now()
                       WHERE id = (
                         SELECT id FROM jobs
                         WHERE (status = 'queued' AND run_after <= now())
                            OR (status = 'running' AND locked_until < now())   -- its worker died
                         ORDER BY run_after
                         FOR UPDATE SKIP LOCKED
                         LIMIT 1)
                       RETURNING *""",
                    {"w": worker, "l": lease_s},
                )
            ).fetchone()
        return _job(row) if row else None

    async def heartbeat(self, job_id, worker, lease_s, progress):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    """UPDATE jobs SET locked_until = now() + make_interval(secs => %s), progress = %s,
                              updated_at = now()
                       WHERE id = %s AND locked_by = %s AND status = 'running'
                       RETURNING cancel_requested""",
                    (lease_s, Jsonb(progress), job_id, worker),
                )
            ).fetchone()
        return (row is not None, bool(row and row["cancel_requested"]))

    async def finish(self, job_id, worker, status, result, error):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            await conn.execute(
                """UPDATE jobs SET status = %s, result = %s, error = %s, finished_at = now(), updated_at = now(),
                          locked_by = NULL, locked_until = NULL
                   WHERE id = %s AND locked_by = %s""",
                (
                    status,
                    Jsonb(result) if result is not None else None,
                    Jsonb(error) if error else None,
                    job_id,
                    worker,
                ),
            )

    async def retry_later(self, job_id, worker, delay_s, error):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            await conn.execute(
                """UPDATE jobs SET status = 'queued', error = %s, run_after = now() + make_interval(secs => %s),
                          locked_by = NULL, locked_until = NULL, updated_at = now()
                   WHERE id = %s AND locked_by = %s""",
                (Jsonb(error), delay_s, job_id, worker),
            )

    async def release(self, job_id, worker, status="queued"):
        """Hand a job back (shutdown: the attempt doesn't count) or park it (waiting_keys)."""
        from app.db import get_pool

        async with get_pool().connection() as conn:
            await conn.execute(
                """UPDATE jobs SET status = %s, attempts = greatest(attempts - 1, 0), locked_by = NULL,
                          locked_until = NULL, updated_at = now()
                   WHERE id = %s AND locked_by = %s""",
                (status, job_id, worker),
            )

    async def request_cancel(self, job_id, owner):
        from app.db import get_pool

        if not _valid_uuid(job_id):
            return None
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    """UPDATE jobs SET cancel_requested = true,
                              status = CASE WHEN status IN ('queued', 'waiting_keys') THEN 'cancelled' ELSE status END,
                              finished_at = CASE WHEN status IN ('queued', 'waiting_keys') THEN now()
                                            ELSE finished_at END,
                              updated_at = now()
                       WHERE id = %s AND owner_id = %s RETURNING *""",
                    (job_id, owner),
                )
            ).fetchone()
        return _job(row) if row else None

    async def requeue_waiting(self, job_id, owner):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "UPDATE jobs SET status = 'queued', run_after = now(), updated_at = now() "
                    "WHERE id = %s AND owner_id = %s AND status = 'waiting_keys' RETURNING id",
                    (job_id, owner),
                )
            ).fetchone()
        return row is not None

    async def queued_count(self):
        from app.db import get_pool

        async with get_pool().connection() as conn:
            row = await (await conn.execute("SELECT count(*) AS n FROM jobs WHERE status = 'queued'")).fetchone()
        return row["n"]


# ---------------------------------------------------------------- in memory (tests, offline tools)
class MemoryJobStore:
    def __init__(self) -> None:
        self.jobs: dict[str, Job] = {}
        self.meta: dict[str, dict] = {}  # id → {idem, run_after, locked_by, locked_until}

    async def enqueue(self, owner, kind, payload, idempotency_key, max_attempts):
        if idempotency_key:
            for j in self.jobs.values():
                m = self.meta[j.id]
                if (j.owner_id, j.kind, m["idem"]) == (owner, kind, idempotency_key) and j.status in ACTIVE:
                    return j
        j = Job(str(uuid.uuid4()), owner, kind, "queued", dict(payload), max_attempts=max_attempts)
        j.created_at = dt.datetime.now(dt.UTC)
        self.jobs[j.id] = j
        self.meta[j.id] = {"idem": idempotency_key, "run_after": 0.0, "locked_by": None, "locked_until": 0.0}
        return j

    async def get(self, job_id, owner):
        j = self.jobs.get(job_id)
        return j if j and j.owner_id == owner else None

    async def list(self, owner, kind, limit):
        js = [j for j in self.jobs.values() if j.owner_id == owner and (kind is None or j.kind == kind)]
        return sorted(js, key=lambda j: j.created_at or 0, reverse=True)[:limit]

    async def claim(self, worker, lease_s):
        now = time.monotonic()
        for j in sorted(self.jobs.values(), key=lambda j: self.meta[j.id]["run_after"]):
            m = self.meta[j.id]
            if (j.status == "queued" and m["run_after"] <= now) or (j.status == "running" and m["locked_until"] < now):
                j.status, j.attempts = "running", j.attempts + 1
                m["locked_by"], m["locked_until"] = worker, now + lease_s
                return j
        return None

    async def heartbeat(self, job_id, worker, lease_s, progress):
        j, m = self.jobs.get(job_id), self.meta.get(job_id, {})
        if not j or m.get("locked_by") != worker or j.status != "running":
            return False, False
        m["locked_until"], j.progress = time.monotonic() + lease_s, dict(progress)
        return True, j.cancel_requested

    async def finish(self, job_id, worker, status, result, error):
        j, m = self.jobs[job_id], self.meta[job_id]
        if m["locked_by"] == worker:
            j.status, j.result, j.error = status, result, error
            j.finished_at = dt.datetime.now(dt.UTC)
            m["locked_by"] = None

    async def retry_later(self, job_id, worker, delay_s, error):
        j, m = self.jobs[job_id], self.meta[job_id]
        if m["locked_by"] == worker:
            j.status, j.error = "queued", error
            m["run_after"], m["locked_by"] = time.monotonic() + delay_s, None

    async def release(self, job_id, worker, status="queued"):
        j, m = self.jobs[job_id], self.meta[job_id]
        if m["locked_by"] == worker:
            j.status, j.attempts, m["locked_by"] = status, max(j.attempts - 1, 0), None

    async def request_cancel(self, job_id, owner):
        j = await self.get(job_id, owner)
        if j is None:
            return None
        j.cancel_requested = True
        if j.status in ("queued", "waiting_keys"):
            j.status, j.finished_at = "cancelled", dt.datetime.now(dt.UTC)
        return j

    async def requeue_waiting(self, job_id, owner):
        j = await self.get(job_id, owner)
        if j is None or j.status != "waiting_keys":
            return False
        j.status, self.meta[job_id]["run_after"] = "queued", 0.0
        return True

    async def queued_count(self):
        return sum(j.status == "queued" for j in self.jobs.values())


_store: JobStore | None = None


def get_store() -> JobStore:
    global _store
    if _store is None:
        _store = PgJobStore()
    return _store


def set_store(store: JobStore | None) -> None:
    global _store
    _store = store


# ---------------------------------------------------------------- handlers, enqueueing, keys
@dataclass
class JobContext:
    job: Job
    _progress: dict = field(default_factory=dict)
    stop_reason: str | None = None  # "user" (cancelled) or "lost" (another worker took the lease over)

    def progress(self, done: int | None = None, total: int | None = None, step: str | None = None) -> None:
        """Report progress; it's written with the next heartbeat (a few seconds), not on every call."""
        for k, v in (("done", done), ("total", total), ("step", step)):
            if v is not None:
                self._progress[k] = v


Handler = Callable[[JobContext], Awaitable[dict]]
HANDLERS: dict[str, Handler] = {}


def handler(kind: str) -> Callable[[Handler], Handler]:
    def register(fn: Handler) -> Handler:
        HANDLERS[kind] = fn
        return fn

    return register


# the user's own keys for a job, in this process's memory only (never in the database)
_job_keys: TTLCache[str, Credentials] = TTLCache("job_keys", maxsize=2000, ttl_s=24 * 3600)


async def enqueue(kind: str, payload: dict, idempotency_key: str | None = None, max_attempts: int = 3) -> Job:
    """Queue a job for the current owner. The request's own keys go with it, in memory; whether it may use this
    backend's keys (self-hosted, or a counted free request on a hosted one) is decided now and recorded."""
    if kind not in HANDLERS:
        raise ValueError(f"unknown job kind {kind!r}")
    creds = current()
    payload = {**payload, "_needs_keys": bool(creds.keys), "_free_tier": installation_keys_allowed()}
    job = await get_store().enqueue(current_owner(), kind, payload, idempotency_key, max_attempts)
    if creds.keys:
        _job_keys.set(job.id, creds)
    return job


async def reattach_keys(job: Job) -> Job:
    """The panel checked on a job with its keys: a job parked for lack of them can run again."""
    creds = current()
    if creds.keys and job.status in ACTIVE:
        _job_keys.set(job.id, creds)
        if job.status == "waiting_keys" and await get_store().requeue_waiting(job.id, job.owner_id):
            job.status = "queued"
    return job


# ---------------------------------------------------------------- the worker
class Worker:
    """`concurrency` loops in this process, each claiming and running one job at a time."""

    def __init__(self, store: JobStore, concurrency: int = 2, lease_s: float = LEASE_S, poll_s: float = 1.0) -> None:
        self.store, self.concurrency, self.lease_s, self.poll_s = store, concurrency, lease_s, poll_s
        self.name = f"worker-{uuid.uuid4().hex[:8]}"
        self._loops: list[asyncio.Task] = []
        self._stopping = asyncio.Event()

    def start(self) -> None:
        self._loops = [asyncio.create_task(self._loop(i)) for i in range(self.concurrency)]
        log.info("%s started with %d slots", self.name, self.concurrency)

    async def stop(self, grace_s: float = 10.0) -> None:
        """Stop claiming; running jobs are cancelled and handed back to the queue (their attempt doesn't count)."""
        self._stopping.set()
        for t in self._loops:
            t.cancel()
        if self._loops:
            await asyncio.wait(self._loops, timeout=grace_s)

    async def _loop(self, slot: int) -> None:
        idle = 0
        while not self._stopping.is_set():
            try:
                job = await self.store.claim(self.name, self.lease_s)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # the database blipped: back off, don't die
                log.warning("claiming a job failed (%s)", type(e).__name__)
                job = None
            if job is None:
                idle = min(idle + 1, 6)
                await asyncio.sleep(self.poll_s * (1 + backoff(idle, base=0.25, cap=4)))
                continue
            idle = 0
            await self.run_one(job)

    async def run_one(self, job: Job) -> None:
        fn = HANDLERS.get(job.kind)
        if fn is None:
            await self.store.finish(
                job.id, self.name, "failed", None, {"code": "unknown_kind", "message": "Unknown job."}
            )
            return
        creds = _job_keys.get(job.id)
        if job.payload.get("_needs_keys") and creds is None:
            # restarted (or another instance): the user's keys only ever lived in memory. Park it until the panel
            # checks on the job again with its keys.
            await self.store.release(job.id, self.name, status="waiting_keys")
            return
        ctx = JobContext(job, dict(job.progress))
        t0 = time.perf_counter()
        task = asyncio.create_task(self._run_as(job, fn, ctx, creds))
        beat = asyncio.create_task(self._heartbeat(job, ctx, task))
        outcome = "succeeded"
        try:
            result = await task
            await self.store.finish(job.id, self.name, "succeeded", result, None)
        except JobCancelled:
            outcome = "cancelled"
            await self.store.finish(job.id, self.name, "cancelled", None, None)
        except asyncio.CancelledError:
            if ctx.stop_reason == "user":
                outcome = "cancelled"
                await self.store.finish(job.id, self.name, "cancelled", None, None)
            elif ctx.stop_reason == "lost":  # another worker has it now: leave its row alone
                outcome = "lost"
            else:  # shutting down: hand it back (the attempt doesn't count)
                outcome = "released"
                await asyncio.shield(self.store.release(job.id, self.name))
                raise
        except JobError as e:
            outcome = "failed"
            await self.store.finish(job.id, self.name, "failed", None, {"code": e.code, "message": e.message})
        except Exception as e:
            log.exception("job %s (%s) failed on attempt %d", job.id, job.kind, job.attempts)
            error = {"code": "failed", "message": f"The job failed ({type(e).__name__})."}
            if job.attempts < job.max_attempts:
                outcome = "retry"
                await self.store.retry_later(
                    job.id, self.name, RETRY_MIN_S + backoff(job.attempts, base=4, cap=120), error
                )
            else:
                outcome = "failed"
                await self.store.finish(job.id, self.name, "failed", None, error)
        finally:
            beat.cancel()
            JOBS.labels(job.kind, outcome).inc()
            JOB_DURATION.labels(job.kind).observe(time.perf_counter() - t0)
            if outcome not in ("retry", "released", "lost"):
                _job_keys.pop(job.id)

    async def _run_as(self, job: Job, fn: Handler, ctx: JobContext, creds: Credentials | None) -> dict:
        """The handler runs as the job's owner, with the user's keys (in memory) or, if it was allowed when queued,
        this backend's own keys."""
        with use_owner(job.owner_id), use(creds or Credentials()):
            if job.payload.get("_free_tier"):
                with as_free_tier():
                    return await fn(ctx)
            return await fn(ctx)

    async def _heartbeat(self, job: Job, ctx: JobContext, task: asyncio.Task) -> None:
        while not task.done():
            await asyncio.sleep(self.lease_s / 3)
            try:
                ours, cancel = await self.store.heartbeat(job.id, self.name, self.lease_s, ctx._progress)
            except Exception as e:
                log.warning("heartbeat failed (%s)", type(e).__name__)
                continue
            if cancel or not ours:  # the user cancelled, or the lease was lost (another worker took over)
                ctx.stop_reason = "user" if cancel else "lost"
                task.cancel()
                return


async def queue_depth_gauge(store: JobStore) -> None:
    try:
        JOBS_QUEUED.set(await store.queued_count())
    except Exception:  # metrics never break anything
        pass
