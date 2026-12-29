"""Building a conversation's graph (C4), as a background job after the chat is stored: questions are answered
straight away from the chunks; the graph adds structure (who replies to whom, topics, decisions) when it's ready.

Structure needs no model: people, messages, sessions, replies (matched from the quoted text: sites give the
quote, not the id) and mentions. Meaning comes from one helper call per session (app/graph/extract.py), in order,
each told the topic names found so far (so one subject keeps one name across days); a session the helper couldn't
read is left without topics rather than failing the whole graph.
Topics and entities are merged across sessions by name; names in decisions and entities are matched to the
chat's people. Then communities of topics (GDS Leiden) group them into the main discussions."""

import asyncio
import logging
from collections.abc import Iterable

from app.agent.providers import ProviderError
from app.chat.chunker import ChatMsg, parse_time, sessions
from app.graph.extract import MAX_SESSION_LINES, SessionFacts, extract_session, norm_key
from app.graph.store import ThreadGraph, get_graph_store, person_key
from app.jobs import JobContext, JobError, handler
from app.principal import current_owner
from app.repository import get_repository

log = logging.getLogger("askthepage.graph")

MAX_SESSIONS = 60  # the newest sessions get topics and decisions (each is one helper call)
RATE_LIMIT_TRIES = 4  # a free helper model allows ~10 calls a minute: a long chat waits for it, it isn't skipped
MAX_WAIT_S = 65.0


async def _extract_waiting(title: str, lines: list[str], known: list[str]) -> SessionFacts:
    """One session's extraction; a rate limit is waited out (a background job has time), anything else raised."""
    for attempt in range(RATE_LIMIT_TRIES):
        try:
            return await extract_session(title, lines, known)
        except ProviderError as e:
            if e.kind != "rate_limit" or attempt == RATE_LIMIT_TRIES - 1:
                raise
            await asyncio.sleep(min(MAX_WAIT_S, (e.retry_after or 10.0) + 1.0))
    raise RuntimeError("unreachable")


def resolver(people: list[dict]):
    """A name as written in a message or by the model → one of the chat's people (key), or None.
    Exact, else a unique first-name or prefix match ("Riya" → "Riya Sharma")."""
    keys = [p["key"] for p in people]

    def resolve(name: str | None) -> str | None:
        k = person_key(name or "").lstrip("@")
        if not k:
            return None
        if k in keys:
            return k
        hits = [x for x in keys if x.split(" ")[0] == k.split(" ")[0] or x.startswith(k)]
        return hits[0] if len(hits) == 1 else None

    return resolve


def _norm_text(t: str) -> str:
    return " ".join(t.casefold().split())


def match_replies(rows: list[dict], resolve) -> list[tuple[int, int]]:
    """Each reply → the message it quotes: the latest earlier message by the quoted sender (when known) whose text
    starts with the quote (sites shorten long quotes), searched back at most 500 messages."""
    out = []
    for i, r in enumerate(rows):
        quote = _norm_text(r.get("reply_to_text") or "")
        if not quote:
            continue
        who = resolve(r.get("reply_to_sender"))
        head = quote.rstrip("…").strip()[:60]
        for j in range(i - 1, max(-1, i - 501), -1):
            c = rows[j]
            if who and person_key(c["sender"]) != who:
                continue
            body = _norm_text(c["body"])
            if head and (body.startswith(head) or head in body):
                out.append((r["msg_no"], c["msg_no"]))
                break
    return out


def _windows(session: list[dict]) -> Iterable[list[dict]]:
    for i in range(0, len(session), MAX_SESSION_LINES):
        yield session[i : i + MAX_SESSION_LINES]


def _line(r: dict) -> str:
    return (
        f"#{r['msg_no']} [{r['sent_at'] or r['time_text'] or '?'}] {r['sender']}: {' / '.join(r['body'].splitlines())}"
    )


async def build_thread_graph(page_id: str, progress=None) -> dict:
    repo = get_repository()
    page = await repo.get_page(page_id)
    if page is None or page.source_type != "chat":
        raise JobError("not_found", "That conversation is gone.")
    store = get_graph_store()
    if store is None or not await store.ping():
        raise JobError("graph_off", "The graph database isn't available.")
    rows = await repo.chat_messages(page_id, limit=5000)
    if not rows:
        raise JobError("empty", "No messages in that conversation.")

    # 1. structure, from the data
    order: dict[str, dict] = {}
    for r in rows:
        p = order.setdefault(
            person_key(r["sender"]), {"key": person_key(r["sender"]), "name": r["sender"], "me": False}
        )
        p["me"] = p["me"] or bool(r["from_me"])
    people = list(order.values())
    resolve = resolver(people)
    msgs = [
        ChatMsg(no=r["msg_no"], id=r["msg_id"], sender=r["sender"], text=r["body"], time=parse_time(r["sent_at"]))
        for r in rows
    ]
    session_of: dict[int, int] = {}
    session_rows: list[list[dict]] = []
    by_no = {r["msg_no"]: r for r in rows}
    for s_no, sess in enumerate(sessions(msgs)):
        session_rows.append([by_no[m.no] for m in sess])
        for m in sess:
            session_of[m.no] = s_no
    g = ThreadGraph(
        thread=page_id, owner=current_owner(), title=page.title, site=page.metadata.get("chat", {}).get("site", "chat")
    )
    g.people = people
    g.messages = [
        {
            "no": r["msg_no"],
            "sender_key": person_key(r["sender"]),
            "time": r["sent_at"],
            "session": session_of[r["msg_no"]],
            "chunk": r["chunk_no"],
        }
        for r in rows
    ]
    g.replies = match_replies(rows, resolve)
    g.mentions = sorted({(r["msg_no"], k) for r in rows for name in r["mentions"] if (k := resolve(name))})
    g.sessions = [
        {
            "no": i,
            "start": next((r["sent_at"] for r in s if r["sent_at"]), None),
            "end": next((r["sent_at"] for r in reversed(s) if r["sent_at"]), None),
            "summary": None,
        }
        for i, s in enumerate(session_rows)
    ]

    # 2. meaning, one helper call per session (window), in order; the newest sessions when there are many
    todo = [(i, w) for i in range(len(session_rows))[-MAX_SESSIONS:] for w in _windows(session_rows[i])]
    done = 0
    failed = 0
    names: list[str] = []  # topic names so far, offered to the next session

    async def read(i: int, window: list[dict]) -> tuple[int, list[dict], SessionFacts | None]:
        """One session (window), after the ones before it: it sees the topic names they used."""
        nonlocal done, failed
        try:
            facts = await _extract_waiting(page.title, [_line(r) for r in window], names)
        except ProviderError as e:
            if e.kind in ("auth", "missing_key", "billing"):  # every session would fail the same way
                raise
            log.warning("session %d of %s unread (%s)", i, page_id, e.kind)
            facts, failed = None, failed + 1
        except Exception as e:  # an unparsable reply: this session stays without topics
            log.warning("session %d of %s unread (%s)", i, page_id, type(e).__name__)
            facts, failed = None, failed + 1
        if facts is not None:
            known = {norm_key(n) for n in names}
            names.extend(t.name.strip() for t in facts.topics if t.name.strip() and norm_key(t.name) not in known)
        done += 1
        if progress:
            progress(done, len(todo), "reading the conversation's topics and decisions")
        return i, window, facts

    results = [await read(i, w) for i, w in todo]
    if todo and failed == len(todo):
        raise JobError("extraction_failed", "The helper model couldn't read the conversation; try again later.")

    topics: dict[str, dict] = {}
    entities: dict[str, dict] = {}
    summaries: dict[int, list[str]] = {}
    for i, window, facts in results:
        if facts is None:
            continue
        valid = {r["msg_no"] for r in window}
        summaries.setdefault(i, []).append(facts.summary.strip())
        for t in facts.topics:
            key = norm_key(t.name)
            if not key:
                continue
            tp = topics.setdefault(key, {"key": key, "name": t.name.strip(), "sessions": set(), "messages": set()})
            tp["sessions"].add(i)
            tp["messages"] |= {n for n in t.messages if n in valid}
        for d in facts.decisions:
            g.decisions.append(
                {
                    "key": f"d{len(g.decisions)}",
                    "text": d.text.strip(),
                    "session": i,
                    "by": sorted({k for name in d.decided_by if (k := resolve(name))}),
                    "message": d.message if d.message in valid else None,
                }
            )
        for e in facts.entities:
            key = norm_key(e.name)
            if not key:
                continue
            en = entities.setdefault(
                key,
                {
                    "key": key,
                    "name": e.name.strip(),
                    "kind": e.kind.strip().lower() or "other",
                    "messages": set(),
                    "person": None,
                },
            )
            en["messages"] |= {n for n in e.messages if n in valid}
            if en["kind"] == "person" and en["person"] is None:
                en["person"] = resolve(e.name)
    for s in g.sessions:
        s["summary"] = " ".join(summaries.get(s["no"], [])) or None
    g.topics = [{**t, "sessions": sorted(t["sessions"]), "messages": sorted(t["messages"])} for t in topics.values()]
    g.entities = [{**e, "messages": sorted(e["messages"])} for e in entities.values()]

    # 3. write, then group the topics into discussions
    await store.write_thread(g)
    communities = await store.detect_communities(g.owner, page_id) if g.topics else 0
    return {
        "people": len(people),
        "messages": len(rows),
        "sessions": len(g.sessions),
        "replies": len(g.replies),
        "topics": len(g.topics),
        "decisions": len(g.decisions),
        "entities": len(g.entities),
        "communities": communities,
        "sessions_unread": failed,
    }


@handler("chat.graph")
async def chat_graph_job(ctx: JobContext) -> dict:
    return await build_thread_graph(ctx.job.payload["page_id"], ctx.progress)


@handler("chat.graph.delete")
async def chat_graph_delete_job(ctx: JobContext) -> dict:
    """A forgotten chat whose graph couldn't be deleted at once (Neo4j down): retried until it is."""
    store = get_graph_store()
    if store is None:
        return {"deleted": False}
    if not await store.ping():
        raise RuntimeError("graph database unavailable")  # retried later
    p = ctx.job.payload
    if p.get("thread"):
        await store.delete_thread(current_owner(), p["thread"])
    else:
        await store.delete_owner(current_owner())
    return {"deleted": True}
