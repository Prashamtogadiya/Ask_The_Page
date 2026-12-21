"""FastAPI entry point. Run: uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload"""

import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import chat, pages
from app.config import get_settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
settings = get_settings()

app = FastAPI(title="AskThePage backend", version="0.1.0")
app.include_router(pages.router)
app.include_router(chat.router)

# Only the extension may call us from a browser context. Until the extension ID is
# pinned (EXTENSION_ORIGIN), allow any chrome-extension:// origin — never web pages.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.extension_origin] if settings.extension_origin else [],
    allow_origin_regex=None if settings.extension_origin else r"chrome-extension://[a-p]{32}",
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "X-API-Token"],
)


@app.get("/v1/health")
async def health() -> dict:
    """Liveness + configuration status. Exposes booleans and model IDs only, never secrets."""
    return {
        "status": "ok",
        "version": app.version,
        "configured": settings.configured(),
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
