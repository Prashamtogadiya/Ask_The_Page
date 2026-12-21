"""Embedding models behind one interface (API only — no local models).

Chain (PROJECT_PLAN.md, decided 2026-12-21): gemini-embedding-001 → gemini-embedding-2 → Jina v5 nano.
All three produce 768-dim, L2-normalized vectors, so they share the `chunks.embedding vector(768)`
column; each page records which model embedded it, and questions use that same model.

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

from app.config import get_settings
from app.tokens import count_tokens

log = logging.getLogger("askthepage.embed")

Progress = Callable[[int, int], None]


class Embedder(Protocol):
    model_name: str
    dim: int

    async def embed_documents(self, texts: list[str], progress: Progress | None = None) -> list[list[float]]: ...
    async def embed_query(self, text: str) -> list[float]: ...


class QuotaExhaustedError(RuntimeError):
    """This model's daily (or prepaid) quota is used up — waiting won't help today."""


@dataclass(frozen=True)
class ModelSpec:
    name: str
    provider: str  # gemini | jina
    daily_texts: int | None  # None = no daily cap (token balance instead)
    tokens_per_minute: int  # used for time estimates (our token counts)


REGISTRY: dict[str, ModelSpec] = {
    "gemini-embedding-001": ModelSpec("gemini-embedding-001", "gemini", 1000, 22_000),
    "gemini-embedding-2": ModelSpec("gemini-embedding-2", "gemini", 1000, 22_000),
    "jina-embeddings-v5-text-nano": ModelSpec("jina-embeddings-v5-text-nano", "jina", None, 90_000),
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

    async def _with_retries(self, texts: list[str], is_query: bool, weight: int) -> list[list[float]]:
        for attempt in range(self.MAX_RETRIES + 1):
            await self.limiter.acquire(len(texts), weight)
            try:
                return [normalize(v) for v in await self._send(texts, is_query)]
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

    async def embed_query(self, text: str) -> list[float]:
        return (await self._with_retries([text], True, self._weight(text)))[0]


class _RateLimited(Exception):
    def __init__(self, delay: float) -> None:
        super().__init__(f"rate limited, retry in {delay}s")
        self.delay = delay


class GeminiEmbedder(_BatchedEmbedder):
    def __init__(self, model: str) -> None:
        s = get_settings()
        self.model_name = model
        self._client = genai.Client(api_key=s.google_api_key.get_secret_value() if s.google_api_key else None)
        self.limiter = RateLimiter(max_texts=95, max_tokens=28_000)

    async def _send(self, texts: list[str], is_query: bool) -> list[list[float]]:
        if self.model_name == "gemini-embedding-2":  # prefixes instead of task_type
            texts = [f"task: search result | query: {t}" if is_query else f"title: none | text: {t}" for t in texts]
            config = types.EmbedContentConfig(output_dimensionality=self.dim)
        else:
            task = "RETRIEVAL_QUERY" if is_query else "RETRIEVAL_DOCUMENT"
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

    def __init__(self, model: str) -> None:
        s = get_settings()
        self.model_name = model
        self._key = s.jina_api_key.get_secret_value() if s.jina_api_key else ""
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
        if r.status_code in (402, 403):
            raise QuotaExhaustedError(f"{self.model_name}: Jina token balance used up")
        if r.status_code == 429:
            raise _RateLimited(float(r.headers.get("retry-after", 20)))
        r.raise_for_status()
        data = sorted(r.json()["data"], key=lambda d: d["index"])
        return [d["embedding"] for d in data]


def chain() -> list[str]:
    return [m.strip() for m in get_settings().embed_chain.split(",") if m.strip()]


_cache: dict[str, Embedder] = {}
_override: Embedder | None = None


def get_embedder(model: str | None = None) -> Embedder:
    if _override is not None:
        return _override
    model = model or chain()[0]
    if model not in _cache:
        spec = REGISTRY.get(model)
        if spec is None:
            raise ValueError(f"Unknown embedding model {model!r}")
        _cache[model] = GeminiEmbedder(model) if spec.provider == "gemini" else JinaEmbedder(model)
    return _cache[model]


def set_embedder(e: Embedder | None) -> None:
    """Tests: force one embedder for every model name."""
    global _override
    _override = e
