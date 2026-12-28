# AskThePage backend image (PROJECT_PLAN.md §24.5). Built and started by ../docker-compose.yml:
#     docker compose up -d
# Contains no keys: provider keys come from the panel with each request (or the optional backend/.env, read by
# compose at run time). .dockerignore keeps .env, the virtualenv, tests, evals and snapshots out.
FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /usr/local/bin/uv

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PROJECT_ENVIRONMENT=/app/.venv \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app

# dependencies first (cached until pyproject.toml or uv.lock change)
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY app ./app
COPY db ./db
COPY scripts/docker_start.py scripts/migrate.py ./scripts/
COPY run.py ./

# never run as root; /data holds this installation's generated API token
RUN useradd --create-home --uid 10001 askthepage && mkdir -p /data && chown askthepage /data
USER askthepage

ENV ASKTHEPAGE_HOST=0.0.0.0 \
    ASKTHEPAGE_DATA=/data
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=5 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/v1/health', timeout=4)"

CMD ["python", "scripts/docker_start.py"]
