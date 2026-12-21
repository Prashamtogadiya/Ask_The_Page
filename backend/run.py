"""Start the backend on 127.0.0.1:8000.

    uv run python run.py            # normal
    uv run python run.py --reload   # restart on code changes (development)

Why not plain `uvicorn app.main:app`? On Windows, uvicorn uses the ProactorEventLoop unless
--reload is on, and psycopg's async mode can't run on that loop. This script always uses a
SelectorEventLoop.
"""

import asyncio
import sys

import uvicorn

HOST, PORT = "127.0.0.1", 8000


def main() -> None:
    if "--reload" in sys.argv:
        # uvicorn runs the app in a subprocess here, and uses a SelectorEventLoop for it.
        uvicorn.run("app.main:app", host=HOST, port=PORT, reload=True, reload_dirs=["app"])
        return
    server = uvicorn.Server(uvicorn.Config("app.main:app", host=HOST, port=PORT, loop="none"))
    asyncio.run(server.serve(), loop_factory=asyncio.SelectorEventLoop)


if __name__ == "__main__":
    main()
