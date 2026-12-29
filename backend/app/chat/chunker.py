"""Structured chunking for conversations (C2). No model involved.

A chunk is a run of WHOLE messages: a message never loses its sender or time, so "who said X?" can be answered
from any chunk. A new chunk starts at a new session (a gap of more than SESSION_GAP between two messages) or
when the token budget is reached. Every message is one line:

    [2026-12-20 14:03] Riya Sharma: Dinner at 8?
    [2026-12-20 14:05] You (replying to Riya Sharma: "Dinner at 8?"): Yes, see you @Amit

Privacy (C6): email addresses and phone numbers in the text are masked here, before anything is stored, embedded
or sent to a model; a phone number shown as a sender's name (WhatsApp, for someone not in contacts) keeps only its
last 4 digits, enough to tell two people apart. Names stay: they are what the questions are about.
"""

import datetime as dt
import re
from dataclasses import dataclass, field
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.ingestion.chunk import Chunk
from app.tokens import count_tokens

SESSION_GAP = dt.timedelta(hours=3)
CHUNK_TOKENS = 350  # small: who-said questions need the right few messages, not a page of them
MAX_MESSAGE_TOKENS = 600  # a longer message (a pasted email) is split, every piece keeping its sender and time

_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
# international (+91 98765 43210, +1 (555) 123-4567), 10 digits in a row, or 555-123-4567: not dates, amounts or ids
_PHONE = re.compile(
    r"(?<![\w+])(?:\+\d[\d\s().-]{7,17}\d|\(\d{3}\)\s?\d{3}[-.\s]\d{4}|\d{3}[-.\s]\d{3}[-.\s]\d{4}|\d{10})(?!\w)"
)


def _digits(s: str) -> str:
    return re.sub(r"\D", "", s)


def mask_text(text: str) -> str:
    text = _EMAIL.sub("[email hidden]", text)
    return _PHONE.sub(
        lambda m: f"[phone ending {_digits(m.group())[-2:]}]" if len(_digits(m.group())) >= 8 else m.group(), text
    )


def mask_sender(name: str) -> str:
    """A name that is only a phone number → "Number ending 3210"; real names unchanged."""
    if re.fullmatch(r"[+\d\s().-]{8,}", name.strip()) and len(_digits(name)) >= 8:
        return f"Number ending {_digits(name)[-4:]}"
    return mask_text(name).strip() or "Unknown"


@dataclass
class ChatMsg:
    no: int
    id: str
    sender: str
    text: str
    time: dt.datetime | None = None
    time_text: str = ""
    from_me: bool = False
    reply_sender: str | None = None
    reply_text: str | None = None
    mentions: list[str] = field(default_factory=list)
    attachments: list[str] = field(default_factory=list)
    chunk_no: int = -1  # set by chunk_chat


def parse_time(value: str | None) -> dt.datetime | None:
    if not value:
        return None
    try:
        t = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=dt.UTC)


def zone(name: str | None) -> dt.tzinfo:
    """The user's time zone (the panel sends it): times read as they saw them. UTC if unknown."""
    try:
        return ZoneInfo(name) if name else dt.UTC
    except (ZoneInfoNotFoundError, ValueError):
        return dt.UTC


def _short(text: str, n: int) -> str:
    text = " ".join(text.split())
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"


def message_line(m: ChatMsg, tz: dt.tzinfo, text: str | None = None, cont: bool = False) -> str:
    stamp = m.time.astimezone(tz).strftime("%Y-%m-%d %H:%M") if m.time else (m.time_text or "time unknown")
    who = m.sender + (" (continued)" if cont else "")
    if m.reply_text and not cont:
        who += f' (replying to {m.reply_sender or "a message"}: "{_short(m.reply_text, 80)}")'
    body = (text if text is not None else m.text).replace("\n", " / ")  # one message, one line
    if m.attachments and not cont:
        body = (body + " " if body else "") + f"[{', '.join(m.attachments)}]"
    return f"[{stamp}] {who}: {body}"


def _pieces(m: ChatMsg, tz: dt.tzinfo) -> list[str]:
    """A message as one line, or several for a very long one (each with its sender and time)."""
    line = message_line(m, tz)
    if count_tokens(line) <= MAX_MESSAGE_TOKENS:
        return [line]
    out, cur = [], ""
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", m.text):
        if cur and count_tokens(cur + " " + sentence) > MAX_MESSAGE_TOKENS * 0.8:
            out.append(cur)
            cur = sentence
        else:
            cur = f"{cur} {sentence}".strip()
    if cur:
        out.append(cur)
    return [message_line(m, tz, piece, cont=i > 0) for i, piece in enumerate(out)]


def sessions(messages: list[ChatMsg]) -> list[list[ChatMsg]]:
    """Runs of messages without a gap of more than SESSION_GAP (messages without a time stay with the last run)."""
    out: list[list[ChatMsg]] = []
    last: dt.datetime | None = None
    for m in messages:
        if not out or (m.time and last and m.time - last > SESSION_GAP):
            out.append([])
        out[-1].append(m)
        if m.time:
            last = m.time
    return out


def _span(ms: list[ChatMsg], tz: dt.tzinfo) -> str:
    times = [m.time for m in ms if m.time]
    if not times:
        return ""
    a, b = min(times).astimezone(tz), max(times).astimezone(tz)
    return a.strftime("%Y-%m-%d %H:%M") + (
        "" if a == b else " to " + (b.strftime("%H:%M") if a.date() == b.date() else b.strftime("%Y-%m-%d %H:%M"))
    )


def chunk_chat(title: str, messages: list[ChatMsg], tz: dt.tzinfo) -> list[Chunk]:
    """Chunks of whole messages, never across sessions. Sets each message's chunk_no."""
    chunks: list[Chunk] = []

    def flush(ms: list[ChatMsg], lines: list[str], session_no: int) -> None:
        if not lines:
            return
        no = len(chunks)
        for m in ms:
            m.chunk_no = no if m.chunk_no < 0 else m.chunk_no  # a split message: its first chunk
        content = "\n".join(lines)
        senders = list(dict.fromkeys(m.sender for m in ms))
        times = [m.time for m in ms if m.time]
        chunks.append(
            Chunk(
                chunk_no=no,
                heading_path=f"{title} > session {session_no + 1}" + (f" ({_span(ms, tz)})" if _span(ms, tz) else ""),
                content=content,
                token_count=count_tokens(content),
                meta={
                    "kind": "chat",
                    "senders": senders,
                    "start": min(times).isoformat() if times else None,
                    "end": max(times).isoformat() if times else None,
                    "first_msg": ms[0].no,
                    "last_msg": ms[-1].no,
                    "session": session_no,
                },
            )
        )

    for s_no, session in enumerate(sessions(messages)):
        ms: list[ChatMsg] = []
        lines: list[str] = []
        tokens = 0
        for m in session:
            for piece in _pieces(m, tz):
                n = count_tokens(piece)
                if lines and tokens + n > CHUNK_TOKENS:
                    flush(ms, lines, s_no)
                    ms, lines, tokens = [], [], 0
                if not ms or ms[-1] is not m:
                    ms.append(m)
                lines.append(piece)
                tokens += n
        flush(ms, lines, s_no)
    return chunks


def transcript(title: str, site: str, messages: list[ChatMsg], tz: dt.tzinfo) -> str:
    """The whole conversation as text (the page's markdown: used whole for short chats, and for its hash)."""
    head = f"# {title}\n\n{site.capitalize()} conversation, {len(messages)} messages.\n\n"
    return head + "\n".join(line for m in messages for line in _pieces(m, tz))
