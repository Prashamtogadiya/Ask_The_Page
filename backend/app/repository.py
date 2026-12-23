"""Data access for pages and chunks. PgRepository talks to Postgres; InMemoryRepository is for tests."""

import datetime as dt
import math
import uuid
from dataclasses import dataclass, field
from typing import Protocol

import numpy as np
from psycopg.types.json import Jsonb

from app.db import get_pool
from app.ingestion.chunk import Chunk


@dataclass
class PageRecord:
    id: str
    url: str
    title: str
    content_hash: str
    source_type: str
    markdown: str
    n_tokens: int
    n_chunks: int
    strategy: str
    metadata: dict = field(default_factory=dict)
    embed_model: str | None = None


@dataclass
class UsageRow:
    model: str
    texts: int
    tokens: int
    exhausted: bool


@dataclass
class ChunkRecord:
    chunk_no: int
    heading_path: str
    content: str
    token_count: int
    score: float | None = None  # cosine similarity when it came from vector search


class Repository(Protocol):
    async def get_page_by_hash(self, content_hash: str) -> PageRecord | None: ...
    async def get_page(self, page_id: str) -> PageRecord | None: ...
    async def insert_page(
        self, page: PageRecord, chunks: list[Chunk], vectors: list[list[float]] | None, embed: tuple[str, int] | None
    ) -> PageRecord: ...
    async def all_chunks(self, page_id: str) -> list[ChunkRecord]: ...
    async def first_chunk(self, page_id: str) -> ChunkRecord | None: ...
    async def vector_search(self, page_id: str, query_vec: list[float], k: int) -> list[ChunkRecord]: ...
    async def get_usage(self, day: dt.date) -> dict[str, UsageRow]: ...
    async def add_usage(self, day: dt.date, model: str, texts: int, tokens: int) -> None: ...
    async def mark_exhausted(self, day: dt.date, model: str) -> None: ...
    async def delete_page(self, page_id: str) -> bool: ...
    async def get_cached_answer(self, key: str, max_age_days: int) -> dict | None: ...
    async def put_cached_answer(self, key: str, page_id: str, answer: dict) -> None: ...


# Everything except `markdown` (up to ~1 MB): pages are read several times per question.
_PAGE_COLS = (
    "id, url, title, content_hash, source_type, metadata, n_tokens, n_chunks, strategy, embed_model, "
    "''::text AS markdown"
)


def _page(row: dict) -> PageRecord:
    return PageRecord(
        id=str(row["id"]),
        url=row["url"],
        title=row["title"],
        content_hash=row["content_hash"],
        source_type=row["source_type"],
        markdown=row["markdown"],
        n_tokens=row["n_tokens"],
        n_chunks=row["n_chunks"],
        strategy=row["strategy"],
        metadata=row["metadata"] or {},
        embed_model=row["embed_model"],
    )


def _vec(v: list[float]) -> np.ndarray:
    return np.asarray(v, dtype=np.float32)


def _valid_uuid(s: str) -> bool:
    try:
        uuid.UUID(s)
        return True
    except ValueError:
        return False


class PgRepository:
    async def get_page_by_hash(self, content_hash: str) -> PageRecord | None:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    f"UPDATE pages SET last_used_at = now() WHERE content_hash = %s RETURNING {_PAGE_COLS}",
                    (content_hash,),
                )
            ).fetchone()
        return _page(row) if row else None

    async def get_page(self, page_id: str) -> PageRecord | None:
        if not _valid_uuid(page_id):
            return None
        async with get_pool().connection() as conn:
            row = await (await conn.execute(f"SELECT {_PAGE_COLS} FROM pages WHERE id = %s", (page_id,))).fetchone()
        return _page(row) if row else None

    async def insert_page(self, page, chunks, vectors, embed):
        async with get_pool().connection() as conn, conn.transaction():
            row = await (
                await conn.execute(
                    """INSERT INTO pages (url, title, content_hash, source_type, markdown, metadata,
                                          n_tokens, n_chunks, strategy, embed_model, embed_dim)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                       ON CONFLICT (content_hash) DO NOTHING RETURNING *""",
                    (
                        page.url,
                        page.title,
                        page.content_hash,
                        page.source_type,
                        page.markdown,
                        Jsonb(page.metadata),
                        page.n_tokens,
                        len(chunks),
                        page.strategy,
                        embed[0] if embed else None,
                        embed[1] if embed else None,
                    ),
                )
            ).fetchone()
            if row is None:  # a concurrent request inserted the same content first
                existing = await (
                    await conn.execute("SELECT * FROM pages WHERE content_hash = %s", (page.content_hash,))
                ).fetchone()
                return _page(existing)
            async with conn.cursor() as cur:
                await cur.executemany(
                    """INSERT INTO chunks (page_id, chunk_no, heading_path, content, token_count, embedding)
                       VALUES (%s,%s,%s,%s,%s,%s)""",
                    [
                        (
                            row["id"],
                            c.chunk_no,
                            c.heading_path,
                            c.content,
                            c.token_count,
                            _vec(vectors[i]) if vectors and vectors[i] is not None else None,
                        )
                        for i, c in enumerate(chunks)
                    ],
                )
        return _page(row)

    async def all_chunks(self, page_id: str) -> list[ChunkRecord]:
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    "SELECT chunk_no, heading_path, content, token_count FROM chunks "
                    "WHERE page_id = %s ORDER BY chunk_no",
                    (page_id,),
                )
            ).fetchall()
        return [ChunkRecord(**r) for r in rows]

    async def first_chunk(self, page_id: str) -> ChunkRecord | None:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT chunk_no, heading_path, content, token_count FROM chunks "
                    "WHERE page_id = %s ORDER BY chunk_no LIMIT 1",
                    (page_id,),
                )
            ).fetchone()
        return ChunkRecord(**row) if row else None

    async def vector_search(self, page_id: str, query_vec: list[float], k: int) -> list[ChunkRecord]:
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    """SELECT chunk_no, heading_path, content, token_count,
                              1 - (embedding <=> %(q)s) AS score
                       FROM chunks
                       WHERE page_id = %(p)s AND embedding IS NOT NULL AND NOT flagged
                       ORDER BY embedding <=> %(q)s
                       LIMIT %(k)s""",
                    {"q": _vec(query_vec), "p": page_id, "k": k},
                )
            ).fetchall()
        return [ChunkRecord(**r) for r in rows]

    async def delete_page(self, page_id: str) -> bool:
        if not _valid_uuid(page_id):
            return False
        async with get_pool().connection() as conn:
            row = await (await conn.execute("DELETE FROM pages WHERE id = %s RETURNING id", (page_id,))).fetchone()
        return row is not None  # chunks and cached answers go with it (ON DELETE CASCADE)

    async def get_cached_answer(self, key: str, max_age_days: int) -> dict | None:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "UPDATE answer_cache SET hits = hits + 1, last_hit_at = now() "
                    "WHERE key = %s AND created_at > now() - make_interval(days => %s) RETURNING answer",
                    (key, max_age_days),
                )
            ).fetchone()
        return row["answer"] if row else None

    async def put_cached_answer(self, key: str, page_id: str, answer: dict) -> None:
        async with get_pool().connection() as conn:
            await conn.execute(
                "INSERT INTO answer_cache (key, page_id, answer) VALUES (%s, %s, %s) "
                "ON CONFLICT (key) DO UPDATE SET answer = EXCLUDED.answer, created_at = now(), hits = 0",
                (key, page_id, Jsonb(answer)),
            )

    async def get_usage(self, day: dt.date) -> dict[str, UsageRow]:
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute("SELECT model, texts, tokens, exhausted FROM embed_usage WHERE day = %s", (day,))
            ).fetchall()
        return {r["model"]: UsageRow(**r) for r in rows}

    async def add_usage(self, day: dt.date, model: str, texts: int, tokens: int) -> None:
        async with get_pool().connection() as conn:
            await conn.execute(
                """INSERT INTO embed_usage (day, model, texts, tokens) VALUES (%s,%s,%s,%s)
                   ON CONFLICT (day, model) DO UPDATE
                   SET texts = embed_usage.texts + EXCLUDED.texts, tokens = embed_usage.tokens + EXCLUDED.tokens""",
                (day, model, texts, tokens),
            )

    async def mark_exhausted(self, day: dt.date, model: str) -> None:
        async with get_pool().connection() as conn:
            await conn.execute(
                """INSERT INTO embed_usage (day, model, exhausted) VALUES (%s,%s,true)
                   ON CONFLICT (day, model) DO UPDATE SET exhausted = true""",
                (day, model),
            )


class InMemoryRepository:
    """Same behaviour as PgRepository, in memory — for tests and offline evals."""

    def __init__(self) -> None:
        self.pages: dict[str, PageRecord] = {}
        self.chunks: dict[str, list[tuple[Chunk, list[float] | None]]] = {}
        self.usage: dict[tuple[dt.date, str], UsageRow] = {}

    async def get_page_by_hash(self, content_hash):
        return next((p for p in self.pages.values() if p.content_hash == content_hash), None)

    async def get_page(self, page_id):
        return self.pages.get(page_id)

    async def insert_page(self, page, chunks, vectors, embed):
        if existing := await self.get_page_by_hash(page.content_hash):
            return existing
        page.id, page.n_chunks = str(uuid.uuid4()), len(chunks)
        page.embed_model = embed[0] if embed else None
        self.pages[page.id] = page
        self.chunks[page.id] = [(c, vectors[i] if vectors else None) for i, c in enumerate(chunks)]
        return page

    async def all_chunks(self, page_id):
        return [ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count) for c, _ in self.chunks[page_id]]

    async def first_chunk(self, page_id):
        chunks = await self.all_chunks(page_id)
        return chunks[0] if chunks else None

    async def vector_search(self, page_id, query_vec, k):
        def cos(a, b):
            return sum(x * y for x, y in zip(a, b, strict=True)) / (
                math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
            )

        scored = [
            ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count, cos(query_vec, v))
            for c, v in self.chunks[page_id]
            if v is not None
        ]
        return sorted(scored, key=lambda r: r.score, reverse=True)[:k]

    async def delete_page(self, page_id):
        self.chunks.pop(page_id, None)
        self.cache = {k: v for k, v in getattr(self, "cache", {}).items() if v[0] != page_id}
        return self.pages.pop(page_id, None) is not None

    async def get_cached_answer(self, key, max_age_days):
        hit = getattr(self, "cache", {}).get(key)
        if not hit or (dt.datetime.now(dt.UTC) - hit[2]).days >= max_age_days:
            return None
        return hit[1]

    async def put_cached_answer(self, key, page_id, answer):
        self.cache = getattr(self, "cache", {})
        self.cache[key] = (page_id, answer, dt.datetime.now(dt.UTC))

    async def get_usage(self, day):
        return {m: u for (d, m), u in self.usage.items() if d == day}

    async def add_usage(self, day, model, texts, tokens):
        u = self.usage.setdefault((day, model), UsageRow(model, 0, 0, False))
        u.texts, u.tokens = u.texts + texts, u.tokens + tokens

    async def mark_exhausted(self, day, model):
        self.usage.setdefault((day, model), UsageRow(model, 0, 0, False)).exhausted = True


_repo: Repository | None = None


def get_repository() -> Repository:
    global _repo
    if _repo is None:
        _repo = PgRepository()
    return _repo


def set_repository(r: Repository | None) -> None:
    global _repo
    _repo = r
