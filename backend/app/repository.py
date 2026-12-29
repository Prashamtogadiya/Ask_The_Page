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
    meta: dict | None = None  # code chunks: path, start_line, end_line, language, scope, defines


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
    # chat threads (Phase C): each message of a conversation page, for exact questions
    async def insert_chat_messages(self, page_id: str, messages: list) -> None: ...
    async def chat_messages(
        self,
        page_id: str,
        *,
        senders: list[str] | None = None,
        since: dt.datetime | None = None,
        until: dt.datetime | None = None,
        contains: str | None = None,
        limit: int = 200,
        newest: bool = False,
    ) -> list[dict]: ...
    async def chat_stats(self, page_id: str) -> list[dict]: ...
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
    # repositories (§25.2): all scoped to the current owner
    async def create_repo(self, host: str, path: str, ref: str, commit: str, files: list) -> str: ...
    async def get_repo(self, repo_id: str) -> dict | None: ...
    async def find_repo(self, host: str, path: str, commit: str) -> dict | None: ...
    async def latest_ready_repo(self, host: str, path: str, exclude_id: str) -> dict | None: ...
    async def repo_files(self, repo_id: str) -> list[dict]: ...
    async def read_repo_file(self, repo_id: str, path: str) -> dict | None: ...
    async def finish_repo(self, repo_id: str, status: str, page_id: str | None, stats: dict) -> None: ...
    async def insert_symbols(self, repo_id: str, symbols: list) -> None: ...
    async def find_symbols(self, repo_id: str, name: str, limit: int = 10) -> list[dict]: ...
    async def find_symbols_by_key(self, repo_id: str, keys: list[str], limit: int = 10) -> list[dict]: ...
    async def chunk_vectors(self, page_id: str) -> dict[str, list[float]]: ...
    async def page_text(self, page_id: str) -> str: ...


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


def _floats(v) -> list[float]:
    if hasattr(v, "to_list"):
        return [float(x) for x in v.to_list()]
    return [float(x) for x in np.asarray(v).tolist()]


def _vec(v: list[float]) -> np.ndarray:
    return np.asarray(v, dtype=np.float32)


def _valid_uuid(s: str) -> bool:
    try:
        uuid.UUID(s)
        return True
    except ValueError:
        return False


def _repo_row(row: dict) -> dict:
    return {
        "id": str(row["id"]),
        "owner_id": row["owner_id"],
        "host": row["host"],
        "path": row["path"],
        "ref": row["ref"],
        "commit_sha": row["commit_sha"],
        "page_id": str(row["page_id"]) if row["page_id"] else None,
        "status": row["status"],
        "stats": row["stats"] or {},
    }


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
                    """INSERT INTO chunks (page_id, chunk_no, heading_path, content, token_count, embedding, meta)
                       VALUES (%s,%s,%s,%s,%s,%s,%s)""",
                    [
                        (
                            row["id"],
                            c.chunk_no,
                            c.heading_path,
                            c.content,
                            c.token_count,
                            _vec(vectors[i]) if vectors and vectors[i] is not None else None,
                            Jsonb(c.meta) if c.meta else None,
                        )
                        for i, c in enumerate(chunks)
                    ],
                )
        return _page(row)

    async def all_chunks(self, page_id: str) -> list[ChunkRecord]:
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    "SELECT chunk_no, heading_path, content, token_count, meta FROM chunks "
                    f"WHERE page_id = %s AND {_OWNED} ORDER BY chunk_no",
                    (page_id, current_owner()),
                )
            ).fetchall()
        return [ChunkRecord(**r) for r in rows]

    async def first_chunk(self, page_id: str) -> ChunkRecord | None:
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT chunk_no, heading_path, content, token_count, meta FROM chunks "
                    f"WHERE page_id = %s AND {_OWNED} ORDER BY chunk_no LIMIT 1",
                    (page_id, current_owner()),
                )
            ).fetchone()
        return ChunkRecord(**row) if row else None

    async def vector_search(self, page_id: str, query_vec: list[float], k: int) -> list[ChunkRecord]:
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    """SELECT chunk_no, heading_path, content, token_count, meta,
                              1 - (embedding <=> %(q)s) AS score
                       FROM chunks
                       WHERE page_id = %(p)s AND embedding IS NOT NULL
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

    # ---------------------------------------------------------------- chat threads (Phase C)
    async def insert_chat_messages(self, page_id, messages):
        rows = [
            (
                page_id, m.no, m.id, m.sender, m.sender.casefold(), m.from_me, m.time, m.time_text, m.text,
                m.reply_sender, m.reply_text, m.mentions, m.attachments, m.chunk_no,
            )
            for m in messages
        ]  # fmt: skip
        async with get_pool().connection() as conn, conn.transaction():
            if not await (
                await conn.execute("SELECT 1 FROM pages WHERE id = %s AND owner_id = %s", (page_id, current_owner()))
            ).fetchone():
                raise PermissionError("not this user's page")
            async with conn.cursor() as cur:
                await cur.executemany(
                    """INSERT INTO chat_messages (page_id, msg_no, msg_id, sender, sender_key, from_me, sent_at,
                           time_text, body, reply_to_sender, reply_to_text, mentions, attachments, chunk_no)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                    rows,
                )

    async def chat_messages(
        self, page_id, *, senders=None, since=None, until=None, contains=None, limit=200, newest=False
    ):
        where = ["m.page_id = %(p)s", "pg.owner_id = %(o)s"]
        args: dict = {"p": page_id, "o": current_owner(), "lim": max(1, min(limit, 5000))}
        if senders:
            where.append("m.sender_key = ANY(%(s)s)")
            args["s"] = [x.casefold() for x in senders]
        if since:
            where.append("m.sent_at >= %(since)s")
            args["since"] = since
        if until:
            where.append("m.sent_at < %(until)s")
            args["until"] = until
        if contains:
            where.append("m.body ILIKE %(q)s")
            args["q"] = "%" + contains.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        order = "DESC" if newest else "ASC"
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    f"""SELECT m.msg_no, m.msg_id, m.sender, m.from_me, m.sent_at, m.time_text, m.body,
                               m.reply_to_sender, m.reply_to_text, m.mentions, m.attachments, m.chunk_no
                          FROM chat_messages m JOIN pages pg ON pg.id = m.page_id
                         WHERE {" AND ".join(where)}
                         ORDER BY m.msg_no {order} LIMIT %(lim)s""",  # noqa: S608 (fixed fragments only)
                    args,
                )
            ).fetchall()
        return [_chat_row(r) for r in rows]

    async def chat_stats(self, page_id):
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    """SELECT m.sender, count(*) AS messages, min(m.sent_at) AS first, max(m.sent_at) AS last,
                              bool_or(m.from_me) AS from_me
                         FROM chat_messages m JOIN pages pg ON pg.id = m.page_id
                        WHERE m.page_id = %s AND pg.owner_id = %s
                        GROUP BY m.sender ORDER BY messages DESC, min(m.msg_no)""",
                    (page_id, current_owner()),
                )
            ).fetchall()
        return [{**r, "first": _iso(r["first"]), "last": _iso(r["last"])} for r in rows]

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
            await conn.execute("DELETE FROM repos WHERE owner_id = %s", (owner,))  # also ones that never got a page
            await conn.execute("DELETE FROM users WHERE id = %s", (owner,))
        return {"pages": len(pages), "checkpoints": threads}

    # ---------------------------------------------------------------- repositories (§25.2)
    async def create_repo(self, host, path, ref, commit, files):
        import hashlib

        async with get_pool().connection() as conn, conn.transaction():
            row = await (
                await conn.execute(
                    "INSERT INTO repos (owner_id, host, path, ref, commit_sha) VALUES (%s,%s,%s,%s,%s) RETURNING id",
                    (current_owner(), host, path, ref, commit),
                )
            ).fetchone()
            async with conn.cursor() as cur:
                await cur.executemany(
                    "INSERT INTO repo_files (repo_id, path, kind, language, blob_hash, content, lines) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                    [
                        (
                            row["id"],
                            f.path,
                            f.kind,
                            f.language,
                            hashlib.sha256(f.text.encode()).hexdigest(),
                            f.text,
                            len(f.text.splitlines()),
                        )
                        for f in files
                    ],
                )
        return str(row["id"])

    async def get_repo(self, repo_id):
        if not _valid_uuid(repo_id):
            return None
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute("SELECT * FROM repos WHERE id = %s AND owner_id = %s", (repo_id, current_owner()))
            ).fetchone()
        return _repo_row(row) if row else None

    async def find_repo(self, host, path, commit):
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT * FROM repos WHERE owner_id = %s AND host = %s AND path = %s AND commit_sha = %s "
                    "AND status IN ('indexing', 'ready') ORDER BY created_at DESC LIMIT 1",
                    (current_owner(), host, path, commit),
                )
            ).fetchone()
        return _repo_row(row) if row else None

    async def latest_ready_repo(self, host, path, exclude_id):
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT * FROM repos WHERE owner_id = %s AND host = %s AND path = %s AND status = 'ready' "
                    "AND id <> %s ORDER BY created_at DESC LIMIT 1",
                    (current_owner(), host, path, exclude_id),
                )
            ).fetchone()
        return _repo_row(row) if row else None

    async def repo_files(self, repo_id):
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    "SELECT f.path, f.kind, f.language, f.blob_hash, f.content, f.lines FROM repo_files f "
                    "JOIN repos r ON r.id = f.repo_id WHERE f.repo_id = %s AND r.owner_id = %s ORDER BY f.path",
                    (repo_id, current_owner()),
                )
            ).fetchall()
        return [dict(r) for r in rows]

    async def read_repo_file(self, repo_id, path):
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT f.path, f.kind, f.language, f.content, f.lines FROM repo_files f "
                    "JOIN repos r ON r.id = f.repo_id WHERE f.repo_id = %s AND r.owner_id = %s AND f.path = %s",
                    (repo_id, current_owner(), path),
                )
            ).fetchone()
        return dict(row) if row else None

    async def finish_repo(self, repo_id, status, page_id, stats):
        async with get_pool().connection() as conn:
            await conn.execute(
                "UPDATE repos SET status = %s, page_id = %s, stats = %s, updated_at = now() "
                "WHERE id = %s AND owner_id = %s",
                (status, page_id, Jsonb(stats), repo_id, current_owner()),
            )

    async def insert_symbols(self, repo_id, symbols):
        async with get_pool().connection() as conn, conn.cursor() as cur:
            await cur.executemany(
                "INSERT INTO symbols (repo_id, name, qualified, kind, path, start_line, end_line, signature) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s)",
                [
                    (repo_id, s.name, s.qualified, s.kind, s.path, s.start_line, s.end_line, s.signature)
                    for s in symbols
                ],
            )

    async def find_symbols(self, repo_id, name, limit=10):
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    """SELECT s.name, s.qualified, s.kind, s.path, s.start_line, s.end_line, s.signature
                       FROM symbols s JOIN repos r ON r.id = s.repo_id
                       WHERE s.repo_id = %s AND r.owner_id = %s
                         AND (lower(s.name) = lower(%s) OR lower(s.qualified) = lower(%s))
                       ORDER BY length(s.qualified), s.path LIMIT %s""",
                    (repo_id, current_owner(), name, name, limit),
                )
            ).fetchall()
        return [dict(r) for r in rows]

    async def page_text(self, page_id):
        """The page's stored text (a repository's: its repo map), which get_page leaves out for speed."""
        if not _valid_uuid(page_id):
            return ""
        async with get_pool().connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT markdown FROM pages WHERE id = %s AND owner_id = %s", (page_id, current_owner())
                )
            ).fetchone()
        return row["markdown"] if row else ""

    async def find_symbols_by_key(self, repo_id, keys, limit=10):
        """Symbols whose name, lowercased without underscores, is one of `keys` ("uploaddocuments" finds
        uploadDocuments and upload_documents)."""
        if not keys:
            return []
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    """SELECT s.name, s.qualified, s.kind, s.path, s.start_line, s.end_line, s.signature
                       FROM symbols s JOIN repos r ON r.id = s.repo_id
                       WHERE s.repo_id = %s AND r.owner_id = %s AND lower(replace(s.name, '_', '')) = ANY(%s)
                       ORDER BY length(s.qualified), s.path LIMIT %s""",
                    (repo_id, current_owner(), keys, limit),
                )
            ).fetchall()
        return [dict(r) for r in rows]

    async def chunk_vectors(self, page_id):
        """Embeddings of a page's chunks by their vector key (code chunks: the embedded text without line
        numbers), so a new commit reuses them for unchanged code."""
        async with get_pool().connection() as conn:
            rows = await (
                await conn.execute(
                    "SELECT meta->>'vkey' AS vkey, embedding FROM chunks WHERE page_id = %s AND embedding IS NOT NULL "
                    f"AND meta ? 'vkey' AND {_OWNED}",
                    (page_id, current_owner()),
                )
            ).fetchall()
        # pgvector hands back its own Vector type (or a numpy array): plain floats either way
        return {r["vkey"]: _floats(r["embedding"]) for r in rows}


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
        return [
            ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count, None, c.meta)
            for c, _ in self.chunks[page_id]
        ]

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
            ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count, cos(query_vec, v), c.meta)
            for c, v in self.chunks[page_id]
            if v is not None
        ]
        return sorted(scored, key=lambda r: r.score, reverse=True)[:k]

    async def delete_page(self, page_id):
        if not self._mine(page_id):
            return False
        self.chunks.pop(page_id, None)
        self._chats().pop(page_id, None)
        self.cache = {k: v for k, v in getattr(self, "cache", {}).items() if v[0] != page_id}
        return self.pages.pop(page_id, None) is not None

    # ---------------------------------------------------------------- chat threads (Phase C)
    def _chats(self) -> dict[str, list]:
        if not hasattr(self, "chat_rows"):
            self.chat_rows: dict[str, list] = {}
        return self.chat_rows

    async def insert_chat_messages(self, page_id, messages):
        if not self._mine(page_id):
            raise PermissionError("not this user's page")
        self._chats()[page_id] = [
            {
                "msg_no": m.no, "msg_id": m.id, "sender": m.sender, "from_me": m.from_me, "sent_at": m.time,
                "time_text": m.time_text, "body": m.text, "reply_to_sender": m.reply_sender,
                "reply_to_text": m.reply_text, "mentions": list(m.mentions), "attachments": list(m.attachments),
                "chunk_no": m.chunk_no,
            }
            for m in messages
        ]  # fmt: skip

    async def chat_messages(
        self, page_id, *, senders=None, since=None, until=None, contains=None, limit=200, newest=False
    ):
        if not self._mine(page_id):
            return []
        keys = {x.casefold() for x in senders} if senders else None
        rows = [
            r
            for r in self._chats().get(page_id, [])
            if (keys is None or r["sender"].casefold() in keys)
            and (since is None or (r["sent_at"] is not None and r["sent_at"] >= since))
            and (until is None or (r["sent_at"] is not None and r["sent_at"] < until))
            and (not contains or contains.casefold() in r["body"].casefold())
        ]
        rows.sort(key=lambda r: r["msg_no"], reverse=newest)
        return [_chat_row(r) for r in rows[: max(1, min(limit, 5000))]]

    async def chat_stats(self, page_id):
        if not self._mine(page_id):
            return []
        by: dict[str, dict] = {}
        for r in self._chats().get(page_id, []):
            s = by.setdefault(
                r["sender"], {"sender": r["sender"], "messages": 0, "first": None, "last": None, "from_me": False}
            )  # insertion order = who spoke first (the tie-break, as in SQL)
            s["messages"] += 1
            s["from_me"] = s["from_me"] or r["from_me"]
            if r["sent_at"]:
                s["first"] = min(x for x in (s["first"], r["sent_at"]) if x)
                s["last"] = max(x for x in (s["last"], r["sent_at"]) if x)
        out = sorted(by.values(), key=lambda s: -s["messages"])  # stable: ties keep who spoke first
        return [{**s, "first": _iso(s["first"]), "last": _iso(s["last"])} for s in out]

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

    # ---------------------------------------------------------------- repositories
    def _repos(self) -> dict:
        self.repos = getattr(self, "repos", {})
        return self.repos

    async def create_repo(self, host, path, ref, commit, files):
        import hashlib

        rid = str(uuid.uuid4())
        self._repos()[rid] = {
            "id": rid, "owner_id": current_owner(), "host": host, "path": path, "ref": ref, "commit_sha": commit,
            "page_id": None, "status": "indexing", "stats": {}, "created": time.monotonic(),
            "files": {
                f.path: {
                    "path": f.path, "kind": f.kind, "language": f.language,
                    "blob_hash": hashlib.sha256(f.text.encode()).hexdigest(), "content": f.text,
                    "lines": len(f.text.splitlines()),
                }
                for f in files
            },
            "symbols": [],
        }  # fmt: skip
        return rid

    def _mine_repo(self, repo_id):
        r = self._repos().get(repo_id)
        if r is None or r["owner_id"] != current_owner():
            return None
        if r["page_id"] and r["page_id"] not in self.pages:  # its page was forgotten: the snapshot went with it
            return None
        return r

    async def get_repo(self, repo_id):
        r = self._mine_repo(repo_id)
        return {k: v for k, v in r.items() if k not in ("files", "symbols", "created")} if r else None

    async def find_repo(self, host, path, commit):
        for r in sorted(self._repos().values(), key=lambda r: -r["created"]):
            if (r["host"], r["path"], r["commit_sha"]) == (host, path, commit) and r["status"] in ("indexing", "ready"):
                if self._mine_repo(r["id"]):
                    return await self.get_repo(r["id"])
        return None

    async def latest_ready_repo(self, host, path, exclude_id):
        for r in sorted(self._repos().values(), key=lambda r: -r["created"]):
            if (r["host"], r["path"]) == (host, path) and r["status"] == "ready" and r["id"] != exclude_id:
                if self._mine_repo(r["id"]):
                    return await self.get_repo(r["id"])
        return None

    async def repo_files(self, repo_id):
        r = self._mine_repo(repo_id)
        return [dict(f) for _, f in sorted(r["files"].items())] if r else []

    async def read_repo_file(self, repo_id, path):
        r = self._mine_repo(repo_id)
        f = r["files"].get(path) if r else None
        return {k: f[k] for k in ("path", "kind", "language", "content", "lines")} if f else None

    async def finish_repo(self, repo_id, status, page_id, stats):
        r = self._mine_repo(repo_id)
        if r:
            r.update(status=status, page_id=page_id, stats=stats)

    async def insert_symbols(self, repo_id, symbols):
        r = self._mine_repo(repo_id)
        if r:
            r["symbols"].extend(symbols)

    async def find_symbols(self, repo_id, name, limit=10):
        r = self._mine_repo(repo_id)
        if not r:
            return []
        n = name.lower()
        hits = [s for s in r["symbols"] if s.name.lower() == n or s.qualified.lower() == n]
        hits.sort(key=lambda s: (len(s.qualified), s.path))
        return [
            {"name": s.name, "qualified": s.qualified, "kind": s.kind, "path": s.path, "start_line": s.start_line,
             "end_line": s.end_line, "signature": s.signature}
            for s in hits[:limit]
        ]  # fmt: skip

    async def page_text(self, page_id):
        return self.pages[page_id].markdown if self._mine(page_id) else ""

    async def find_symbols_by_key(self, repo_id, keys, limit=10):
        r = self._mine_repo(repo_id)
        if not r or not keys:
            return []
        hits = [s for s in r["symbols"] if s.name.lower().replace("_", "") in keys]
        hits.sort(key=lambda s: (len(s.qualified), s.path))
        return [
            {"name": s.name, "qualified": s.qualified, "kind": s.kind, "path": s.path, "start_line": s.start_line,
             "end_line": s.end_line, "signature": s.signature}
            for s in hits[:limit]
        ]  # fmt: skip

    async def chunk_vectors(self, page_id):
        if not self._mine(page_id):
            return {}
        return {c.meta["vkey"]: v for c, v in self.chunks[page_id] if v is not None and c.meta and "vkey" in c.meta}


_repo: Repository | None = None


def get_repository() -> Repository:
    global _repo
    if _repo is None:
        _repo = PgRepository()
    return _repo


def set_repository(r: Repository | None) -> None:
    global _repo
    _repo = r


def _iso(t: dt.datetime | None) -> str | None:
    return t.isoformat() if t else None


def _chat_row(r: dict) -> dict:
    """A chat message as the agent's tools see it (times as ISO text)."""
    return {
        **r,
        "sent_at": _iso(r["sent_at"]),
        "mentions": list(r["mentions"] or []),
        "attachments": list(r["attachments"] or []),
    }
