"""Fail-fast settings checks, request size limits and security headers (PROJECT_PLAN.md §25.1)."""

import json
import logging

from starlette.exceptions import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.config import Settings

log = logging.getLogger("askthepage.hardening")

MB = 1024 * 1024
# The largest body each route may receive; everything else gets DEFAULT_MAX_BODY.
BODY_LIMITS: list[tuple[str, int]] = [
    ("/v1/pdf/", 32 * MB),  # PDFs up to 30 MB (ingestion/pdf.py)
    ("/v1/repos/", 64 * MB),  # repository archives (Phase D)
    ("/v1/chats/", 8 * MB),  # a conversation: up to 5,000 messages (before "/v1/chat", which it also starts with)
    ("/v1/chat", 16 * MB),  # up to 3 images of 3 MB, as base64
    ("/v1/pages/", 4 * MB),  # 400,000 characters of page text, UTF-8, with metadata
]
DEFAULT_MAX_BODY = 1 * MB


def body_limit(path: str) -> int:
    return next((limit for prefix, limit in BODY_LIMITS if path.startswith(prefix)), DEFAULT_MAX_BODY)


class SettingsError(RuntimeError):
    pass


def check_settings(s: Settings) -> tuple[list[str], list[str]]:
    """(errors, warnings). Errors stop the start: better than failing on the first user's request."""
    from app.ingestion.embed import REGISTRY

    errors: list[str] = []
    warnings: list[str] = []
    if s.database_url is None or not s.database_url.get_secret_value().strip():
        errors.append("DATABASE_URL is not set")
    if s.deployment == "hosted":
        if s.session_secret is None or len(s.session_secret.get_secret_value()) < 32:
            errors.append("hosted: SESSION_SECRET must be at least 32 characters")
        if not [c for c in s.google_client_ids.split(",") if c.strip()]:
            errors.append("hosted: GOOGLE_CLIENT_IDS is empty (nobody could sign in)")
        if min(s.free_questions_per_day, s.free_pool_per_day, s.free_pages_per_day) < 0:
            errors.append("hosted: free limits can't be negative")
        if not s.extension_origin:
            warnings.append("hosted: EXTENSION_ORIGIN is not pinned (any chrome-extension:// origin passes CORS)")
        if s.trace_page_content:
            warnings.append("hosted: TRACE_PAGE_CONTENT=true sends users' page excerpts to Langfuse")
        if s.metrics_token is None:
            warnings.append("hosted: METRICS_TOKEN is not set, so /metrics is off")
    else:
        token = s.api_token.get_secret_value() if s.api_token else ""
        if len(token) < 16 or token.startswith("change-me"):
            errors.append("API_TOKEN must be a long random string (Docker generates one on the first start)")
    for name in ("answer_model", "small_model", "vision_model", "fallback_model", "rerank_model"):
        if not getattr(s, name).strip():
            errors.append(f"{name.upper()} is empty")
    chain = [m.strip() for m in s.embed_chain.split(",") if m.strip()]
    unknown = [m for m in chain if m not in REGISTRY]
    if unknown:
        errors.append(f"EMBED_CHAIN has unknown models: {', '.join(unknown)} (known: {', '.join(REGISTRY)})")
    if s.embed_dim != 768:
        errors.append("EMBED_DIM must be 768 (the chunks.embedding column is vector(768))")
    if s.session_days < 1 or s.session_days > 90:
        errors.append("SESSION_DAYS must be between 1 and 90")
    return errors, warnings


def validate_settings(s: Settings) -> None:
    errors, warnings = check_settings(s)
    for w in warnings:
        log.warning("settings: %s", w)
    if errors:
        raise SettingsError("Refusing to start: " + "; ".join(errors))


SECURITY_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
    (b"x-frame-options", b"DENY"),
    (b"cache-control", b"no-store"),  # answers and pages are private: never kept by a shared cache
]
HSTS = (b"strict-transport-security", b"max-age=31536000; includeSubDomains")


class HardeningMiddleware:
    """Refuse bodies over the route's limit (by Content-Length, and by counting a chunked upload as it arrives:
    413 either way) and add security headers to every response."""

    def __init__(self, app: ASGIApp, hsts: bool = False) -> None:
        self.app, self.hsts = app, hsts

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = body_limit(scope["path"])
        declared = next((v for k, v in scope.get("headers") or [] if k == b"content-length"), None)
        if declared is not None and declared.isdigit() and int(declared) > limit:
            await self._too_large(send, limit)
            return

        received = 0
        started = False

        async def counted_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    raise _BodyTooLarge()
            return message

        async def send_with_headers(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                headers = [h for h in message.get("headers", []) if h[0] not in {k for k, _ in SECURITY_HEADERS}]
                message["headers"] = headers + SECURITY_HEADERS + ([HSTS] if self.hsts else [])
            await send(message)

        try:
            await self.app(scope, counted_receive, send_with_headers)
        except _BodyTooLarge:
            if not started:
                await self._too_large(send, limit)

    async def _too_large(self, send: Send, limit: int) -> None:
        body = json.dumps(
            {"detail": {"code": "too_large", "message": f"The request is too large (max {limit // MB} MB)."}}
        ).encode()
        await send(
            {
                "type": "http.response.start",
                "status": 413,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]
                + SECURITY_HEADERS,
            }
        )
        await send({"type": "http.response.body", "body": body})


class _BodyTooLarge(HTTPException):
    """An HTTPException, so FastAPI passes it through while reading the body (it turns other errors into a 400)."""

    def __init__(self) -> None:
        super().__init__(413, {"code": "too_large", "message": "The request is too large."})
