"""Start the backend inside Docker (PROJECT_PLAN.md §24.5): wait for Postgres, apply migrations, make sure this
installation has an API token, then serve.

The API token: if API_TOKEN isn't set, one is generated on the first start and kept in the data volume
(ASKTHEPAGE_DATA/api_token), so it survives restarts and upgrades. It is printed in the log on the first start
only; to see it again:

    docker compose exec backend python scripts/docker_start.py --show-token
"""

import asyncio
import os
import secrets
import sys
import time
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

DATA = Path(os.environ.get("ASKTHEPAGE_DATA", "/data"))
TOKEN_FILE = DATA / "api_token"
WAIT_FOR_DB_S = 90


def ensure_token() -> tuple[str, bool]:
    """(token, created now). An API_TOKEN from the environment wins; otherwise the saved or a new one."""
    env = os.environ.get("API_TOKEN", "").strip()
    if env and not env.startswith("change-me"):
        return env, False
    if TOKEN_FILE.exists():
        return TOKEN_FILE.read_text(encoding="utf-8").strip(), False
    token = secrets.token_urlsafe(32)
    DATA.mkdir(parents=True, exist_ok=True)
    TOKEN_FILE.write_text(token, encoding="utf-8")
    TOKEN_FILE.chmod(0o600)
    return token, True


async def wait_for_db(url: str) -> None:
    import psycopg

    deadline = time.monotonic() + WAIT_FOR_DB_S
    while True:
        try:
            async with await psycopg.AsyncConnection.connect(url, connect_timeout=5) as conn:
                await conn.execute("SELECT 1")
            return
        except psycopg.OperationalError as e:
            if time.monotonic() > deadline:
                raise SystemExit(f"Postgres didn't answer within {WAIT_FOR_DB_S}s: {type(e).__name__}") from e
            print("waiting for Postgres…", flush=True)
            await asyncio.sleep(2)


def main() -> None:
    token, created = ensure_token()
    if "--show-token" in sys.argv:
        print(token)
        return
    os.environ["API_TOKEN"] = token  # read by app.config (pydantic-settings) below

    from app.config import get_settings

    url = get_settings().database_url
    if url is None:
        raise SystemExit("DATABASE_URL is not set")
    asyncio.run(wait_for_db(url.get_secret_value()))

    import migrate  # scripts/migrate.py: applies db/migrations once each

    if asyncio.run(migrate.main()) != 0:
        raise SystemExit("migrations failed")

    if created:
        bar = "=" * 72
        print(
            f"\n{bar}\nAskThePage is ready. Paste this access token into the extension once:\n\n    {token}\n\n"
            f"(See it again: docker compose exec backend python scripts/docker_start.py --show-token)\n{bar}\n",
            flush=True,
        )

    import run  # run.py: serves app.main:app

    run.main()


if __name__ == "__main__":
    main()
