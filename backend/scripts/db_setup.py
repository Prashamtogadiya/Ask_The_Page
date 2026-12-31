"""Create the database from DATABASE_URL (if missing) and enable pgvector in it.

Run from backend/:   uv run python scripts/db_setup.py
Safe to re-run. Table creation lives in db/migrations.
"""

import asyncio
import sys
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.config import get_settings

sys.stdout.reconfigure(encoding="utf-8")


async def main() -> int:
    s = get_settings()
    if not s.configured()["database"]:
        print("❌ DATABASE_URL is not set in backend/.env")
        return 1
    url = s.database_url.get_secret_value()
    target = conninfo_to_dict(url).get("dbname", "askthepage")
    host = conninfo_to_dict(url).get("host", "")
    print(f"Server: {'Neon (hosted)' if 'neon.tech' in host else host} · database: {target}")
    if "-pooler" in host:
        print("⚠️  This is a POOLED Neon connection string. Use the direct one (no '-pooler' in the host):")
        print("   LangGraph's checkpointer uses prepared statements, which the pooler doesn't support.")
        return 1

    # 1) Try the target database directly (Neon's default 'neondb' already exists).
    try:
        conn = await psycopg.AsyncConnection.connect(url, autocommit=True, connect_timeout=10)
        await conn.close()
        print(f"✅ database '{target}' exists")
    except psycopg.OperationalError as e:
        if "does not exist" not in str(e):
            raise
        # 2) Local server: create it through the maintenance database.
        admin_url = make_conninfo(url, dbname="postgres")
        async with await psycopg.AsyncConnection.connect(admin_url, autocommit=True, connect_timeout=10) as conn:
            await conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(target)))
            print(f"✅ created database '{target}'")

    async with await psycopg.AsyncConnection.connect(url, autocommit=True, connect_timeout=10) as conn:
        avail = await (
            await conn.execute("SELECT default_version FROM pg_available_extensions WHERE name = 'vector'")
        ).fetchone()
        if avail is None:
            print(
                "❌ pgvector is not installed on this PostgreSQL server yet (see https://github.com/pgvector/pgvector#installation)"
            )
            return 1
        await conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
        ver = (await (await conn.execute("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).fetchone())[0]
        await conn.execute("SELECT '[1,2,3]'::vector <=> '[1,2,4]'::vector")  # operator works
        print(f"✅ pgvector {ver} enabled in '{target}' (cosine operator <=> works)")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop))
