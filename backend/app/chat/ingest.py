"""A conversation in (C2 + C3): masked, chunked by whole messages, embedded and scanned like a page, and each
message stored as a row for exact questions. Shares the page pipeline's embedding (quotas, fallback models, the
user's keys) and injection scan: every message is untrusted (anyone in a group can write "ignore your
instructions")."""

import asyncio
import logging
import time
from dataclasses import dataclass, field

from app.chat.chunker import ChatMsg, chunk_chat, mask_sender, mask_text, parse_time, transcript, zone
from app.config import get_settings
from app.ingestion.chunk import embedding_text
from app.ingestion.embed import get_embedder
from app.ingestion.service import IngestResult, _embed_with_fallback, _scan_chunks, content_hash_of
from app.repository import PageRecord, get_repository
from app.tokens import count_tokens

log = logging.getLogger("askthepage.chat")

CHAT_CHUNKER_VERSION = 1
MAX_MESSAGES = 5000
MAX_MESSAGE_CHARS = 20_000


@dataclass
class IncomingMessage:
    """One message as the panel sends it (extension/lib/chat/types.ts ChatMessage)."""

    id: str
    sender: str
    text: str
    time: str | None = None
    time_text: str = ""
    from_me: bool = False
    reply_to: dict | None = None
    mentions: list[str] = field(default_factory=list)
    attachments: list[str] = field(default_factory=list)


def to_messages(incoming: list[IncomingMessage]) -> list[ChatMsg]:
    """Masked, each message once, in the order received (oldest first). Twice the same id is one message (a capture can
    see it twice); so are the same words from the same person at the same instant, whatever the ids: a chat app redraws
    its messages while the panel scrolls, and one Teams chat of 44 messages came in as 206."""
    seen: set[str] = set()
    said: set[tuple] = set()
    out: list[ChatMsg] = []
    for m in incoming:
        if not m.id or m.id in seen:
            continue
        seen.add(m.id)
        at = parse_time(m.time)
        if at and (at.second or at.microsecond):  # a time to the minute is no proof: "ok", "ok" can both be real
            if (key := (m.sender, at, m.text)) in said:
                continue
            said.add(key)
        text = mask_text(m.text[:MAX_MESSAGE_CHARS]).strip()
        attachments = [mask_text(a)[:200] for a in m.attachments[:10]]
        if not text and not attachments:
            continue
        reply = m.reply_to or {}
        out.append(
            ChatMsg(
                no=len(out),
                id=m.id[:300],
                sender=mask_sender(m.sender[:200]),
                text=text,
                time=at,
                time_text=m.time_text[:100],
                from_me=m.from_me,
                reply_sender=mask_sender(str(reply["sender"])[:200]) if reply.get("sender") else None,
                reply_text=mask_text(str(reply.get("text") or ""))[:1000] or None,
                mentions=[mask_sender(x[:100]) for x in m.mentions[:20]],
                attachments=attachments,
            )
        )
    return out


async def ingest_chat(
    *,
    url: str,
    title: str,
    site: str,
    messages: list[IncomingMessage],
    timezone: str | None = None,
    oldest_reached: bool = False,
    truncated: bool = False,
    embed: bool = True,
) -> IngestResult:
    msgs = to_messages(messages[:MAX_MESSAGES])
    if not msgs:
        raise ValueError("No messages to read in this conversation.")
    tz = zone(timezone)
    title = mask_text(title.strip())[:300] or "Conversation"
    chunks = chunk_chat(title, msgs, tz)
    markdown = transcript(title, site, msgs, tz)
    content_hash = content_hash_of(f"chat:{site}\n{markdown}")
    repo = get_repository()
    if existing := await repo.get_page_by_hash(content_hash):  # the same messages read again
        return IngestResult(existing, cached=True)

    s = get_settings()
    n_tokens = count_tokens(markdown)
    strategy = "stuff" if n_tokens <= s.stuff_limit_tokens else "rag"
    counts: dict[str, int] = {}
    for m in msgs:
        counts[m.sender] = counts.get(m.sender, 0) + 1
    participants = sorted(counts, key=lambda p: -counts[p])  # most messages first; ties: who spoke first
    metadata: dict = {
        "chat": {
            "site": site,
            "participants": participants,
            "messages": len(msgs),
            "oldest_reached": oldest_reached,
            "truncated": truncated,
            "timezone": timezone or "UTC",
            # the span in the user's own time (the lookup planner turns "on Monday" into dates within it)
            "first": min(times).astimezone(tz).strftime("%Y-%m-%d %H:%M")
            if (times := [m.time for m in msgs if m.time])
            else None,
            "last": max(times).astimezone(tz).strftime("%Y-%m-%d %H:%M") if times else None,
            "chunker": CHAT_CHUNKER_VERSION,  # under "chat": pages' own "chunker" is the page chunker's version
        },
    }
    n_embed = min(len(chunks), s.max_embed_chunks) if strategy == "rag" and embed else 0
    if strategy == "rag" and not embed:
        metadata["keyword_only"] = True

    vectors, embed_ms, embed_info = None, None, None
    scan_task = asyncio.create_task(_scan_chunks(chunks)) if s.defense_guard else None
    try:
        if n_embed:
            t0 = time.perf_counter()
            part, model = await _embed_with_fallback([embedding_text(c, title) for c in chunks[:n_embed]], url)
            vectors = part + [None] * (len(chunks) - n_embed)
            embed_ms = round((time.perf_counter() - t0) * 1000)
            embed_info = (model, get_embedder(model).dim)
            if n_embed < len(chunks):
                metadata["embedded_chunks"] = n_embed
    except BaseException:
        if scan_task:
            scan_task.cancel()
        raise
    if scan_task:
        metadata["injection_scan"] = await scan_task

    page = PageRecord(
        id="",
        url=url,
        title=title,
        content_hash=content_hash,
        source_type="chat",
        markdown=markdown,
        n_tokens=n_tokens,
        n_chunks=len(chunks),
        strategy=strategy,
        metadata=metadata,
    )
    stored = await repo.insert_page(page, chunks, vectors, embed_info)
    await repo.insert_chat_messages(stored.id, msgs)
    log.info(
        "chat %s: %d messages, %d people, %d chunks, %s, model %s",
        site,
        len(msgs),
        len(participants),
        len(chunks),
        strategy,
        embed_info and embed_info[0],
    )
    return IngestResult(stored, cached=False, embed_ms=embed_ms)
