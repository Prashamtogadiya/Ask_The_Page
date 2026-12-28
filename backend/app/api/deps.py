"""Shared request dependencies."""

import secrets

from fastapi import Header, HTTPException, status

from app.agent.providers import ProviderError
from app.auth import AuthError, verify_session
from app.config import get_settings
from app.principal import set_owner
from app.repository import get_repository


async def verify_token(
    x_api_token: str | None = Header(default=None), authorization: str | None = Header(default=None)
) -> None:
    """Every endpoint except /v1/health (and sign-in) needs to know who's asking.

    Self-hosted: the shared X-API-Token (stops other websites and local programs from using the backend and your
    quota); the request runs as the one owner, "local".
    Hosted: a session token from signing in (`Authorization: Bearer …`); the request runs as that user, within a
    per-user request rate.
    """
    s = get_settings()
    if s.deployment == "hosted":
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, {"code": "sign_in", "message": "Sign in to continue."})
        try:
            user = verify_session(authorization.removeprefix("Bearer ").strip())
        except AuthError as e:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, {"code": "sign_in", "message": str(e)}) from None
        ok, wait = await get_repository().count_request(f"user:{user}", s.requests_per_minute)  # every instance
        if not ok:
            raise HTTPException(
                status.HTTP_429_TOO_MANY_REQUESTS,
                {"code": "too_many_requests", "message": "Too many requests: wait a moment.", "retry_after_s": wait},
                headers={"Retry-After": str(int(wait) + 1)},
            )
        set_owner(user)
        return
    expected = s.api_token
    if expected is None or not expected.get_secret_value():
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "API_TOKEN is not configured on the server")
    if not x_api_token or not secrets.compare_digest(x_api_token, expected.get_secret_value()):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing or invalid X-API-Token")


# ProviderError kinds → (HTTP status, error code the panel acts on)
PROVIDER_ERROR_CODES = {
    "missing_key": (400, "missing_key"),
    "auth": (401, "key_invalid"),
    "billing": (402, "no_credit"),
    "rate_limit": (429, "rate_limited"),
    "too_large": (413, "too_large"),
    "not_found": (404, "model_not_found"),
    "unavailable": (503, "provider_unavailable"),
    "bad_request": (502, "provider_error"),
}


def provider_error_body(e: ProviderError) -> dict:
    """What the panel gets for a provider's refusal: a code, the provider, the role, and a message with the fix.
    Never the provider's own error text (some echo part of the key)."""
    code = PROVIDER_ERROR_CODES.get(e.kind, (502, "provider_error"))[1]
    return {
        "code": code,
        "message": e.message(),
        "provider": e.provider,
        "role": e.role,
        "retry_after_s": e.retry_after,
    }


def provider_http_error(e: ProviderError) -> HTTPException:
    # 401 would make the panel think its backend token is wrong: a provider's rejected key is a 400-class 422
    status_code = PROVIDER_ERROR_CODES.get(e.kind, (502, ""))[0]
    if status_code == 401:
        status_code = 422
    return HTTPException(status_code, detail=provider_error_body(e))
