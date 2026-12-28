"""Embedding models behind one interface (API only — no local models).

Chain (PROJECT_PLAN.md, decided 2026-12-21): gemini-embedding-001 → gemini-embedding-2 → Jina v5 nano; with the
user's own keys (§24.3) the chosen model goes first, then the others their keys allow. OpenAI's
text-embedding-3-small joins them (`dimensions=768`). All produce 768-dim, L2-normalized vectors, so they share the
`chunks.embedding vector(768)` column; each page records which model embedded it, and questions use that same model.
Embedders are built per model *and key* (each key has its own limits).

Verified behaviour (week 2):
- Gemini free tier, per model: 100 texts/min, 30,000 tokens/min, 1,000 texts/DAY (every text counts).
- gemini-embedding-001: uses task_type; returns UNnormalized vectors at 768 dims → normalize.
- gemini-embedding-2: a plain list of strings is merged into ONE embedding — each text must be its
  own Content. Uses text prefixes for the task ("task: search result | query: …", "title: … | text: …").
- Jina: POST /v1/embeddings, task retrieval.passage / retrieval.query, dimensions=768, normalized.
  Free key: 10M one-time tokens (shared with rerank), 100 RPM / 100K TPM.
"""

import asyncio
import logging
import math
import re
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

import httpx
from google import genai
from google.genai import errors, types

from app.cache import TTLCache
from app.config import get_settings
from app.credentials import current
from app.tokens import count_tokens

log = logging.getLogger("askthepage.embed")

Progress = Callable[[int, int], None]


class Embedder(Protocol):
    model_name: str
    dim: int

    async def embed_documents(self, texts: list[str], progress: Progress | None = None) -> list[list[float]]: ...
    async def embed_query(self, text: str, code: bool = False) -> list[float]: ...


class QuotaExhaustedError(RuntimeError):
    """This model's daily (or prepaid) quota is used up — waiting won't help today."""


@dataclass(frozen=True)
class ModelSpec:
    name: str
    provider: str  # gemini | jina | openai
    daily_texts: int | None  # None = no daily cap (token balance instead)
    tokens_per_minute: int  # used for time estimates (our token counts)


REGISTRY: dict[str, ModelSpec] = {
    "gemini-embedding-001": ModelSpec("gemini-embedding-001", "gemini", 1000, 22_000),
    "gemini-embedding-2": ModelSpec("gemini-embedding-2", "gemini", 1000, 22_000),
    "jina-embeddings-v5-text-nano": ModelSpec("jina-embeddings-v5-text-nano", "jina", None, 90_000),
    # paid per token, no daily cap; tier-1 limits are far above what one person's pages need
    "text-embedding-3-small": ModelSpec("text-embedding-3-small", "openai", None, 900_000),
}


def normalize(v: list[float]) -> list[float]:
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v] if n > 0 else v


class RateLimiter:
    """Sliding window over `window` seconds with two budgets: texts and tokens."""

    def __init__(self, max_texts: int, max_tokens: int, window: float = 60.0) -> None:
        self.max_texts, self.max_tokens, self.window = max_texts, max_tokens, window
        self._events: deque[tuple[float, int, int]] = deque()  # (time, texts, tokens)
        self._lock = asyncio.Lock()

    def _usage(self, now: float) -> tuple[int, int]:
        while self._events and now - self._events[0][0] >= self.window:
            self._events.popleft()
        return sum(e[1] for e in self._events), sum(e[2] for e in self._events)

    async def acquire(self, texts: int, tokens: int) -> None:
        if texts > self.max_texts or tokens > self.max_tokens:
            raise ValueError(f"request ({texts} texts, {tokens} tokens) exceeds the per-window budget")
        async with self._lock:
            while True:
                now = time.monotonic()
                used_texts, used_tokens = self._usage(now)
                if used_texts + texts <= self.max_texts and used_tokens + tokens <= self.max_tokens:
                    self._events.append((now, texts, tokens))
                    return
                wait = self.window - (now - self._events[0][0]) + 0.1
                log.info(
                    "embedding rate limit (%d texts, %d tokens in window): waiting %.1fs", used_texts, used_tokens, wait
                )
                await asyncio.sleep(wait)


def make_batches(texts: list[str], weights: list[int], max_texts: int, max_tokens: int) -> list[tuple[int, int]]:
    """Split into consecutive (start, end) ranges with ≤ max_texts texts and ≤ max_tokens weight each."""
    batches, start, tok = [], 0, 0
    for i, w in enumerate(weights):
        if i > start and (i - start >= max_texts or tok + w > max_tokens):
            batches.append((start, i))
            start, tok = i, 0
        tok += w
    if start < len(texts):
        batches.append((start, len(texts)))
    return batches


_RETRY_DELAY_RE = re.compile(r"retryDelay'?:\s*'?([\d.]+)s|retry in ([\d.]+)s", re.I)


class _BatchedEmbedder:
    """Shared batching/rate-limit/retry logic; subclasses implement _send()."""

    model_name: str
    provider: str
    dim = 768
    BATCH_TEXTS = 30
    BATCH_TOKENS = 8_000
    TOKEN_SAFETY = 1.25  # providers tokenize differently from our tokenizer
    MAX_RETRIES = 5
    limiter: RateLimiter

    def _weight(self, text: str) -> int:
        return math.ceil(count_tokens(text) * self.TOKEN_SAFETY)

    async def _send(self, texts: list[str], is_query: bool) -> list[list[float]]:
        raise NotImplementedError

    async def _attempt(self, texts: list[str], is_query: bool, weight: int) -> list[list[float]]:
        """One call. A rejected key or model becomes a ProviderError naming the provider (not retried)."""
        from app.agent.providers import classify
        from app.resilience import guarded
        from app.telemetry import ProviderTimer

        await self.limiter.acquire(len(texts), weight)
        try:
            async with guarded(self.provider):
                with ProviderTimer(self.provider, "embed") as timer:
                    try:
                        vecs = await self._send(texts, is_query)
                    except _RateLimited:
                        timer.outcome = "rate_limit"
                        raise
        except (_RateLimited, QuotaExhaustedError):
            raise
        except Exception as e:
            err = classify(e, self.provider, "embed")
            if err is not None and err.kind in ("auth", "billing", "not_found"):
                raise err from e
            raise
        if any(len(v) != self.dim for v in vecs):
            raise RuntimeError(f"{self.model_name}: got vectors of the wrong size (expected {self.dim})")
        return [normalize(v) for v in vecs]

    async def _with_retries(self, texts: list[str], is_query: bool, weight: int) -> list[list[float]]:
        for attempt in range(self.MAX_RETRIES + 1):
            try:
                return await self._attempt(texts, is_query, weight)
            except _RateLimited as e:
                if attempt == self.MAX_RETRIES:
                    raise RuntimeError(f"{self.model_name}: still rate-limited after retries") from e
                log.warning("%s 429 (per-minute); retrying batch of %d in %.1fs", self.model_name, len(texts), e.delay)
                await asyncio.sleep(e.delay)
        raise RuntimeError("unreachable")

    async def embed_documents(self, texts: list[str], progress: Progress | None = None) -> list[list[float]]:
        weights = [self._weight(t) for t in texts]
        out: list[list[float]] = []
        for start, end in make_batches(texts, weights, self.BATCH_TEXTS, self.BATCH_TOKENS):
            out.extend(await self._with_retries(texts[start:end], False, sum(weights[start:end])))
            if progress:
                progress(end, len(texts))
        return out

    async def embed_query(self, text: str, code: bool = False) -> list[float]:
        """code=True: a question about source code (Gemini 001 then uses its CODE_RETRIEVAL_QUERY task; the code
        itself was embedded as RETRIEVAL_DOCUMENT, as Google's docs pair them)."""
        return (await self._with_retries([text], "code" if code else True, self._weight(text)))[0]


class _RateLimited(Exception):
    def __init__(self, delay: float) -> None:
        super().__init__(f"rate limited, retry in {delay}s")
        self.delay = delay


class GeminiEmbedder(_BatchedEmbedder):
    provider = "gemini"

    def __init__(self, model: str, key: str) -> None:
        self.model_name = model
        self._client = genai.Client(api_key=key)
        self.limiter = RateLimiter(max_texts=95, max_tokens=28_000)

    async def _send(self, texts: list[str], is_query: bool) -> list[list[float]]:
        if self.model_name == "gemini-embedding-2":  # prefixes instead of task_type
            texts = [f"task: search result | query: {t}" if is_query else f"title: none | text: {t}" for t in texts]
            config = types.EmbedContentConfig(output_dimensionality=self.dim)
        else:
            task = (
                "CODE_RETRIEVAL_QUERY"
                if is_query == "code"
                else "RETRIEVAL_QUERY"
                if is_query
                else "RETRIEVAL_DOCUMENT"
            )
            config = types.EmbedContentConfig(task_type=task, output_dimensionality=self.dim)
        # One Content per text: gemini-embedding-2 would merge a plain list into a single embedding.
        contents = [types.Content(parts=[types.Part(text=t)]) for t in texts]
        try:
            res = await self._client.aio.models.embed_content(model=self.model_name, contents=contents, config=config)
        except errors.ClientError as e:
            if e.code != 429:
                raise
            msg = str(e)
            if "PerDay" in msg or "per day" in msg.lower():
                raise QuotaExhaustedError(f"{self.model_name}: daily free quota used up") from e
            m = _RETRY_DELAY_RE.search(msg)
            raise _RateLimited(float(m.group(1) or m.group(2)) + 1 if m else 20.0) from e
        vecs = [list(e.values) for e in res.embeddings]
        if len(vecs) != len(texts):
            raise RuntimeError(f"{self.model_name}: sent {len(texts)} texts, got {len(vecs)} vectors")
        return vecs


class JinaEmbedder(_BatchedEmbedder):
    URL = "https://api.jina.ai/v1/embeddings"
    BATCH_TEXTS = 64
    BATCH_TOKENS = 30_000
    provider = "jina"

    def __init__(self, model: str, key: str) -> None:
        self.model_name = model
        self._key = key
        self.limiter = RateLimiter(max_texts=10_000, max_tokens=90_000)  # 100K tokens/min free
        self._requests = RateLimiter(max_texts=90, max_tokens=10**9)  # 100 requests/min free

    async def _send(self, texts: list[str], is_query: bool) -> list[list[float]]:
        await self._requests.acquire(1, 0)
        body = {
            "model": self.model_name,
            "task": "retrieval.query" if is_query else "retrieval.passage",
            "dimensions": self.dim,
            "normalized": True,
            "embedding_type": "float",
            "truncate": True,
            "input": texts,
        }
        async with httpx.AsyncClient(timeout=60) as c:
            r = await c.post(self.URL, json=body, headers={"Authorization": f"Bearer {self._key}"})
        if r.status_code == 401:
            r.raise_for_status()  # → ProviderError(auth) via classify
        if r.status_code in (402, 403):
            raise QuotaExhaustedError(f"{self.model_name}: Jina token balance used up")
        if r.status_code == 429:
            raise _RateLimited(float(r.headers.get("retry-after", 20)))
        r.raise_for_status()
        data = sorted(r.json()["data"], key=lambda d: d["index"])
        return [d["embedding"] for d in data]


class OpenAIEmbedder(_BatchedEmbedder):
    """POST /v1/embeddings with dimensions=768 (text-embedding-3 models shorten their vectors on request)."""

    URL = "https://api.openai.com/v1/embeddings"
    BATCH_TEXTS = 100
    BATCH_TOKENS = 60_000
    provider = "openai"

    def __init__(self, model: str, key: str) -> None:
        self.model_name = model
        self._key = key
        self.limiter = RateLimiter(max_texts=3_000, max_tokens=900_000)

    async def _send(self, texts: list[str], is_query: bool) -> list[list[float]]:
        body = {"model": self.model_name, "input": texts, "dimensions": self.dim, "encoding_format": "float"}
        async with httpx.AsyncClient(timeout=60) as c:
            r = await c.post(self.URL, json=body, headers={"Authorization": f"Bearer {self._key}"})
        if r.status_code == 429 and not _BILLING_RE.search(r.text):
            raise _RateLimited(float(r.headers.get("retry-after", 20)))
        r.raise_for_status()  # 401 → auth; 429 insufficient_quota → billing (ProviderError via classify)
        data = sorted(r.json()["data"], key=lambda d: d["index"])
        return [d["embedding"] for d in data]


# OpenAI answers 429 both for a rate limit and for an account without credit: only the error code tells them apart
_BILLING_RE = re.compile(r"insufficient_quota|billing_hard_limit|spend_limit", re.I)


def chain() -> list[str]:
    """Embedding models to try, in order. The user's choice first, then the other models their keys allow;
    without a choice, this installation's chain. Only models whose provider has a key."""
    creds = current()
    if "embed" in creds.models and creds.models["embed"] is None:
        return []  # the user turned embeddings off: keyword search only
    chosen = creds.models.get("embed")
    if chosen is not None:
        order = [chosen.model, *[m for m in REGISTRY if m != chosen.model]]
    else:
        order = [m.strip() for m in get_settings().embed_chain.split(",") if m.strip()]
    return [m for m in order if m in REGISTRY and creds.has_key(REGISTRY[m].provider)]


_EMBEDDERS = {"gemini": GeminiEmbedder, "jina": JinaEmbedder, "openai": OpenAIEmbedder}
# (model, key fingerprint) → embedder (with its own rate limiter); bounded: one per user key on a hosted backend
_cache: TTLCache[tuple[str, str], Embedder] = TTLCache("embedders", maxsize=256, ttl_s=3600)
_override: Embedder | None = None


def get_embedder(model: str | None = None) -> Embedder:
    if _override is not None:
        return _override
    if model is None:
        models = chain()
        if not models:
            from app.agent.providers import ProviderError

            raise ProviderError("gemini", "missing_key", role="embed")
        model = models[0]
    spec = REGISTRY.get(model)
    if spec is None:
        raise ValueError(f"Unknown embedding model {model!r}")
    creds = current()
    key = creds.key(spec.provider)
    if not key:
        from app.agent.providers import ProviderError

        raise ProviderError(spec.provider, "missing_key", role="embed")
    slot = (model, creds.fingerprint(spec.provider))
    embedder = _cache.get(slot)
    if embedder is None:
        embedder = _EMBEDDERS[spec.provider](model, key)
        _cache.set(slot, embedder)
    return embedder


def set_embedder(e: Embedder | None) -> None:
    """Tests: force one embedder for every model name."""
    global _override
    _override = e
