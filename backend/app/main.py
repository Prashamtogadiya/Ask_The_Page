"""FastAPI entry point. Start with:  uv run python run.py   (or: uv run python run.py --reload)"""

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import observability
from app.agent.graph import init_graph
from app.api import account, chat, keys, pages
from app.config import get_settings
from app.credentials import HEADER_NAMES, ROLES, Credentials, CredentialsMiddleware, as_free_tier
from app.db import close_pool, open_checkpointer, open_pool

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
settings = get_settings()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await open_pool()
    init_graph(await open_checkpointer())  # conversation memory in Postgres
    try:
        yield
    finally:
        observability.shutdown()
        await close_pool()


def create_app(*, with_db: bool = True) -> FastAPI:
    app = FastAPI(title="AskThePage backend", version="0.3.0", lifespan=lifespan if with_db else None)
    app.include_router(pages.router)
    app.include_router(chat.router)
    app.include_router(keys.router)
    app.include_router(account.public)
    app.include_router(account.router)

    # The user's own provider keys and model choices, for each request only (PROJECT_PLAN.md §24.2). Added before
    # CORS so CORS wraps it (the last added middleware is the outermost): a 400 for a malformed key header still
    # carries CORS headers the panel can read.
    app.add_middleware(CredentialsMiddleware)

    # Only the extension may call us from a browser context. Until the extension ID is
    # pinned (EXTENSION_ORIGIN), allow any chrome-extension:// origin — never web pages.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.extension_origin] if settings.extension_origin else [],
        allow_origin_regex=None if settings.extension_origin else r"chrome-extension://[a-p]{32}",
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=["Content-Type", "X-API-Token", "Authorization", *HEADER_NAMES],
    )

    @app.get("/v1/health")
    async def health() -> dict:
        """Liveness + configuration status. Exposes booleans and model IDs only, never secrets."""
        return {
            "status": "ok",
            "version": app.version,
            "configured": settings.configured(),  # this installation's own keys (backend/.env)
            "deployment": settings.deployment,  # self_hosted | hosted (sign in with Google)
            **(
                {
                    "sign_in": account.sign_in_info(),
                    "free": {
                        "questions_per_day": settings.free_questions_per_day,
                        "pages_per_day": settings.free_pages_per_day,
                    },
                }
                if settings.deployment == "hosted"
                else {}
            ),
            "accepts_user_keys": True,  # the panel may send the user's keys and model choices with each request
            # which jobs this installation can do with its own keys and defaults (no keys from the panel)
            "installation_roles": _installation_roles(),
            "models": {
                "answer": settings.answer_model,
                "small": settings.small_model,
                "vision": settings.vision_model,
                "guard": settings.guard_model,
                "fallback": settings.fallback_model,
                "embed": f"{settings.embed_model} ({settings.embed_dim}d)",
                "rerank": settings.rerank_model,
            },
        }

    return app


def _installation_roles() -> dict[str, bool]:
    # hosted: what the free tier offers (the backend's own keys, within the daily free questions)
    with as_free_tier():
        return {r: Credentials().usable(r) is not None for r in ROLES}


app = create_app()
