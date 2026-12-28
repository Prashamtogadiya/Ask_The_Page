"""Start the backend on 127.0.0.1:8000.

    uv run python run.py            # normal
    uv run python run.py --reload   # restart on code changes (development)

Why not plain `uvicorn app.main:app`? On Windows, uvicorn uses the ProactorEventLoop unless
--reload is on, and psycopg's async mode can't run on that loop. This script always uses a
SelectorEventLoop.
"""

import asyncio
import os
import sys

import uvicorn

# 127.0.0.1: only this computer can reach the backend. In Docker the server listens on 0.0.0.0 inside the
# container (ASKTHEPAGE_HOST), and docker-compose.yml publishes it on the host's 127.0.0.1 only.
HOST = os.environ.get("ASKTHEPAGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("ASKTHEPAGE_PORT", "8000"))


def main() -> None:
    if "--reload" in sys.argv:
        # uvicorn runs the app in a subprocess here, and uses a SelectorEventLoop for it.
        uvicorn.run("app.main:app", host=HOST, port=PORT, reload=True, reload_dirs=["app"])
        return
    # graceful shutdown (§25.1): on SIGTERM stop accepting, give answers being streamed up to 30 s to finish, then
    # the app's shutdown hands running jobs back to the queue and closes the database pools
    config = uvicorn.Config("app.main:app", host=HOST, port=PORT, loop="none", timeout_graceful_shutdown=30)
    server = uvicorn.Server(config)
    asyncio.run(server.serve(), loop_factory=asyncio.SelectorEventLoop)


if __name__ == "__main__":
    main()
