"""Shared request dependencies."""

import secrets

from fastapi import Header, HTTPException, status

from app.config import get_settings


async def verify_token(x_api_token: str | None = Header(default=None)) -> None:
    """Every endpoint except /v1/health requires the shared X-API-Token.

    Stops other websites (and other local programs) from using the backend and your quota.
    """
    expected = get_settings().api_token
    if expected is None or not expected.get_secret_value():
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "API_TOKEN is not configured on the server")
    if not x_api_token or not secrets.compare_digest(x_api_token, expected.get_secret_value()):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing or invalid X-API-Token")
