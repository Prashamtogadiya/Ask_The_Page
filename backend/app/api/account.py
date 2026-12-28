"""Accounts on a hosted backend (PROJECT_PLAN.md §24.5b).

POST   /v1/auth/google   Google ID token + accepted terms → a session token   (hosted only; no session needed)
GET    /v1/me            who am I, and today's free questions and pages
DELETE /v1/me            delete everything kept about me: pages, chunks, cached answers, conversations, counts
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from app import free
from app.agent.graph import get_graph
from app.api.deps import verify_token
from app.auth import TERMS_VERSION, AuthError, allowed_client_ids, issue_session, limiter, user_from_google
from app.config import get_settings
from app.principal import current_owner
from app.repository import get_repository

log = logging.getLogger("askthepage.account")
public = APIRouter(prefix="/v1", tags=["account"])
router = APIRouter(prefix="/v1", tags=["account"], dependencies=[Depends(verify_token)])

SIGN_INS_PER_MINUTE = 10  # per client address


class GoogleSignIn(BaseModel):
    id_token: str = Field(min_length=10, max_length=4096)
    accept_terms: bool = False  # the user ticked "I'm 18 or older and accept the terms and privacy policy"
    terms_version: str = Field(default=TERMS_VERSION, max_length=32)


class SessionOut(BaseModel):
    session: str
    expires_at: str
    terms_version: str


def _hosted_only() -> None:
    if get_settings().deployment != "hosted":
        raise HTTPException(404, "Not available on a self-hosted backend")


@public.post("/auth/google", response_model=SessionOut)
async def sign_in_with_google(body: GoogleSignIn, request: Request) -> SessionOut:
    _hosted_only()
    ip = request.client.host if request.client else "?"
    ok, wait = limiter.allow(f"sign-in:{ip}", SIGN_INS_PER_MINUTE)
    if not ok:
        raise HTTPException(429, {"code": "too_many_requests", "message": "Too many sign-ins: wait a moment."})
    if not body.accept_terms or body.terms_version != TERMS_VERSION:
        raise HTTPException(
            400, {"code": "terms", "message": "Please accept the terms and privacy policy.", "terms": TERMS_VERSION}
        )
    try:
        user = user_from_google(body.id_token)
    except AuthError as e:
        raise HTTPException(401, {"code": "sign_in", "message": str(e)}) from None
    await get_repository().upsert_user(user, TERMS_VERSION)
    s = issue_session(user)
    return SessionOut(session=s.token, expires_at=s.expires_at.isoformat(), terms_version=TERMS_VERSION)


@router.get("/me")
async def me() -> dict:
    s = get_settings()
    out: dict = {"deployment": s.deployment}
    if s.deployment == "hosted":
        out["free"] = await free.status()
    return out


@router.delete("/me")
async def delete_me() -> dict:
    """Delete everything kept about the signed-in user (and the account row: signing in again starts over)."""
    _hosted_only()
    owner = current_owner()
    deleted = await get_repository().delete_owner_data(owner)
    # in-memory conversation memory (tests, single-process setups): threads are "<owner>/…"
    saver = get_graph().checkpointer
    storage = getattr(saver, "storage", None)
    if isinstance(storage, dict):
        for thread in [t for t in list(storage) if str(t).startswith(f"{owner}/")]:
            await saver.adelete_thread(thread)
            deleted["checkpoints"] = deleted.get("checkpoints", 0) + 1
    log.info("deleted a user's data: %s", deleted)
    return {"deleted": deleted}


def sign_in_info() -> dict:
    """For /v1/health: how the panel signs in to this backend."""
    ids = allowed_client_ids()
    return {"google_client_id": ids[0] if ids else None, "terms_version": TERMS_VERSION}
