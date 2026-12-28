"""Sign-in for the hosted backend (PROJECT_PLAN.md §24.5b). A self-hosted backend doesn't use any of this: it keeps
its shared access token (X-API-Token) and one owner, "local".

1. The extension signs in with Google (OpenID Connect via chrome.identity.launchWebAuthFlow) and sends the Google ID
   token to POST /v1/auth/google, with the user's acceptance of the terms.
2. The backend verifies the ID token (Google's signature, issuer, expiry, and that it was issued to one of OUR OAuth
   clients), then issues its own session token: a short JWT (HS256) whose subject is "google:<sub>".
3. Every later request sends `Authorization: Bearer <session>`; the request then runs as that owner.

Data kept about a user: the pseudonymous Google subject id, when they accepted which terms, and when they were last
seen. No email, no name.
"""

import datetime as dt
import time
from collections.abc import Callable
from dataclasses import dataclass

import jwt

from app.config import get_settings

ISSUER = "askthepage"
AUDIENCE = "askthepage-panel"
TERMS_VERSION = "2026-12-28"
GOOGLE_ISSUERS = {"accounts.google.com", "https://accounts.google.com"}


class AuthError(Exception):
    """Sign-in or session problem (→ 401). The message is safe to show."""


@dataclass(frozen=True)
class Session:
    token: str
    user_id: str
    expires_at: dt.datetime


def _secret() -> str:
    s = get_settings().session_secret
    if s is None or len(s.get_secret_value()) < 32:
        raise RuntimeError("SESSION_SECRET (32+ characters) must be set on a hosted backend")
    return s.get_secret_value()


def allowed_client_ids() -> list[str]:
    return [c.strip() for c in get_settings().google_client_ids.split(",") if c.strip()]


def _verify_with_google(id_token: str) -> dict:
    """Google's own verification: signature against Google's published keys, expiry, issuer."""
    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token as google_id_token

    return google_id_token.verify_oauth2_token(id_token, google_requests.Request(), audience=None)


# Swappable for tests (no network): ID token → its verified claims.
google_verifier: Callable[[str], dict] = _verify_with_google


def user_from_google(id_token: str, nonce: str) -> str:
    """The user id for a Google ID token, checked to be: signed by Google, unexpired, issued to one of our OAuth
    clients, and requested by this very sign-in (the nonce the panel generated: a token captured elsewhere can't be
    replayed)."""
    if not id_token or len(id_token) > 4096:
        raise AuthError("Sign-in failed: no valid Google token.")
    try:
        claims = google_verifier(id_token)
    except Exception as e:
        raise AuthError("Sign-in failed: Google didn't confirm the token.") from e
    if claims.get("iss") not in GOOGLE_ISSUERS:
        raise AuthError("Sign-in failed: the token wasn't issued by Google.")
    if claims.get("aud") not in allowed_client_ids():
        raise AuthError("Sign-in failed: the token was made for another app.")  # a token phished for another app
    if not nonce or claims.get("nonce") != nonce:
        raise AuthError("Sign-in failed: the token wasn't made for this sign-in.")
    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub or len(sub) > 64:
        raise AuthError("Sign-in failed: the token has no account id.")
    return f"google:{sub}"


def issue_session(user_id: str) -> Session:
    now = int(time.time())
    exp = now + get_settings().session_days * 86400
    token = jwt.encode(
        {"sub": user_id, "iat": now, "exp": exp, "iss": ISSUER, "aud": AUDIENCE}, _secret(), algorithm="HS256"
    )
    return Session(token, user_id, dt.datetime.fromtimestamp(exp, dt.UTC))


def verify_session(token: str) -> str:
    """The user id of a valid session token; AuthError otherwise (expired, forged, or for another audience)."""
    try:
        claims = jwt.decode(
            token,
            _secret(),
            algorithms=["HS256"],  # never "none" or an algorithm the token chooses
            audience=AUDIENCE,
            issuer=ISSUER,
            options={"require": ["sub", "exp", "iat", "iss", "aud"]},
        )
    except jwt.ExpiredSignatureError as e:
        raise AuthError("Your session expired: sign in again.") from e
    except jwt.InvalidTokenError as e:
        raise AuthError("Sign in to continue.") from e
    sub = claims["sub"]
    if not isinstance(sub, str) or not sub.startswith("google:"):
        raise AuthError("Sign in to continue.")
    return sub


# ---------------------------------------------------------------- per-user rate limit
class RateLimiter:
    """Sliding one-minute window per key, in this process. On several instances each has its own window, which only
    loosens it; the daily free-question counts in Postgres stay exact."""

    def __init__(self) -> None:
        self._hits: dict[str, list[float]] = {}

    def allow(self, key: str, per_minute: int) -> tuple[bool, float]:
        now = time.monotonic()
        hits = [t for t in self._hits.get(key, []) if now - t < 60]
        if len(hits) >= per_minute:
            self._hits[key] = hits
            return False, 60 - (now - hits[0])
        hits.append(now)
        self._hits[key] = hits
        if len(self._hits) > 50_000:  # forget idle keys so memory stays bounded
            self._hits = {k: v for k, v in self._hits.items() if v and now - v[-1] < 60}
        return True, 0.0


limiter = RateLimiter()
