"""Web search (Tavily): when the page doesn't answer or the user asks, after approval if the user turned that on.

Results are untrusted third-party text: they are trimmed, given ids w1…wn, and shown to the answer
model inside <web_results trust="untrusted">. Errors: 401 = bad key, 400 = empty query.
"""

import logging
import re
from dataclasses import dataclass
from urllib.parse import urlparse

import httpx

from app.credentials import current
from app.resilience import CircuitOpenError, guarded
from app.telemetry import ProviderTimer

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
    """Web search is chosen (by the user, or this installation's default when enabled) and has a Tavily key."""
    return current().usable("web") is not None


def web_unavailable_reason(page_only: bool = False) -> str | None:
    """Why web search can't run: "page_only" (this conversation, from the composer), "off" (turned off in Settings)
    or "no_key" (no Tavily key here: the user can add one). None: it can run."""
    if page_only:  # the conversation is set to "Page only" in the composer (the graph state carries it)
        return "page_only"
    if web_search_available():
        return None
    return "off" if current().turned_off("web") else "no_key"


def web_unavailable_warning(*, page_abstained: bool = False, page_only: bool = False) -> dict | None:
    """The note under an answer; the panel shows "Add a Tavily key" for reason no_key."""
    reason = web_unavailable_reason(page_only)
    if reason is None:
        return None
    if page_abstained:  # the page didn't answer: say what would have helped (only when the user can fix it)
        if reason != "no_key":
            return None
        message = "With a free Tavily key, it can search the web when the page doesn't say."
    elif reason == "page_only":
        message = "This conversation is set to Page only, so the answer doesn't search the web."
    elif reason == "off":
        message = "Web search is off in Settings, so this answer uses the page only."
    else:
        message = "Web search needs a Tavily key (free), so this answer uses the page only."
    return {"type": "web_unavailable", "reason": reason, "message": message}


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
    key = current().key("tavily")
    if not key:
        raise WebSearchError("auth", "Web search needs a Tavily key: add one in Settings.")
    try:
        async with guarded("tavily"), httpx.AsyncClient(timeout=TIMEOUT_S) as client:
            with ProviderTimer("tavily", "search"):
                r = await client.post(
                    TAVILY_URL,
                    json={"query": query, "max_results": max_results, "search_depth": "basic", "include_answer": False},
                    headers={"Authorization": f"Bearer {key}"},
                )
                if r.status_code >= 500:  # inside the guard: counts toward Tavily's circuit breaker
                    raise _ServerError(r.status_code)
    except CircuitOpenError as e:
        raise WebSearchError("failed", "Web search isn't responding right now. Try again in a minute.") from e
    except _ServerError as e:
        raise WebSearchError("failed", f"The web search service returned an error (HTTP {e.status_code}).") from e
    except httpx.TimeoutException as e:
        raise WebSearchError("failed", "The web search took too long.") from e
    except httpx.HTTPError as e:
        raise WebSearchError("failed", "Couldn't reach the web search service.") from e
    if r.status_code in (401, 403):
        raise WebSearchError("auth", "Tavily rejected your key: check it in Settings.")
    if r.status_code in (429, 432, 433):
        raise WebSearchError("quota", "Your Tavily search limit is reached for now.")
    if r.status_code != 200:
        log.warning("Tavily HTTP %s: %s", r.status_code, r.text[:200])
        raise WebSearchError("failed", f"The web search service returned an error (HTTP {r.status_code}).")
    try:
        data = r.json()
    except ValueError as e:
        raise WebSearchError("failed", "The web search service sent an unreadable reply.") from e
    return _parse(data.get("results") or [])


class _ServerError(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"HTTP {status}")
        self.status_code = status


# Swappable for tests (no network).
search_impl = _tavily


async def web_search(query: str, max_results: int = 5) -> list[WebResult]:
    q = clean_query(query)
    if not q:
        raise WebSearchError("failed", "The search query is empty.")
    return await search_impl(q, max_results)
