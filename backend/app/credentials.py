"""The user's own provider keys and model choices, for one request only (PROJECT_PLAN.md §24.2).

The side panel sends, with each request that needs them:
    X-Provider-Key-<Provider>: <key>            e.g. X-Provider-Key-Groq: gsk_…
    X-Model-<Role>: <provider>:<model id>       e.g. X-Model-Answer: groq:openai/gpt-oss-120b
    X-Model-<Role>: off                         an optional role the user turned off (vision, fallback, embed,
                                                rerank, web): this installation's default is not used either

`CredentialsMiddleware` reads them into a context variable for the duration of the request (streamed answers
included: the response body is sent inside the same `await`, and LangGraph's tasks copy the context). Nothing
here is ever stored: not in Postgres, not in the LangGraph state or checkpoint (`configurable` and the run's
`metadata` are copied into checkpoint metadata, so keys must never go there), not in logs or traces.

A provider with no key in the request falls back to this installation's own key (backend/.env), which belongs to
whoever runs this backend. A role the request doesn't choose falls back to this installation's default model.
On a hosted backend the installation's keys are ours: they are used only inside a counted free question or page
(app.free grants that for the request); otherwise only the user's own keys are used.
"""

import hashlib
import hmac
import json
import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field

from pydantic import SecretStr
from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import get_settings

# provider → what it can do. Chat providers answer questions; the others serve one job each.
CHAT_PROVIDERS = ("groq", "openai", "anthropic", "openrouter", "gemini")
EMBED_PROVIDERS = ("gemini", "openai", "jina")
PROVIDERS = ("groq", "openai", "anthropic", "openrouter", "gemini", "jina", "tavily")

# role → providers that can fill it
ROLE_PROVIDERS: dict[str, tuple[str, ...]] = {
    "answer": CHAT_PROVIDERS,
    "helper": CHAT_PROVIDERS,  # router, follow-up rewrite, verifier, conversation summary, injection scan
    "vision": CHAT_PROVIDERS,
    "fallback": CHAT_PROVIDERS,  # optional: answers when the answer model is rate-limited
    "embed": EMBED_PROVIDERS,
    "rerank": ("jina",),
    "web": ("tavily",),
}
ROLES = tuple(ROLE_PROVIDERS)
REQUIRED_ROLES = ("answer", "helper")

KEY_HEADER = "x-provider-key-"
MODEL_HEADER = "x-model-"
# every header the extension may send (CORS needs the exact names)
HEADER_NAMES = [f"X-Provider-Key-{p.capitalize()}" for p in PROVIDERS] + [f"X-Model-{r.capitalize()}" for r in ROLES]
# "auto": the picker's Auto. Each question goes to the answer model or the helper's faster one (app/agent/auto.py)
AUTO_HEADER = "x-answer-mode"
HEADER_NAMES.append("X-Answer-Mode")

MAX_KEY_CHARS = 512
_KEY_RE = re.compile(r"^[A-Za-z0-9._\-:+/=]{8,512}$")  # printable token characters only
_MODEL_RE = re.compile(r"^[A-Za-z0-9._\-/:@]{1,200}$")


class CredentialsError(ValueError):
    """A malformed key or model header (→ 400). The message never contains the key."""


@dataclass(frozen=True)
class ModelChoice:
    provider: str
    model: str

    def __str__(self) -> str:
        return f"{self.provider}:{self.model}"

    @classmethod
    def parse(cls, value: str, role: str) -> "ModelChoice":
        provider, sep, model = value.strip().partition(":")
        provider = provider.lower()
        if not sep or not model:
            raise CredentialsError(f"X-Model-{role.capitalize()} must look like provider:model")
        if provider not in ROLE_PROVIDERS[role]:
            raise CredentialsError(f"{provider!r} can't be used for {role}")
        if not _MODEL_RE.fullmatch(model):
            raise CredentialsError(f"X-Model-{role.capitalize()} has an invalid model id")
        return cls(provider, model)


_free_tier: ContextVar[bool] = ContextVar("askthepage_free_tier", default=False)


def installation_keys_allowed() -> bool:
    """Self-hosted: always (the keys belong to whoever runs it). Hosted: only within a counted free question/page."""
    return get_settings().deployment != "hosted" or _free_tier.get()


def grant_free_tier() -> None:
    """This request was counted as a free question or page: it may use the installation's keys."""
    _free_tier.set(True)


@contextmanager
def as_free_tier() -> Iterator[None]:
    token = _free_tier.set(True)
    try:
        yield
    finally:
        _free_tier.reset(token)


def _installation_key(provider: str) -> SecretStr | None:
    if not installation_keys_allowed():
        return None
    s = get_settings()
    attr = {"gemini": "google_api_key"}.get(provider, f"{provider}_api_key")
    v = getattr(s, attr, None)
    return v if v is not None and v.get_secret_value().strip() else None


def installation_model(role: str) -> ModelChoice | None:
    """This installation's default for a role (backend/.env), or None when the role is off."""
    from app.ingestion.embed import REGISTRY  # late: embed imports settings-heavy modules

    s = get_settings()
    if role == "answer":
        return ModelChoice("groq", s.answer_model)
    if role == "helper":
        return ModelChoice("groq", s.small_model)
    if role == "vision":
        return ModelChoice("groq", s.vision_model)
    if role == "fallback":
        return ModelChoice("gemini", s.fallback_model) if s.fallback_enabled else None
    if role == "embed":
        # the configured chain's first model (not embed.chain(): that one also filters by available keys)
        first = next((m.strip() for m in s.embed_chain.split(",") if m.strip()), "")
        return ModelChoice(REGISTRY[first].provider, first) if first in REGISTRY else None
    if role == "rerank":
        return ModelChoice("jina", s.rerank_model) if s.rerank_enabled else None
    if role == "web":
        return ModelChoice("tavily", "search") if s.web_search_enabled else None
    raise KeyError(role)


@dataclass(frozen=True, repr=False)
class Credentials:
    """Keys and model choices for one request. repr/str never show a key."""

    keys: Mapping[str, SecretStr] = field(default_factory=dict)  # from the request only
    models: Mapping[str, ModelChoice | None] = field(default_factory=dict)  # from the request; None = turned off
    auto_answer: bool = False  # X-Answer-Mode: auto

    def __repr__(self) -> str:
        models = {r: str(m) for r, m in self.models.items()}
        return f"Credentials(keys={sorted(self.keys)}, models={models}, auto_answer={self.auto_answer})"

    __str__ = __repr__

    def key(self, provider: str) -> str | None:
        """The request's key for a provider, else this installation's own (backend/.env), else None."""
        v = self.keys.get(provider) or _installation_key(provider)
        return v.get_secret_value() if v is not None else None

    def has_key(self, provider: str) -> bool:
        return bool(self.key(provider))

    def from_request(self, provider: str) -> bool:
        return provider in self.keys

    def fingerprint(self, provider: str) -> str:
        """12 hex characters identifying the key (for per-key usage counts), never the key itself: an HMAC
        with this installation's API token, so the fingerprint can't be checked against a guessed key elsewhere."""
        key = self.key(provider)
        if not key:
            return ""
        token = get_settings().api_token
        secret = (token.get_secret_value() if token else "") or "askthepage"
        return hmac.new(secret.encode(), f"{provider}:{key}".encode(), hashlib.sha256).hexdigest()[:12]

    def model(self, role: str) -> ModelChoice | None:
        """The request's choice for a role, else this installation's default (None: the role is off)."""
        if role in self.models:
            return self.models[role]
        return installation_model(role)

    def turned_off(self, role: str) -> bool:
        """The user switched this optional job off in Settings (X-Model-<Role>: off)."""
        return role in self.models and self.models[role] is None

    def usable(self, role: str) -> ModelChoice | None:
        """The role's model if its provider has a key; None otherwise (optional roles then switch off)."""
        choice = self.model(role)
        return choice if choice is not None and self.has_key(choice.provider) else None


def parse_headers(headers: Mapping[str, str]) -> Credentials:
    """Read X-Provider-Key-* and X-Model-* headers (names case-insensitive). Raises CredentialsError."""
    keys: dict[str, SecretStr] = {}
    models: dict[str, ModelChoice | None] = {}
    auto = False
    for raw_name, raw_value in headers.items():
        name = raw_name.lower()
        if name == AUTO_HEADER:
            mode = raw_value.strip().lower()
            if mode not in ("auto", "fixed", ""):
                raise CredentialsError("X-Answer-Mode is 'auto' or 'fixed'")
            auto = mode == "auto"
            continue
        if name.startswith(KEY_HEADER):
            provider = name.removeprefix(KEY_HEADER)
            if provider not in PROVIDERS:
                raise CredentialsError(f"unknown provider in {raw_name}")
            value = raw_value.strip()
            if not value:
                continue  # an empty header means "no key"
            if len(value) > MAX_KEY_CHARS or not _KEY_RE.fullmatch(value):
                raise CredentialsError(f"the {provider} key has characters a key never has (check what you pasted)")
            keys[provider] = SecretStr(value)
        elif name.startswith(MODEL_HEADER):
            role = name.removeprefix(MODEL_HEADER)
            if role not in ROLE_PROVIDERS:
                raise CredentialsError(f"unknown role in {raw_name}")
            value = raw_value.strip()
            if value.lower() == "off":
                if role in REQUIRED_ROLES:
                    raise CredentialsError(f"{role} can't be turned off")
                models[role] = None
            elif value:
                models[role] = ModelChoice.parse(value, role)
    return Credentials(keys=keys, models=models, auto_answer=auto)


_current: ContextVar[Credentials | None] = ContextVar("askthepage_credentials", default=None)
_INSTALLATION = Credentials()


def current() -> Credentials:
    """This request's credentials; outside a request (evals, scripts): this installation's own keys."""
    return _current.get() or _INSTALLATION


@contextmanager
def use(creds: Credentials) -> Iterator[Credentials]:
    """Run a block with these credentials (tests, evals, background work started by a request)."""
    token = _current.set(creds)
    try:
        yield creds
    finally:
        _current.reset(token)


class CredentialsMiddleware:
    """Pure ASGI middleware (not BaseHTTPMiddleware, which would run the endpoint in another task): sets the
    request's credentials for everything the request does, including the streamed response."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {k.decode("latin-1"): v.decode("latin-1") for k, v in scope.get("headers") or []}
        try:
            creds = parse_headers(headers)
        except CredentialsError as e:
            body = json.dumps({"detail": {"code": "bad_credentials", "message": str(e)}}).encode()
            await send(
                {
                    "type": "http.response.start",
                    "status": 400,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
                }
            )
            await send({"type": "http.response.body", "body": body})
            return
        token = _current.set(creds)
        try:
            await self.app(scope, receive, send)
        finally:
            _current.reset(token)
