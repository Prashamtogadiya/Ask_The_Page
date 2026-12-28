"""Background jobs for the panel (PROJECT_PLAN.md §25.1): status and progress, cancel. Always the caller's own.

GET  /v1/jobs?kind=…          recent jobs
GET  /v1/jobs/{id}            status, progress, result; sent with the user's keys, it also re-arms a job that waited
                              for them after a restart
POST /v1/jobs/{id}/cancel     stop it (a queued job at once, a running one within a heartbeat)
"""

from fastapi import APIRouter, Depends, HTTPException, Query

from app.api.deps import verify_token
from app.jobs import get_store, reattach_keys
from app.principal import current_owner

router = APIRouter(prefix="/v1", tags=["jobs"], dependencies=[Depends(verify_token)])


@router.get("/jobs")
async def list_jobs(kind: str | None = Query(default=None, max_length=40), limit: int = Query(default=20, le=100)):
    return {"jobs": [j.public() for j in await get_store().list(current_owner(), kind, limit)]}


@router.get("/jobs/{job_id}")
async def get_job(job_id: str) -> dict:
    job = await get_store().get(job_id, current_owner())
    if job is None:
        raise HTTPException(404, {"code": "job_not_found", "message": "No such job."})
    return (await reattach_keys(job)).public()


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str) -> dict:
    job = await get_store().request_cancel(job_id, current_owner())
    if job is None:
        raise HTTPException(404, {"code": "job_not_found", "message": "No such job."})
    return job.public()
