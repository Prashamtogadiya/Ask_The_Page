"""Web search (Tavily). Called only after the user approves the query in the side panel.

Results are untrusted third-party text: they are trimmed, given ids w1…wn, and shown to the answer
model inside <web_results trust="untrusted">. Verified week 5: 401 = bad key, 400 = empty query.
"""

import logging
import re
from dataclasses import dataclass
from urllib.parse import urlparse

import httpx

from app.config import get_settings

log = logging.getLogger("askthepage.web")

TAVILY_URL = "https://api.tavily.com/search"
MAX_QUERY_CHARS = 300
MAX_SNIPPET_CHARS = 1500
TIMEOUT_S = 20


class WebSearchError(Exception):
    """code: auth (bad/missing key) · quota (plan or rate limit) · failed (network, server, bad reply)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class WebResult:
    id: str  # "w1"
    title: str
    url: str
    content: str


def web_search_available() -> bool:
    s = get_settings()
    return s.web_search_enabled and bool(s.tavily_api_key and s.tavily_api_key.get_secret_value())


def clean_query(query: str) -> str:
    q = re.sub(r"\s+", " ", query or "").strip().strip('"“”')
    return q[:MAX_QUERY_CHARS].strip()


def hostname(url: str) -> str:
    return (urlparse(url).hostname or "").removeprefix("www.")


def _parse(results: list) -> list[WebResult]:
    out: list[WebResult] = []
    seen: set[str] = set()
    for r in results:
        if not isinstance(r, dict):
            continue
        url = str(r.get("url") or "").strip()
        if urlparse(url).scheme not in {"http", "https"} or url in seen:
            continue  # only plain web links, once each
        content = re.sub(r"\s+", " ", str(r.get("content") or "")).strip()[:MAX_SNIPPET_CHARS]
        if not content:
            continue
        seen.add(url)
        title = re.sub(r"\s+", " ", str(r.get("title") or "")).strip()[:200] or hostname(url)
        out.append(WebResult(f"w{len(out) + 1}", title, url, content))
    return out


async def _tavily(query: str, max_results: int) -> list[WebResult]:
    key = get_settings().tavily_api_key
    if not key or not key.get_secret_value():
        raise WebSearchError("auth", "Web search isn't set up (TAVILY_API_KEY is empty).")
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
            r = await client.post(
                TAVILY_URL,
                json={"query": query, "max_results": max_results, "search_depth": "basic", "include_answer": False},
                headers={"Authorization": f"Bearer {key.get_secret_value()}"},
            )
    except httpx.TimeoutException as e:
        raise WebSearchError("failed", "The web search took too long.") from e
    except httpx.HTTPError as e:
        raise WebSearchError("failed", "Couldn't reach the web search service.") from e
    if r.status_code in (401, 403):
        raise WebSearchError("auth", "Web search isn't set up correctly (check TAVILY_API_KEY).")
    if r.status_code in (429, 432, 433):
        raise WebSearchError("quota", "The web search limit is reached for now.")
    if r.status_code != 200:
        log.warning("Tavily HTTP %s: %s", r.status_code, r.text[:200])
        raise WebSearchError("failed", f"The web search service returned an error (HTTP {r.status_code}).")
    try:
        data = r.json()
    except ValueError as e:
        raise WebSearchError("failed", "The web search service sent an unreadable reply.") from e
    return _parse(data.get("results") or [])


# Swappable for tests (no network).
search_impl = _tavily


async def web_search(query: str, max_results: int = 5) -> list[WebResult]:
    q = clean_query(query)
    if not q:
        raise WebSearchError("failed", "The search query is empty.")
    return await search_impl(q, max_results)
