"""Repositories (PROJECT_PLAN.md §25.2).

POST /v1/repos/upload?host=…&path=…&ref=…   body: the repository archive (.tar.gz or .zip), downloaded by the
    extension with the browser's own access → 202 {repo_id, job_id, …}: indexing runs as a background job
    (GET /v1/jobs/{job_id} for progress; its result has the page_id to ask about). The same commit twice: the
    existing snapshot (ready) or the running job.
GET  /v1/repos/{repo_id}                    status and stats
"""

import asyncio
import hashlib
import re

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool

from app import free
from app.api.deps import verify_token
from app.code import indexer  # noqa: F401  (registers the "repo.index" job)
from app.code.archive import ArchiveError, read_archive
from app.jobs import enqueue
from app.repository import get_repository

router = APIRouter(prefix="/v1", tags=["repos"], dependencies=[Depends(verify_token)])

_HOST = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$")
_PATH = re.compile(r"^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+){1,8}$")
_REF = re.compile(r"^[A-Za-z0-9._/@+-]{1,200}$")
READ_TIMEOUT_S = 60


def _bad(code: str, message: str, status: int = 422) -> HTTPException:
    return HTTPException(status, {"code": code, "message": message})


@router.post("/repos/upload", status_code=202)
async def upload_repo(
    request: Request,
    host: str = Query(max_length=255),
    path: str = Query(max_length=300),
    ref: str = Query(default="", max_length=200),
) -> dict:
    host = host.lower()
    if not _HOST.fullmatch(host) or not _PATH.fullmatch(path) or ".." in path or (ref and not _REF.fullmatch(ref)):
        raise _bad("bad_repo", "That doesn't look like a repository address.")
    data = await request.body()
    if not data:
        raise _bad("empty", "The archive is empty.")
    try:
        archive = await asyncio.wait_for(run_in_threadpool(read_archive, data), READ_TIMEOUT_S)
    except ArchiveError as e:
        raise _bad("bad_archive", str(e)) from None
    except TimeoutError:
        raise _bad("too_slow", "Reading that archive took too long. Try a smaller repository.") from None
    if not archive.files:
        raise _bad("no_code", "No code or docs found in that archive (everything was filtered out).")
    commit = archive.commit or "archive-" + hashlib.sha256(data).hexdigest()[:16]

    repo_store = get_repository()
    existing = await repo_store.find_repo(host, path, commit)
    if existing and existing["status"] == "ready" and existing.get("page_id"):
        stats = existing.get("stats") or {}  # the panel shows how much code there is, also when it was indexed before
        return {"repo_id": existing["id"], "status": "ready", "page_id": existing["page_id"], "commit": commit,
                "files": stats.get("files"), "embedded": stats.get("embedded"), "cached": True}  # fmt: skip
    if existing:  # being indexed right now: the same job (idempotency key)
        job = await enqueue("repo.index", {"repo_id": existing["id"]}, idempotency_key=f"repo:{existing['id']}")
        return {"repo_id": existing["id"], "status": job.status, "job_id": job.id, "commit": commit, "cached": True}

    if free.uses_our_keys(("embed", "helper")):  # hosted, on the backend's keys: one of the day's free pages
        try:
            await free.take_free_page()
        except free.FreeLimitError as e:
            raise HTTPException(429, e.body()) from None
    repo_id = await repo_store.create_repo(host, path, ref, commit, archive.files)
    job = await enqueue("repo.index", {"repo_id": repo_id}, idempotency_key=f"repo:{repo_id}", max_attempts=3)
    return {
        "repo_id": repo_id,
        "job_id": job.id,
        "status": job.status,
        "commit": commit,
        "files": len(archive.files),
        "skipped": archive.skipped,
        "truncated": archive.truncated,
        "secrets_redacted": sum(f.secrets_redacted for f in archive.files),
        "cached": False,
    }


@router.get("/repos/{repo_id}")
async def get_repo(repo_id: str) -> dict:
    repo = await get_repository().get_repo(repo_id)
    if repo is None:
        raise _bad("repo_not_found", "No such repository snapshot.", 404)
    return {k: repo[k] for k in ("id", "host", "path", "ref", "commit_sha", "status", "page_id", "stats")}
