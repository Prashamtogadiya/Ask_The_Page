"""The durable job queue (PROJECT_PLAN.md §25.1): progress, retries, final failures, cancel, a crashed worker's
job taken over, idempotency, the user's keys only ever in memory, and jobs handed back at shutdown."""

import asyncio

import pytest
from pydantic import SecretStr

import app.jobs as jobs
from app.credentials import Credentials, current, use
from app.jobs import JobContext, JobError, MemoryJobStore, Worker, enqueue, handler
from app.principal import use_owner

PLANTED = "sk-proj-PLANTEDjobkey0123456789abcdef"
calls: list[str] = []


@handler("test.ok")
async def _ok(ctx: JobContext) -> dict:
    for i in range(3):
        ctx.progress(i + 1, 3, "working")
        await asyncio.sleep(0.05)
    calls.append(current().key("openai") or "")
    return {"n": 3}


@handler("test.flaky")
async def _flaky(ctx: JobContext) -> dict:
    calls.append("try")
    if ctx.job.attempts < 2:
        raise RuntimeError("a provider blipped")
    return {"ok": True}


@handler("test.bad_input")
async def _bad(ctx: JobContext) -> dict:
    raise JobError("too_big", "That repository is too large.")


@handler("test.slow")
async def _slow(ctx: JobContext) -> dict:
    await asyncio.sleep(10)
    return {}


@pytest.fixture
def store(monkeypatch):
    calls.clear()
    s = MemoryJobStore()
    jobs.set_store(s)
    monkeypatch.setattr(jobs, "RETRY_MIN_S", 0.0)
    monkeypatch.setattr(jobs, "backoff", lambda *a, **k: 0.0)
    jobs._job_keys.clear()
    return s


def run(coro):
    return asyncio.run(coro)


def test_a_job_runs_reports_progress_and_succeeds(store):
    async def main():
        job = await enqueue("test.ok", {"x": 1})
        w = Worker(store, lease_s=0.09)
        await w.run_one(await store.claim(w.name, w.lease_s))
        return store.jobs[job.id]

    j = run(main())
    assert j.status == "succeeded" and j.result == {"n": 3} and j.attempts == 1
    assert j.progress.get("step") == "working" and j.progress.get("total") == 3


def test_failures_are_retried_with_backoff_then_succeed(store):
    async def main():
        job = await enqueue("test.flaky", {}, max_attempts=3)
        w = Worker(store)
        for _ in range(2):
            await w.run_one(await store.claim(w.name, w.lease_s))
        return store.jobs[job.id]

    j = run(main())
    assert calls == ["try", "try"] and j.status == "succeeded" and j.attempts == 2


def test_out_of_attempts_or_bad_input_fails_with_a_safe_message(store):
    async def main():
        a = await enqueue("test.flaky", {}, max_attempts=1)
        b = await enqueue("test.bad_input", {})
        w = Worker(store)
        for _ in range(2):
            await w.run_one(await store.claim(w.name, w.lease_s))
        return store.jobs[a.id], store.jobs[b.id]

    a, b = run(main())
    assert a.status == "failed" and a.error == {"code": "failed", "message": "The job failed (RuntimeError)."}
    assert "blipped" not in str(a.error)  # an exception's text never reaches the user
    assert b.status == "failed" and b.error == {"code": "too_big", "message": "That repository is too large."}
    assert b.attempts == 1  # a JobError isn't retried


def test_cancel_a_queued_job_at_once_and_a_running_one_within_a_heartbeat(store):
    async def main():
        queued = await enqueue("test.slow", {})
        assert (await store.request_cancel(queued.id, "local")).status == "cancelled"
        running = await enqueue("test.slow", {})
        w = Worker(store, lease_s=0.15)
        job = await store.claim(w.name, w.lease_s)
        task = asyncio.create_task(w.run_one(job))
        await asyncio.sleep(0.02)
        await store.request_cancel(running.id, "local")
        await asyncio.wait_for(task, 2)
        return store.jobs[running.id]

    assert run(main()).status == "cancelled"


def test_a_crashed_workers_job_is_taken_over_when_its_lease_runs_out(store):
    async def main():
        job = await enqueue("test.ok", {})
        dead = await store.claim("worker-that-crashed", 0.05)  # claimed, then never heard from again
        assert dead.id == job.id and await store.claim("worker-b", 60) is None  # leased: nobody else may take it
        await asyncio.sleep(0.08)
        w = Worker(store)
        again = await store.claim(w.name, w.lease_s)
        await w.run_one(again)
        return store.jobs[job.id]

    j = run(main())
    assert j.status == "succeeded" and j.attempts == 2


def test_the_same_request_twice_gives_the_same_job_until_it_finishes(store):
    async def main():
        a = await enqueue("test.ok", {}, idempotency_key="repo:abc")
        b = await enqueue("test.ok", {}, idempotency_key="repo:abc")
        assert a.id == b.id
        w = Worker(store)
        await w.run_one(await store.claim(w.name, w.lease_s))
        c = await enqueue("test.ok", {}, idempotency_key="repo:abc")
        return a, c

    a, c = run(main())
    assert c.id != a.id  # finished: the same key starts new work


def test_users_keys_live_in_memory_only_and_wait_after_a_restart(store, client, auth):
    async def queue_with_my_key():
        with use(Credentials(keys={"openai": SecretStr(PLANTED)})):
            return await enqueue("test.ok", {})

    job = run(queue_with_my_key())
    assert PLANTED not in repr(store.jobs) + repr(store.meta)  # never in the job's row
    jobs._job_keys.clear()  # the backend restarted: memory is gone

    async def after_restart():
        w = Worker(store)
        await w.run_one(await store.claim(w.name, w.lease_s))

    run(after_restart())
    assert store.jobs[job.id].status == "waiting_keys" and store.jobs[job.id].attempts == 0
    # the panel checks on the job with its keys: it can run again, with them
    r = client.get(f"/v1/jobs/{job.id}", headers={**auth, "X-Provider-Key-Openai": PLANTED})
    assert r.status_code == 200 and r.json()["status"] == "queued" and PLANTED not in r.text
    run(after_restart())
    assert store.jobs[job.id].status == "succeeded" and calls == [PLANTED]


def test_shutdown_hands_running_jobs_back_without_counting_the_attempt(store):
    async def main():
        job = await enqueue("test.slow", {})
        w = Worker(store, poll_s=0.01)
        w.start()
        await asyncio.sleep(0.1)
        assert store.jobs[job.id].status == "running"
        await w.stop(grace_s=2)
        return store.jobs[job.id]

    j = run(main())
    assert j.status == "queued" and j.attempts == 0


def test_jobs_are_private_to_their_owner(store, client, auth):
    async def someone_elses():
        with use_owner("google:someone-else"):
            return await enqueue("test.ok", {})

    theirs = run(someone_elses())
    assert client.get(f"/v1/jobs/{theirs.id}", headers=auth).status_code == 404
    assert client.post(f"/v1/jobs/{theirs.id}/cancel", headers=auth).status_code == 404
    assert client.get("/v1/jobs", headers=auth).json()["jobs"] == []


def test_unknown_kinds_are_refused(store):
    with pytest.raises(ValueError):
        run(enqueue("no.such.kind", {}))
