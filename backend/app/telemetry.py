"""Logs, request ids and metrics (PROJECT_PLAN.md §25.1).

- Every request has an id: the client's `X-Request-ID` if it's a sane one, else a new one; it's sent back in the
  response and carried by every log line written while the request is handled (a context variable).
- Logs are JSON lines (`LOG_FORMAT=json`, the default in Docker/hosted) or the old plain text for local work.
- Prometheus metrics at /metrics: HTTP latency by route template (never the raw path: page ids would explode the
  label count), provider calls, errors, latency and tokens, circuit-breaker state, job queue, cache hits.
"""

import json
import logging
import re
import sys
import time
import uuid
from contextvars import ContextVar

from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, generate_latest
from starlette.types import ASGIApp, Message, Receive, Scope, Send

request_id: ContextVar[str] = ContextVar("askthepage_request_id", default="-")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._\-]{8,64}$")

# ---------------------------------------------------------------- metrics
HTTP_REQUESTS = Counter("askthepage_http_requests_total", "HTTP requests", ["method", "route", "status"])
HTTP_LATENCY = Histogram(
    "askthepage_http_request_duration_seconds",
    "Time to the end of the response (streamed answers included)",
    ["method", "route"],
    buckets=(0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 40, 90),
)
HTTP_IN_FLIGHT = Gauge("askthepage_http_in_flight", "Requests being handled now")
PROVIDER_CALLS = Counter(
    "askthepage_provider_calls_total", "Calls to AI and search providers", ["provider", "kind", "outcome"]
)
PROVIDER_LATENCY = Histogram(
    "askthepage_provider_call_duration_seconds",
    "Provider call duration",
    ["provider", "kind"],
    buckets=(0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 30, 60),
)
TOKENS = Counter("askthepage_llm_tokens_total", "Tokens used by answers", ["provider", "direction"])
CIRCUIT_OPEN = Gauge("askthepage_circuit_open", "1 while a provider's circuit breaker is open", ["provider"])
CACHE = Counter("askthepage_cache_total", "Cache lookups", ["cache", "result"])
JOBS = Counter("askthepage_jobs_total", "Background jobs finished", ["kind", "outcome"])
JOB_DURATION = Histogram(
    "askthepage_job_duration_seconds",
    "Background job run time",
    ["kind"],
    buckets=(1, 5, 15, 30, 60, 120, 300, 900, 1800),
)
JOBS_QUEUED = Gauge("askthepage_jobs_queued", "Jobs waiting to run")


def metrics_response() -> tuple[bytes, str]:
    return generate_latest(), CONTENT_TYPE_LATEST


# ---------------------------------------------------------------- logs
_RESERVED = set(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime"}


class JsonFormatter(logging.Formatter):
    """One JSON object per line: time, level, logger, message, request id, and any `extra=` fields."""

    def format(self, record: logging.LogRecord) -> str:
        out = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created)) + f".{int(record.msecs):03d}Z",
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
            "request_id": request_id.get(),
        }
        for k, v in record.__dict__.items():
            if k not in _RESERVED and not k.startswith("_"):
                out[k] = v if isinstance(v, (str, int, float, bool)) or v is None else repr(v)
        if record.exc_info:
            out["exc"] = self.formatException(record.exc_info)
        return json.dumps(out, ensure_ascii=False)


class _RequestIdFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = request_id.get()
        return True


def configure_logging(fmt: str = "text", level: str = "INFO") -> None:
    handler = logging.StreamHandler(sys.stdout)
    if fmt == "json":
        handler.setFormatter(JsonFormatter())
    else:
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s [%(request_id)s]: %(message)s"))
    handler.addFilter(_RequestIdFilter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(level)
    for noisy in ("httpx", "httpcore", "httpx2"):  # one line per outbound call: too chatty at INFO
        logging.getLogger(noisy).setLevel(logging.WARNING)


# ---------------------------------------------------------------- the middleware
class RequestContextMiddleware:
    """Request id in and out, in-flight gauge, latency and status by route template."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        incoming = next((v.decode("latin-1") for k, v in scope.get("headers") or [] if k == b"x-request-id"), "")
        rid = incoming if _REQUEST_ID_RE.fullmatch(incoming) else uuid.uuid4().hex
        token = request_id.set(rid)
        status = 500
        t0 = time.perf_counter()

        async def send_with_id(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                message.setdefault("headers", [])
                message["headers"] = [*message["headers"], (b"x-request-id", rid.encode())]
            await send(message)

        HTTP_IN_FLIGHT.inc()
        try:
            await self.app(scope, receive, send_with_id)
        finally:
            HTTP_IN_FLIGHT.dec()
            route = getattr(scope.get("route"), "path", None) or "unmatched"
            HTTP_REQUESTS.labels(scope["method"], route, str(status)).inc()
            HTTP_LATENCY.labels(scope["method"], route).observe(time.perf_counter() - t0)
            request_id.reset(token)


class ProviderTimer:
    """with ProviderTimer("groq", "chat") as t: … ; t.outcome = "rate_limit" on a refusal (default ok / error)."""

    def __init__(self, provider: str, kind: str) -> None:
        self.provider, self.kind, self.outcome = provider, kind, "ok"

    def __enter__(self) -> "ProviderTimer":
        self._t0 = time.perf_counter()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if exc_type is not None and self.outcome == "ok":
            self.outcome = "error"
        PROVIDER_CALLS.labels(self.provider, self.kind, self.outcome).inc()
        PROVIDER_LATENCY.labels(self.provider, self.kind).observe(time.perf_counter() - self._t0)
