"""Apply db/migrations/*.sql in order, once each (tracked in schema_migrations).

Run from backend/:   uv run python scripts/migrate.py
"""

import asyncio
import sys
from pathlib import Path

import psycopg

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
from app.config import get_settings  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")


async def main() -> int:
    url = get_settings().database_url.get_secret_value()
    files = sorted((BACKEND / "db" / "migrations").glob("*.sql"))
    async with await psycopg.AsyncConnection.connect(url, autocommit=True, connect_timeout=15) as conn:
        await conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())"
        )
        done = {r[0] for r in await (await conn.execute("SELECT name FROM schema_migrations")).fetchall()}
        for f in files:
            if f.name in done:
                print(f"· {f.name} (already applied)")
                continue
            async with conn.transaction():
                await conn.execute(f.read_text(encoding="utf-8"))
                await conn.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (f.name,))
            print(f"✅ applied {f.name}")
        tables = await (
            await conn.execute(
                "SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1"
            )
        ).fetchall()
        print("tables:", ", ".join(t[0] for t in tables))
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop))
