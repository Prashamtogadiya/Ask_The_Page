"""Read a web page the user linked in their question. Runs only after the user approves the URL.

SSRF protection (PROJECT_PLAN.md §13, item 7). The backend runs on the user's own machine, so a link
to http://localhost:…, the router at 192.168.1.1 or a cloud metadata address must never be fetched:
  * only http(s), no user:password@ in the URL;
  * every address the host name resolves to must be public (ipaddress.is_global and not multicast);
  * redirects are followed by hand and every hop is checked again (max 5);
  * the address actually connected to is checked before the body is read (narrows DNS rebinding);
  * proxies from the environment are ignored (trust_env=False), so the check sees the real peer;
  * size (3 MB), time (15 s) and content-type limits; PDFs go through the PDF extractor.
"""

import asyncio
import ipaddress
import logging
import re
import socket
import warnings
from dataclasses import dataclass
from urllib.parse import urljoin, urlparse

import httpx

with warnings.catch_warnings():  # trafilatura → urllib3's optional SOCKS module (unused here) warns on import
    warnings.simplefilter("ignore")
    import trafilatura
from fastapi.concurrency import run_in_threadpool

from app.ingestion.pdf import PdfError, pdf_to_markdown

log = logging.getLogger("askthepage.fetch")

MAX_BYTES = 3 * 1024 * 1024
TIMEOUT_S = 15
MAX_REDIRECTS = 5
MIN_TEXT_CHARS = 200
USER_AGENT = "Mozilla/5.0 (compatible; AskThePage/0.5; reading a link on the user's request)"
URL_IN_TEXT = re.compile(r"https?://[^\s<>\"'`)\]]+", re.I)


class FetchError(Exception):
    """code: bad_url · blocked_address · timeout · http_error · too_large · unsupported_type · no_text · failed"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class FetchedPage:
    url: str  # after redirects
    title: str
    markdown: str
    content_type: str


def first_url(text: str) -> str | None:
    m = URL_IN_TEXT.search(text or "")
    return m.group(0).rstrip(".,;:!?") if m else None


def is_public_ip(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address.split("%")[0])  # drop an IPv6 zone id
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


def check_url(url: str) -> tuple[str, int]:
    """Syntax checks; returns (host, port)."""
    try:
        p = urlparse(url)
        port = p.port or (443 if p.scheme == "https" else 80)
    except ValueError as e:
        raise FetchError("bad_url", "That link isn't a valid web address.") from e
    if p.scheme not in {"http", "https"} or not p.hostname:
        raise FetchError("bad_url", "Only http and https links can be read.")
    if p.username or p.password:
        raise FetchError("bad_url", "Links with a user name or password can't be read.")
    return p.hostname, port


async def _resolve(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return sorted({str(info[4][0]) for info in infos})


# Swappable for tests (no DNS).
resolve_impl = _resolve


async def check_public(url: str) -> None:
    """Raises FetchError unless every address of the URL's host is public."""
    host, port = check_url(url)
    try:
        addresses = [host] if _is_ip_literal(host) else await resolve_impl(host, port)
    except (socket.gaierror, OSError) as e:
        raise FetchError("failed", f"Couldn't find the site {host}.") from e
    if not addresses or not all(is_public_ip(a) for a in addresses):
        raise FetchError("blocked_address", "it points to a private or local network address.")


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]").split("%")[0])
        return True
    except ValueError:
        return False


def _peer_ip(response: httpx.Response) -> str | None:
    stream = response.extensions.get("network_stream")
    try:
        addr = stream.get_extra_info("server_addr") if stream is not None else None
    except Exception:  # transport without that info: the pre-connect check still applies
        return None
    return str(addr[0]) if addr else None


async def _download(client: httpx.AsyncClient, url: str) -> tuple[str, str, bytes]:
    """→ (final url, content type, body), following and re-checking redirects."""
    current = url
    for _hop in range(MAX_REDIRECTS + 1):
        await check_public(current)
        async with client.stream("GET", current) as r:
            peer = _peer_ip(r)
            if peer is not None and not is_public_ip(peer):
                raise FetchError("blocked_address", "it points to a private or local network address.")
            if r.is_redirect:
                location = r.headers.get("location")
                if not location:
                    raise FetchError("http_error", "The site sent a broken redirect.")
                current = urljoin(current, location)
                continue
            if r.status_code >= 400:
                raise FetchError("http_error", f"The site returned an error (HTTP {r.status_code}).")
            declared = r.headers.get("content-length", "")
            if declared.isdigit() and int(declared) > MAX_BYTES:
                raise FetchError("too_large", "That page is too large to read (over 3 MB).")
            body = bytearray()
            async for part in r.aiter_bytes():
                body += part
                if len(body) > MAX_BYTES:
                    raise FetchError("too_large", "That page is too large to read (over 3 MB).")
            return current, r.headers.get("content-type", "").lower(), bytes(body)
    raise FetchError("http_error", "The link redirects too many times.")


# Text a person can't see is a classic injection hiding place. The browser extractor never sees it
# (it reads rendered text), but trafilatura parses raw HTML: it kept <div hidden> and 1px text (week 6).
_INVISIBLE_STYLE = re.compile(
    r"display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$)|font-size\s*:\s*(?:0|0?\.\d+|1)(?:px|pt|em|rem)?\s*(?:;|$)",
    re.I,
)


def strip_hidden(body: bytes) -> bytes:
    """Drop elements a person can't see (hidden/aria-hidden attributes, invisible inline styles, templates)."""
    from lxml import etree, html

    try:
        doc = html.fromstring(body)
    except (etree.ParserError, ValueError):
        return body
    for el in doc.xpath("//*[@hidden] | //*[@aria-hidden='true'] | //template | //*[@style]"):
        style = el.get("style")
        if style is not None and el.get("hidden") is None and el.get("aria-hidden") != "true" and el.tag != "template":
            if not _INVISIBLE_STYLE.search(style):
                continue
        parent = el.getparent()
        if parent is not None:
            parent.remove(el)
    return html.tostring(doc)


def _html_to_markdown(body: bytes) -> tuple[str, str]:
    body = strip_hidden(body)
    text = trafilatura.extract(body, output_format="markdown", include_links=False, include_tables=True) or ""
    meta = trafilatura.extract_metadata(body)
    return text, (meta.title if meta and meta.title else "")


async def fetch_page(url: str, transport: httpx.AsyncBaseTransport | None = None) -> FetchedPage:
    """transport: tests pass an httpx.MockTransport (redirects, sizes, content types without a network)."""
    try:
        async with httpx.AsyncClient(
            transport=transport,
            timeout=TIMEOUT_S,
            follow_redirects=False,
            trust_env=False,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/pdf,text/plain;q=0.8",
            },
        ) as client:
            final_url, ctype, body = await _download(client, url)
    except FetchError:
        raise
    except httpx.TimeoutException as e:
        raise FetchError("timeout", "The site took too long to answer.") from e
    except httpx.HTTPError as e:
        raise FetchError("failed", "Couldn't connect to the site.") from e

    host = urlparse(final_url).hostname or ""
    if "application/pdf" in ctype or body[:1024].find(b"%PDF-") != -1:
        try:
            pdf = await run_in_threadpool(pdf_to_markdown, body, final_url)
        except PdfError as e:
            raise FetchError("no_text", e.message) from e
        text, title = pdf.markdown, pdf.title
    elif any(t in ctype for t in ("text/html", "application/xhtml")) or (not ctype and body.lstrip()[:1] == b"<"):
        text, title = await run_in_threadpool(_html_to_markdown, body)
    elif ctype.startswith("text/plain"):
        text, title = body.decode("utf-8", errors="replace"), ""
    else:
        raise FetchError(
            "unsupported_type", f"That link isn't a readable page ({ctype.split(';')[0] or 'unknown type'})."
        )
    text = text.strip()
    if len(text) < MIN_TEXT_CHARS:
        raise FetchError("no_text", "Couldn't find readable text on that page (it may need a login or JavaScript).")
    title = re.sub(r"[\s¶#§]+$", "", title or "").strip()  # heading-anchor symbols docs sites put in titles
    return FetchedPage(url=final_url, title=(title or host)[:300], markdown=text, content_type=ctype.split(";")[0])


# Swappable for tests (no network).
fetch_impl = fetch_page
