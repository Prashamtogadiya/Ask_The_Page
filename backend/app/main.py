"""FastAPI entry point. Start with:  uv run python run.py   (or: uv run python run.py --reload)"""

import asyncio
import logging
import secrets
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Header, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware

from app import observability
from app.agent.graph import init_graph
from app.api import account, chat, chats, jobs, keys, pages, repos
from app.config import get_settings
from app.credentials import HEADER_NAMES, ROLES, Credentials, CredentialsMiddleware, as_free_tier, installation_model
from app.db import close_pool, get_pool, open_checkpointer, open_pool, pool_open
from app.graph.store import get_graph_store, set_graph_store
from app.hardening import HardeningMiddleware, validate_settings
from app.jobs import Worker, get_store
from app.maintenance import schedule_loop
from app.telemetry import RequestContextMiddleware, configure_logging, metrics_response

settings = get_settings()
configure_logging(settings.log_format, settings.log_level)
log = logging.getLogger("askthepage.main")
MIGRATIONS = Path(__file__).resolve().parent.parent / "db" / "migrations"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    validate_settings(settings)  # refuse to start with a broken configuration (§25.1)
    await open_pool()
    init_graph(await open_checkpointer())  # conversation memory in Postgres
    graph_db = None
    if settings.neo4j_uri:  # the knowledge graph of chat threads (Phase C); chats work without it
        from app.graph.neo4j_store import Neo4jStore

        password = settings.neo4j_password.get_secret_value() if settings.neo4j_password else ""
        graph_db = Neo4jStore(settings.neo4j_uri, settings.neo4j_user, password)
        set_graph_store(graph_db)
        log.info("graph database %s", "ready" if await graph_db.ping() else "unreachable for now (retried per job)")
    worker = Worker(get_store(), concurrency=settings.job_workers)  # background jobs (§25.1)
    worker.start()
    scheduler = asyncio.create_task(schedule_loop())
    try:
        yield
    finally:
        # graceful shutdown: uvicorn has stopped taking requests and drained streams; running jobs go back to the
        # queue for another instance (or the next start), then the pools close
        scheduler.cancel()
        await worker.stop()
        observability.shutdown()
        if graph_db is not None:
            set_graph_store(None)
            await graph_db.close()
        await close_pool()


def create_app(*, with_db: bool = True) -> FastAPI:
    app = FastAPI(title="AskThePage backend", version="0.3.0", lifespan=lifespan if with_db else None)
    app.include_router(pages.router)
    app.include_router(chat.router)
    app.include_router(keys.router)
    app.include_router(account.public)
    app.include_router(account.router)
    app.include_router(jobs.router)
    app.include_router(repos.router)
    app.include_router(chats.router)

    # The user's own provider keys and model choices, for each request only (PROJECT_PLAN.md §24.2). Added before
    # CORS so CORS wraps it (the last added middleware is the outermost): a 400 for a malformed key header still
    # carries CORS headers the panel can read.
    app.add_middleware(CredentialsMiddleware)
    # size limits and security headers; then request id, latency and status metrics (§25.1), outside the others so
    # their 400s and 413s are counted and carry a request id too
    app.add_middleware(HardeningMiddleware, hsts=settings.deployment == "hosted")
    app.add_middleware(RequestContextMiddleware)

    # Only the extension may call us from a browser context. Until the extension ID is
    # pinned (EXTENSION_ORIGIN), allow any chrome-extension:// origin — never web pages.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.extension_origin] if settings.extension_origin else [],
        allow_origin_regex=None if settings.extension_origin else r"chrome-extension://[a-p]{32}",
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=["Content-Type", "X-API-Token", "Authorization", "X-Request-ID", *HEADER_NAMES],
        expose_headers=["X-Request-ID"],
    )

    @app.get("/v1/live")
    async def live() -> dict:
        """Liveness: the process answers. (Restart it if this fails.)"""
        return {"status": "ok"}

    @app.get("/v1/ready")
    async def ready(response: Response) -> dict:
        """Readiness: can this instance serve requests? The database answers and every migration is applied.
        (Send no traffic here while this fails; don't restart for it.)"""
        checks: dict[str, str] = {}
        if not pool_open():
            checks["database"] = "not used" if not with_db else "not connected"
        else:
            try:
                async with get_pool().connection() as conn:
                    rows = await (await conn.execute("SELECT name FROM schema_migrations")).fetchall()
                applied = {r["name"] for r in rows}
                missing = sorted(f.name for f in MIGRATIONS.glob("*.sql") if f.name not in applied)
                checks["database"] = "ok"
                checks["migrations"] = "ok" if not missing else f"missing: {', '.join(missing)}"
            except Exception as e:  # never leak connection details
                checks["database"] = f"error ({type(e).__name__})"
        ok = all(v in ("ok", "not used") for v in checks.values())
        response.status_code = 200 if ok else 503
        return {"status": "ok" if ok else "unavailable", "checks": checks}

    @app.get("/metrics", include_in_schema=False)
    async def metrics(authorization: str | None = Header(default=None)) -> Response:
        """Prometheus metrics. With METRICS_TOKEN set: `Authorization: Bearer <token>`. A hosted backend without
        one doesn't expose them at all (usage numbers aren't public); a self-hosted one listens on 127.0.0.1 only."""
        token = settings.metrics_token
        if token is not None and token.get_secret_value():
            given = (authorization or "").removeprefix("Bearer ").strip()
            if not secrets.compare_digest(given, token.get_secret_value()):
                raise HTTPException(401, "metrics token required")
        elif settings.deployment == "hosted":
            raise HTTPException(404)
        body, content_type = metrics_response()
        return Response(body, media_type=content_type)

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
            # its own answer model, as "provider:model": the panel's model picker offers it as "built in" (only when
            # the user has no key for that provider: their own key always comes first)
            "installation_answer": str(installation_model("answer")),
            "graph": get_graph_store().name if get_graph_store() else "off",  # chat threads' knowledge graph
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
