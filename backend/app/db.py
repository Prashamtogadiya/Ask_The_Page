"""Postgres connection pool (psycopg 3 async + pgvector).

Windows: psycopg's async mode needs a SelectorEventLoop — start the server with `run.py`.
"""

import asyncio
import logging
import sys
import time
from weakref import WeakKeyDictionary

import psycopg
from pgvector.psycopg import register_vector_async
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from app.config import get_settings

log = logging.getLogger("askthepage.db")

_pool: AsyncConnectionPool | None = None
_saver_pool: AsyncConnectionPool | None = None

# Neon suspends the database after 5 idle minutes and kills open connections ("AdminShutdown").
# max_idle doesn't help: the pool never closes its last (min_size) connection. Pinging on every
# checkout costs ~125 ms per query (measured week 3), so ping only connections idle for a while.
IDLE_PING_SECONDS = 60
_returned_at: WeakKeyDictionary[AsyncConnection, float] = WeakKeyDictionary()


async def _check_if_idle(conn: AsyncConnection) -> None:
    """Pool `check` hook: raising here makes the pool discard the connection and hand out a fresh one."""
    if time.monotonic() - _returned_at.get(conn, 0.0) > IDLE_PING_SECONDS:
        await AsyncConnectionPool.check_connection(conn)


async def _mark_returned(conn: AsyncConnection) -> None:
    """Pool `reset` hook, called when a connection goes back to the pool."""
    _returned_at[conn] = time.monotonic()


async def _configure(conn: AsyncConnection) -> None:
    await register_vector_async(conn)  # vector <-> Python list / numpy
    await _vector_search_settings(conn)
    _returned_at[conn] = time.monotonic()  # brand-new connections don't need a ping


async def _vector_search_settings(conn: AsyncConnection) -> None:
    """Filtered vector search must return k rows. Every search is filtered to one page, and the HNSW index alone
    finds the ef_search (40) nearest chunks of ALL pages, then the filter keeps that page's: verified on Neon
    (pgvector 0.8.7, iterative scan off), a page-filtered search through the index returned 0 of 20. With
    iterative scan the index keeps going until the LIMIT is met (strict_order: still exact distance order)."""
    try:
        await conn.execute("SET hnsw.iterative_scan = strict_order")  # pgvector >= 0.8 (1.0 has it on by default)
        await conn.commit()
    except psycopg.Error as e:  # an older pgvector: the planner's exact page-index plan still answers correctly
        await conn.rollback()
        log.warning("hnsw.iterative_scan unavailable (%s): filtered vector searches may return fewer rows", e)


def check_event_loop() -> None:
    if sys.platform == "win32" and isinstance(asyncio.get_running_loop(), asyncio.ProactorEventLoop):
        raise RuntimeError(
            "psycopg async can't run on Windows' ProactorEventLoop. Start the server with: uv run python run.py"
        )


async def open_pool() -> AsyncConnectionPool:
    global _pool
    check_event_loop()
    s = get_settings()
    if not s.configured()["database"]:
        raise RuntimeError("DATABASE_URL is not set in backend/.env")
    _pool = AsyncConnectionPool(
        s.database_url.get_secret_value(),
        min_size=1,
        max_size=5,
        open=False,
        configure=_configure,
        kwargs={"row_factory": dict_row, "connect_timeout": 15},
        check=_check_if_idle,
        reset=_mark_returned,
        max_idle=180,
        max_lifetime=900,
    )
    await _pool.open(wait=True, timeout=30)
    return _pool


async def open_checkpointer():
    """LangGraph's Postgres checkpointer needs autocommit + dict rows + no prepared-statement cache issues."""
    global _saver_pool
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

    _saver_pool = AsyncConnectionPool(
        get_settings().database_url.get_secret_value(),
        min_size=1,
        max_size=3,
        open=False,
        kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row, "connect_timeout": 15},
        check=_check_if_idle,
        reset=_mark_returned,
        max_idle=180,
        max_lifetime=900,
    )
    await _saver_pool.open(wait=True, timeout=30)
    saver = AsyncPostgresSaver(_saver_pool)
    await saver.setup()  # creates/migrates the checkpoint tables (idempotent)
    return saver


async def close_pool() -> None:
    global _pool, _saver_pool
    if _pool is not None:
        await _pool.close()
        _pool = None
    if _saver_pool is not None:
        await _saver_pool.close()
        _saver_pool = None


def pool_open() -> bool:
    return _pool is not None


def get_pool() -> AsyncConnectionPool:
    if _pool is None:
        raise RuntimeError("Database pool is not open")
    return _pool
