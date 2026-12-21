"""Postgres connection pool (psycopg 3 async + pgvector).

Windows: psycopg's async mode needs a SelectorEventLoop — start the server with `run.py`.
"""

import asyncio
import sys

from pgvector.psycopg import register_vector_async
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from app.config import get_settings

_pool: AsyncConnectionPool | None = None


async def _configure(conn: AsyncConnection) -> None:
    await register_vector_async(conn)  # vector <-> Python list / numpy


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
        check=AsyncConnectionPool.check_connection,  # Neon scales to zero → stale connections are replaced
    )
    await _pool.open(wait=True, timeout=30)
    return _pool


async def close_pool() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


def get_pool() -> AsyncConnectionPool:
    if _pool is None:
        raise RuntimeError("Database pool is not open")
    return _pool
