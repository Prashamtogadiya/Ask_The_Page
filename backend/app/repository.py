"""Data access for pages and chunks. PgRepository talks to Postgres; InMemoryRepository is for tests.

Every page belongs to an owner (app.principal): each query is filtered by `current_owner()`, so one user can never
read, find or delete another user's page, its chunks or its cached answers (a self-hosted backend: owner "local").
"""

import datetime as dt
import math
import time
import uuid
from dataclasses import dataclass, field
from typing import Protocol

import numpy as np
from psycopg.types.json import Jsonb

from app.db import get_pool
from app.ingestion.chunk import Chunk
from app.principal import current_owner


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
    owner_id: str = "local"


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
    async def count_free_question(self, day: dt.date, subject: str, limit: int) -> bool: ...
    async def free_questions(self, day: dt.date, subjects: list[str]) -> dict[str, int]: ...
    async def refund_free_question(self, day: dt.date, subject: str) -> None: ...
    async def upsert_user(self, user_id: str, terms_version: str) -> None: ...
    async def delete_owner_data(self, owner: str) -> dict[str, int]: ...
    async def acquire_lease(self, name: str, holder: str, ttl_s: float) -> bool: ...
    async def renew_lease(self, name: str, holder: str, ttl_s: float) -> bool: ...
    async def release_lease(self, name: str, holder: str) -> None: ...
    async def count_request(self, key: str, limit: int) -> tuple[bool, float]: ...


# Everything except `markdown` (up to ~1 MB): pages are read several times per question.
_PAGE_COLS = (
    "id, url, title, content_hash, source_type, metadata, n_tokens, n_chunks, strategy, embed_model, owner_id, "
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
        owner_id=row["owner_id"],
    )


# a chunk's page must belong to the current owner (defense in depth: page ids are also checked on every request)
_OWNED = "EXISTS (SELECT 1 FROM pages WHERE pages.id = chunks.page_id AND pages.owner_id = %s)"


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
                    f"UPDATE pages SET last_used_at = now() WHERE owner_id = %s AND content_hash = %s "
                    f"RETURNING {_PAGE_COLS}",
                    (current_owner(), content_hash),
                )
            ).fetchone()
        return _page(row) if row else None

    async def get_page(self, page_id: str) -> PageRecord | None:
        if not _valid_uuid(page_id):
            return None
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    f"SELECT {_PAGE_COLS} FROM pages WHERE id = %s AND owner_id = %s", (page_id, current_owner())
                )
            ).fetchone()
        return _page(row) if row else None

    async def insert_page(self, page, chunks, vectors, embed):
        async with get_pool().connection() as conn, conn.transaction():
            row = await (
                await conn.execute(
                    """INSERT INTO pages (url, title, content_hash, source_type, markdown, metadata,
                                          n_tokens, n_chunks, strategy, embed_model, embed_dim, owner_id)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                       ON CONFLICT (owner_id, content_hash) DO NOTHING RETURNING *""",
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
                        current_owner(),
                    ),
                )
            ).fetchone()
            if row is None:  # a concurrent request inserted the same content first
                existing = await (
                    await conn.execute(
                        "SELECT * FROM pages WHERE owner_id = %s AND content_hash = %s",
                        (current_owner(), page.content_hash),
                    )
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
                    f"WHERE page_id = %s AND {_OWNED} ORDER BY chunk_no",
                    (page_id, current_owner()),
                )
            ).fetchall()
        return [ChunkRecord(**r) for r in rows]

    async def first_chunk(self, page_id: str) -> ChunkRecord | None:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT chunk_no, heading_path, content, token_count FROM chunks "
                    f"WHERE page_id = %s AND {_OWNED} ORDER BY chunk_no LIMIT 1",
                    (page_id, current_owner()),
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
                         AND EXISTS (SELECT 1 FROM pages WHERE pages.id = %(p)s AND pages.owner_id = %(o)s)
                       ORDER BY embedding <=> %(q)s
                       LIMIT %(k)s""",
                    {"q": _vec(query_vec), "p": page_id, "k": k, "o": current_owner()},
                )
            ).fetchall()
        return [ChunkRecord(**r) for r in rows]

    async def delete_page(self, page_id: str) -> bool:
        if not _valid_uuid(page_id):
            return False
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "DELETE FROM pages WHERE id = %s AND owner_id = %s RETURNING id", (page_id, current_owner())
                )
            ).fetchone()
        return row is not None  # chunks and cached answers go with it (ON DELETE CASCADE)

    async def get_cached_answer(self, key: str, max_age_days: int) -> dict | None:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "UPDATE answer_cache SET hits = hits + 1, last_hit_at = now() "
                    "WHERE key = %s AND created_at > now() - make_interval(days => %s) "
                    "AND page_id IN (SELECT id FROM pages WHERE owner_id = %s) RETURNING answer",
                    (key, max_age_days, current_owner()),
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

    async def count_free_question(self, day: dt.date, subject: str, limit: int) -> bool:
        """Add one question to `subject`'s count for the day if it stays within `limit`; False (nothing counted)
        when the limit is reached. One atomic statement, so concurrent requests can't both take the last one."""
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    """INSERT INTO free_usage (day, subject, questions) VALUES (%s, %s, 1)
                       ON CONFLICT (day, subject) DO UPDATE SET questions = free_usage.questions + 1
                       WHERE free_usage.questions < %s
                       RETURNING questions""",
                    (day, subject, limit),
                )
            ).fetchone()
        return row is not None and row["questions"] <= limit

    async def free_questions(self, day: dt.date, subjects: list[str]) -> dict[str, int]:
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    "SELECT subject, questions FROM free_usage WHERE day = %s AND subject = ANY(%s)", (day, subjects)
                )
            ).fetchall()
        return {r["subject"]: r["questions"] for r in rows}

    async def refund_free_question(self, day: dt.date, subject: str) -> None:
        async with get_pool().connection() as conn:
            await conn.execute(
                "UPDATE free_usage SET questions = greatest(questions - 1, 0) WHERE day = %s AND subject = %s",
                (day, subject),
            )

    async def upsert_user(self, user_id: str, terms_version: str) -> None:
        async with get_pool().connection() as conn:
            await conn.execute(
                """INSERT INTO users (id, terms_version) VALUES (%s, %s)
                   ON CONFLICT (id) DO UPDATE SET last_seen_at = now(),
                     terms_version = EXCLUDED.terms_version,
                     terms_accepted_at = CASE WHEN users.terms_version = EXCLUDED.terms_version
                                              THEN users.terms_accepted_at ELSE now() END""",
                (user_id, terms_version),
            )

    async def acquire_lease(self, name: str, holder: str, ttl_s: float) -> bool:
        """Take `name` if it's free or expired (or already ours). One statement: two instances can't both win."""
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    """INSERT INTO leases (name, holder, expires_at) VALUES (%s, %s, now() + make_interval(secs => %s))
                       ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
                       WHERE leases.expires_at < now() OR leases.holder = EXCLUDED.holder
                       RETURNING holder""",
                    (name, holder, ttl_s),
                )
            ).fetchone()
        return row is not None

    async def renew_lease(self, name: str, holder: str, ttl_s: float) -> bool:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "UPDATE leases SET expires_at = now() + make_interval(secs => %s) "
                    "WHERE name = %s AND holder = %s RETURNING 1",
                    (ttl_s, name, holder),
                )
            ).fetchone()
        return row is not None

    async def release_lease(self, name: str, holder: str) -> None:
        async with get_pool().connection() as conn:
            await conn.execute("DELETE FROM leases WHERE name = %s AND holder = %s", (name, holder))

    async def count_request(self, key: str, limit: int) -> tuple[bool, float]:
        """One more request in this minute for `key`: (allowed, seconds until the next minute). Shared by every
        instance, unlike an in-memory window."""
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    """INSERT INTO rate_windows (key, window_start, count) VALUES (%s, date_trunc('minute', now()), 1)
                       ON CONFLICT (key, window_start) DO UPDATE SET count = rate_windows.count + 1
                       RETURNING count,
                         extract(epoch FROM date_trunc('minute', now()) + interval '1 minute' - now()) AS wait""",
                    (key,),
                )
            ).fetchone()
        return row["count"] <= limit, float(row["wait"])

    async def delete_owner_data(self, owner: str) -> dict[str, int]:
        """Everything kept about one user: pages (their chunks and cached answers cascade), conversations
        (checkpoints of threads "<owner>/…"), usage counts and the account row."""
        prefix = f"{owner}/"
        async with get_pool().connection() as conn, conn.transaction():
            pages = await (
                await conn.execute("DELETE FROM pages WHERE owner_id = %s RETURNING id", (owner,))
            ).fetchall()
            threads = 0
            for table in ("checkpoint_writes", "checkpoint_blobs", "checkpoints"):
                cur = await conn.execute(
                    f"DELETE FROM {table} WHERE left(thread_id, length(%s)) = %s",  # noqa: S608 (fixed table names)
                    (prefix, prefix),
                )
                if table == "checkpoints":
                    threads = cur.rowcount
            await conn.execute("DELETE FROM free_usage WHERE subject IN (%s, %s)", (f"q:{owner}", f"p:{owner}"))
            await conn.execute("DELETE FROM users WHERE id = %s", (owner,))
        return {"pages": len(pages), "checkpoints": threads}


class InMemoryRepository:
    """Same behaviour as PgRepository, in memory — for tests and offline evals."""

    def __init__(self) -> None:
        self.pages: dict[str, PageRecord] = {}
        self.chunks: dict[str, list[tuple[Chunk, list[float] | None]]] = {}
        self.usage: dict[tuple[dt.date, str], UsageRow] = {}
        self.free: dict[tuple[dt.date, str], int] = {}

    def _mine(self, page_id) -> bool:
        p = self.pages.get(page_id)
        return p is not None and p.owner_id == current_owner()

    async def get_page_by_hash(self, content_hash):
        owner = current_owner()
        return next((p for p in self.pages.values() if p.content_hash == content_hash and p.owner_id == owner), None)

    async def get_page(self, page_id):
        return self.pages.get(page_id) if self._mine(page_id) else None

    async def insert_page(self, page, chunks, vectors, embed):
        if existing := await self.get_page_by_hash(page.content_hash):
            return existing
        page.id, page.n_chunks, page.owner_id = str(uuid.uuid4()), len(chunks), current_owner()
        page.embed_model = embed[0] if embed else None
        self.pages[page.id] = page
        self.chunks[page.id] = [(c, vectors[i] if vectors else None) for i, c in enumerate(chunks)]
        return page

    async def all_chunks(self, page_id):
        if not self._mine(page_id):
            return []
        return [ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count) for c, _ in self.chunks[page_id]]

    async def first_chunk(self, page_id):
        chunks = await self.all_chunks(page_id)
        return chunks[0] if chunks else None

    async def vector_search(self, page_id, query_vec, k):
        def cos(a, b):
            return sum(x * y for x, y in zip(a, b, strict=True)) / (
                math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
            )

        if not self._mine(page_id):
            return []
        scored = [
            ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count, cos(query_vec, v))
            for c, v in self.chunks[page_id]
            if v is not None
        ]
        return sorted(scored, key=lambda r: r.score, reverse=True)[:k]

    async def delete_page(self, page_id):
        if not self._mine(page_id):
            return False
        self.chunks.pop(page_id, None)
        self.cache = {k: v for k, v in getattr(self, "cache", {}).items() if v[0] != page_id}
        return self.pages.pop(page_id, None) is not None

    async def get_cached_answer(self, key, max_age_days):
        hit = getattr(self, "cache", {}).get(key)
        if not hit or (dt.datetime.now(dt.UTC) - hit[2]).days >= max_age_days or not self._mine(hit[0]):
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

    async def count_free_question(self, day, subject, limit):
        n = self.free.get((day, subject), 0)
        if n >= limit:
            return False
        self.free[(day, subject)] = n + 1
        return True

    async def free_questions(self, day, subjects):
        return {s: self.free[(day, s)] for s in subjects if (day, s) in self.free}

    async def refund_free_question(self, day, subject):
        if self.free.get((day, subject), 0) > 0:
            self.free[(day, subject)] -= 1

    async def upsert_user(self, user_id, terms_version):
        self.users = getattr(self, "users", {})
        self.users[user_id] = terms_version

    async def acquire_lease(self, name, holder, ttl_s):
        self.leases = getattr(self, "leases", {})
        now = time.monotonic()
        current = self.leases.get(name)
        if current and current[1] > now and current[0] != holder:
            return False
        self.leases[name] = (holder, now + ttl_s)
        return True

    async def renew_lease(self, name, holder, ttl_s):
        current = getattr(self, "leases", {}).get(name)
        if not current or current[0] != holder:
            return False
        self.leases[name] = (holder, time.monotonic() + ttl_s)
        return True

    async def release_lease(self, name, holder):
        leases = getattr(self, "leases", {})
        if leases.get(name, ("",))[0] == holder:
            del leases[name]

    async def count_request(self, key, limit):
        self.windows = getattr(self, "windows", {})
        minute = int(time.time() // 60)
        n = self.windows.get((key, minute), 0) + 1
        self.windows[(key, minute)] = n
        return n <= limit, 60 - time.time() % 60

    async def delete_owner_data(self, owner):
        mine = [pid for pid, p in self.pages.items() if p.owner_id == owner]
        for pid in mine:
            self.pages.pop(pid, None)
            self.chunks.pop(pid, None)
        self.cache = {k: v for k, v in getattr(self, "cache", {}).items() if v[0] not in mine}
        self.free = {k: v for k, v in self.free.items() if k[1] not in (f"q:{owner}", f"p:{owner}")}
        getattr(self, "users", {}).pop(owner, None)
        return {"pages": len(mine), "checkpoints": 0}


_repo: Repository | None = None


def get_repository() -> Repository:
    global _repo
    if _repo is None:
        _repo = PgRepository()
    return _repo


def set_repository(r: Repository | None) -> None:
    global _repo
    _repo = r
