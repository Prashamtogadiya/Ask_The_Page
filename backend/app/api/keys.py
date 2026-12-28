"""Providers, keys and models for the panel's settings (PROJECT_PLAN.md §24.2–24.4).

GET  /v1/catalog      providers, where to get keys, roles, default models
POST /v1/keys/check   is the key in X-Provider-Key-<provider> valid? → status + the models it can use

A check uses the cheapest call each provider offers (a model list where there is one; checked 2026-12-28):
Groq, OpenAI, Anthropic and Gemini list models for free; OpenRouter has GET /key; Tavily has GET /usage; Jina has no
free check, so one word is embedded (a few tokens). The key is never echoed back, and a provider's error text is
never passed on (some echo part of the key).
"""

import asyncio
import logging
import re
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from app.api.deps import verify_token
from app.cache import TTLCache
from app.catalog import BY_ID, catalog
from app.credentials import PROVIDERS, current

log = logging.getLogger("askthepage.keys")
router = APIRouter(prefix="/v1", tags=["keys"], dependencies=[Depends(verify_token)])

TIMEOUT_S = 12
ANTHROPIC_VERSION = "2026-10-21"  # the anthropic SDK's own default (anthropic._constants), checked 2026-12-28
MAX_MODELS = 500

Status = Literal["valid", "invalid", "no_credit", "rate_limited", "unreachable", "error", "missing"]


class CheckIn(BaseModel):
    provider: str


class ModelInfo(BaseModel):
    id: str
    free: bool | None = None  # OpenRouter: costs nothing
    vision: bool | None = None
    structured: bool | None = None  # can return JSON to a schema / call tools (needed for the helper role)
    embed: bool = False  # an embedding model (not a chat model)


class CheckOut(BaseModel):
    provider: str
    status: Status
    message: str
    source: Literal["request", "installation", "none"]  # whose key was checked
    models: list[ModelInfo] = []
    details: dict = {}  # e.g. OpenRouter credit limit and usage, Tavily plan usage


@router.get("/catalog")
async def get_catalog() -> dict:
    return catalog()


# Results per key fingerprint for a short while: Tavily allows 10 usage checks per 10 minutes, and a panel that
# re-checks on every open shouldn't spend a Jina token each time.
_cache: TTLCache[tuple[str, str], CheckOut] = TTLCache("key_checks", maxsize=2048, ttl_s=300)
CACHE_S = 300.0
_locks: dict[str, asyncio.Lock] = {}


@router.post("/keys/check", response_model=CheckOut)
async def check_key(req: CheckIn) -> CheckOut:
    provider = req.provider.lower()
    if provider not in PROVIDERS:
        raise HTTPException(422, f"Unknown provider {req.provider!r}")
    creds = current()
    key = creds.key(provider)
    source = "request" if creds.from_request(provider) else ("installation" if key else "none")
    if not key:
        return CheckOut(provider=provider, status="missing", message="No key yet.", source="none")
    fp = creds.fingerprint(provider)
    hit = _cache.get((provider, fp))
    if hit is not None:
        return hit.model_copy(update={"source": source})
    async with _locks.setdefault(provider, asyncio.Lock()):  # one check per provider at a time
        out = await _check(provider, key)
    out.source = source
    if out.status in ("valid", "no_credit", "invalid"):  # stable answers only; retry the rest right away
        _cache.set((provider, fp), out)
    return out


async def _check(provider: str, key: str) -> CheckOut:
    name = BY_ID[provider].name
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as c:
            r, models, details = await CHECKS[provider](c, key)
    except httpx.TimeoutException:
        return CheckOut(
            provider=provider, status="unreachable", message=f"{name} didn't answer in time.", source="none"
        )
    except httpx.HTTPError as e:
        log.info("%s key check failed: %s", provider, type(e).__name__)
        return CheckOut(provider=provider, status="unreachable", message=f"Couldn't reach {name}.", source="none")
    except ValueError:  # a 200 with a body that isn't JSON
        return CheckOut(provider=provider, status="error", message=f"{name} sent an unreadable reply.", source="none")
    status, message = _verdict(provider, r)
    return CheckOut(
        provider=provider,
        status=status,
        message=message,
        source="none",
        models=models if status == "valid" else [],
        details=details if status in ("valid", "no_credit") else {},
    )


def _verdict(provider: str, r: httpx.Response) -> tuple[Status, str]:
    name = BY_ID[provider].name
    code = r.status_code
    if code == 200:
        return "valid", "Key works."
    body = r.text[:2000].lower()
    if code in (401, 403) or (code == 400 and ("api key" in body or "api_key" in body)):
        return "invalid", f"{name} rejected this key. Copy it again from {BY_ID[provider].key_url}."
    if code == 402 or any(c in body for c in ("insufficient_quota", "credit_balance", "spend_limit", "credit balance")):
        return "no_credit", f"The key works, but the {name} account has no credit (or hit its spending limit)."
    if code == 429:
        return "rate_limited", f"{name} says this key is at its rate limit right now; it's probably fine."
    if code >= 500:
        return "unreachable", f"{name} had a problem (HTTP {code}). Try again in a moment."
    return "error", f"{name} answered HTTP {code}."


# Models that can't answer questions about a page: speech, audio, image generation, moderation (seen in the live
# lists 2026-12-28: Groq's canopylabs/orpheus-*, Gemini's *-tts and *-native-audio-*)
_NOT_CHAT = re.compile(
    r"tts|orpheus|whisper|guard|native-audio|audio|-image|imagen|veo|lyria|moderation|realtime", re.I
)


def _chat_only(models: list[ModelInfo]) -> list[ModelInfo]:
    return [m for m in models if m.embed or not _NOT_CHAT.search(m.id)]


# ---------------------------------------------------------------- per-provider checks → (response, models, details)
def _ids(items, key: str = "id") -> list[ModelInfo]:
    out = []
    for it in items or []:
        if isinstance(it, dict) and isinstance(it.get(key), str):
            out.append(ModelInfo(id=it[key]))
    return out[:MAX_MODELS]


async def _groq(c: httpx.AsyncClient, key: str):
    r = await c.get("https://api.groq.com/openai/v1/models", headers={"Authorization": f"Bearer {key}"})
    models = []
    if r.status_code == 200:
        models = _chat_only(_ids(r.json().get("data")))
    return r, models, {}


async def _openai(c: httpx.AsyncClient, key: str):
    r = await c.get("https://api.openai.com/v1/models", headers={"Authorization": f"Bearer {key}"})
    models = []
    if r.status_code == 200:
        models = [ModelInfo(id=m.id, embed=m.id.startswith("text-embedding")) for m in _ids(r.json().get("data"))]
    return r, _chat_only(models), {}


async def _anthropic(c: httpx.AsyncClient, key: str):
    r = await c.get(
        "https://api.anthropic.com/v1/models",
        params={"limit": 100},
        headers={"x-api-key": key, "anthropic-version": ANTHROPIC_VERSION},
    )
    models = []
    if r.status_code == 200:
        for m in r.json().get("data") or []:
            if isinstance(m, dict) and isinstance(m.get("id"), str):
                caps = m.get("capabilities") or {}
                models.append(
                    ModelInfo(
                        id=m["id"],
                        vision=_cap(caps, "image_input"),
                        structured=_cap(caps, "structured_outputs"),
                    )
                )
    return r, models[:MAX_MODELS], {}


def _cap(caps: dict, name: str) -> bool | None:
    v = caps.get(name)
    if isinstance(v, dict):
        v = v.get("supported")
    return v if isinstance(v, bool) else None


async def _gemini(c: httpx.AsyncClient, key: str):
    r = await c.get(
        "https://generativelanguage.googleapis.com/v1beta/models",
        params={"pageSize": 1000},
        headers={"x-goog-api-key": key},
    )
    models = []
    if r.status_code == 200:
        for m in r.json().get("models") or []:
            name = str(m.get("name", "")).removeprefix("models/")
            methods = m.get("supportedGenerationMethods") or []
            if name and "embedContent" in methods:
                models.append(ModelInfo(id=name, embed=True))
            elif name and "generateContent" in methods:
                models.append(ModelInfo(id=name))
    return r, _chat_only(models)[:MAX_MODELS], {}


async def _openrouter(c: httpx.AsyncClient, key: str):
    r = await c.get("https://openrouter.ai/api/v1/key", headers={"Authorization": f"Bearer {key}"})
    models: list[ModelInfo] = []
    details: dict = {}
    if r.status_code == 200:
        d = r.json().get("data") or {}
        details = {k: d.get(k) for k in ("limit", "usage", "is_free_tier", "limit_remaining") if k in d}
        try:  # the model list is public; a failure here doesn't make the key invalid
            m = await c.get("https://openrouter.ai/api/v1/models")
            for it in (m.json().get("data") or []) if m.status_code == 200 else []:
                if not isinstance(it, dict) or not isinstance(it.get("id"), str):
                    continue
                pricing = it.get("pricing") or {}
                arch = it.get("architecture") or {}
                params = it.get("supported_parameters") or []
                if "text" not in (arch.get("output_modalities") or ["text"]):
                    continue  # image/audio generators
                models.append(
                    ModelInfo(
                        id=it["id"],
                        free=str(pricing.get("prompt")) == "0" and str(pricing.get("completion")) == "0",
                        vision="image" in (arch.get("input_modalities") or []),
                        structured="tools" in params or "structured_outputs" in params,
                    )
                )
        except (httpx.HTTPError, ValueError):
            pass
    return r, models[:MAX_MODELS], details


async def _jina(c: httpx.AsyncClient, key: str):
    r = await c.post(
        "https://api.jina.ai/v1/embeddings",
        headers={"Authorization": f"Bearer {key}"},
        json={"model": "jina-embeddings-v5-text-nano", "input": ["ok"], "dimensions": 768},
    )
    models = [ModelInfo(id="jina-embeddings-v5-text-nano", embed=True), ModelInfo(id="jina-reranker-v3.5")]
    return r, models if r.status_code == 200 else [], {}


async def _tavily(c: httpx.AsyncClient, key: str):
    r = await c.get("https://api.tavily.com/usage", headers={"Authorization": f"Bearer {key}"})
    details = {}
    if r.status_code == 200:
        data = r.json()
        acct = data.get("account") or {}
        details = {k: acct.get(k) for k in ("current_plan", "plan_usage", "plan_limit") if k in acct}
    return r, [], details


CHECKS = {
    "groq": _groq,
    "openai": _openai,
    "anthropic": _anthropic,
    "gemini": _gemini,
    "openrouter": _openrouter,
    "jina": _jina,
    "tavily": _tavily,
}
