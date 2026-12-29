"""Looking things up in a conversation's records before answering (C5).

Searching the chunks finds what a chat says about something; it can't count, list one person's messages on one
day, or say what was decided across a month. For those the helper model picks up to three lookups from fixed tools
(never free SQL or Cypher), they run, and their results join the excerpts:

    messages        one person's messages, a time window, or messages containing a phrase  (Postgres)
    people          how many messages each person sent, first and last time; replies given and received
    decisions       what was decided, by whom, when (optionally about a topic)            (graph)
    topics          the subjects discussed, how much and when                              (graph)
    discussions     the main discussions (communities of topics) with their summaries     (graph)
    reply_pairs     who replies to whom                                                    (graph)
    person_topics   what one person talks about                                            (graph)

Messages found pull in the chunks that hold them (cited like any excerpt: the citation leads to the message);
counts and graph results become one "conversation records" excerpt. Everything stays untrusted text in the prompt.
"""

import datetime as dt
import logging
import re
from dataclasses import dataclass
from typing import Literal

from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import BaseModel, Field

from app.chat.chunker import zone
from app.graph.build import resolver
from app.graph.store import get_graph_store, person_key
from app.principal import current_owner
from app.repository import ChunkRecord, PageRecord, get_repository
from app.tokens import count_tokens

log = logging.getLogger("askthepage.chat")

MAX_LOOKUPS = 3
MAX_MESSAGES = 40  # per lookup
MAX_EXTRA_CHUNKS = 8
GRAPH_TOOLS = ("decisions", "topics", "discussions", "reply_pairs", "person_topics")


class Lookup(BaseModel):
    tool: Literal["messages", "people", "decisions", "topics", "discussions", "reply_pairs", "person_topics"]
    sender: str | None = Field(default=None, description="messages, person_topics: the person, as the user named them")
    since: str | None = Field(
        default=None, description="messages: from this date or time (YYYY-MM-DD or YYYY-MM-DDTHH:MM)"
    )
    until: str | None = Field(default=None, description="messages: up to and including this date (YYYY-MM-DD) or time")
    contains: str | None = Field(default=None, description="messages: a word or phrase the messages must contain")
    newest: bool = Field(default=False, description="messages: the most recent ones first (e.g. 'last thing X said')")
    topic: str | None = Field(default=None, description="decisions: only those about this subject")


class LookupPlan(BaseModel):
    lookups: list[Lookup] = Field(default_factory=list, max_length=MAX_LOOKUPS, description="empty when none helps")


PLAN_PROMPT = """You decide which records of a chat conversation to look up before a question about it is answered.
Lookups (at most 3; none if the question is about the content and plain search will find it):
- messages: one person's messages, messages in a time window, or containing a phrase. Use for "what did X say",
  "what did we discuss on Monday", "when did anyone mention Y", "the last thing X said" (newest=true).
- people: per-person message counts and activity. Use for "who sent the most", "how many messages",
  "who is most active".
- decisions: what was decided or agreed (topic narrows it). Use for "what did we decide", "what was agreed about Y".
- topics / discussions: the subjects / main discussions. Use for "what were the main topics", "what do we talk about".
- reply_pairs: who replies to whom. person_topics: what one person talks about.
Dates: today is {today} ({weekday}) in the user's time zone; the chat runs from {first} to {last}. Turn "yesterday",
"on Monday", "last week" into since/until dates.
People in the chat: {people}.{days}"""


def plan_messages(question: str, page: PageRecord) -> list:
    chat = page.metadata.get("chat", {})
    tz = zone(chat.get("timezone"))
    now = dt.datetime.now(tz)
    system = PLAN_PROMPT.format(
        today=now.date().isoformat(),
        weekday=now.strftime("%A"),
        first=chat.get("first") or "unknown",
        last=chat.get("last") or "unknown",
        people=", ".join(chat.get("participants", [])[:40]),
        days="".join(f"\nIn this question {d.name} is {d.date.isoformat()}." for d in days_meant(question, page)),
    )
    return [SystemMessage(system), HumanMessage(f"Question: {question}")]


_DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_DAY = re.compile(
    r"\b(?:(since|after|before|until|till|from|by|next|every|each|coming)\s+)?(" + "|".join(_DAYS) + r")\b", re.I
)


@dataclass(frozen=True)
class DayMeant:
    name: str  # as in the question: "Saturday"
    date: dt.date
    exact: bool  # "on Saturday"; False: one end of a window ("since Saturday")


def days_meant(question: str, page: PageRecord) -> list[DayMeant]:
    """The dates of the weekdays a question names, worked out here: the helper model took "Saturday" for a Thursday.
    The most recent one, counting back from today, or from the chat's last message when the chat ended over a week
    ago. "Every Saturday" and "next Saturday" are no date in the past."""
    chat = page.metadata.get("chat", {})
    tz = zone(chat.get("timezone"))
    anchor = dt.datetime.now(tz).date()
    try:
        last = dt.datetime.fromisoformat(chat.get("last") or "").astimezone(tz).date()
        if (anchor - last).days > 7:
            anchor = last
    except ValueError:
        pass
    out: dict[str, DayMeant] = {}
    for before, name in _DAY.findall(question):
        before, name = before.lower(), name.capitalize()
        if before in ("next", "every", "each", "coming") or name in out:
            continue
        back = (anchor.weekday() - _DAYS.index(name.lower())) % 7
        out[name] = DayMeant(name, anchor - dt.timedelta(days=back), exact=not before)
    return list(out.values())


def named_day(day: dt.date | str) -> str:
    """'2026-12-26 (Saturday)': models are unsure which weekday a date is, so it's spelled out. Anything that isn't
    a plain date stays as it is."""
    try:
        d = day if isinstance(day, dt.date) else dt.date.fromisoformat(day.strip())
    except ValueError:
        return str(day)
    return f"{d.isoformat()} ({d.strftime('%A')})"


def parse_when(value: str | None, tz: dt.tzinfo, *, end: bool) -> dt.datetime | None:
    """'2026-12-21' (a day: its start, or for `until` the start of the next day) or '2026-12-21T14:00' → aware."""
    if not value:
        return None
    try:
        if len(value.strip()) == 10:
            d = dt.date.fromisoformat(value.strip())
            t = dt.datetime.combine(d + dt.timedelta(days=1 if end else 0), dt.time(), tz)
        else:
            t = dt.datetime.fromisoformat(value.strip())
            t = t if t.tzinfo else t.replace(tzinfo=tz)
    except ValueError:
        return None
    return t


def _stamp(iso: str | None, tz: dt.tzinfo) -> str:
    if not iso:
        return "time unknown"
    return dt.datetime.fromisoformat(iso).astimezone(tz).strftime("%Y-%m-%d %H:%M")


class ChatRecords:
    """Runs lookups for one chat; collects the chunk numbers of messages found and the lines of other results."""

    def __init__(self, page: PageRecord) -> None:
        self.page = page
        chat = page.metadata.get("chat", {})
        self.tz = zone(chat.get("timezone"))
        self.resolve = resolver([{"key": person_key(p)} for p in chat.get("participants", [])])
        self.names = {person_key(p): p for p in chat.get("participants", [])}
        self.chunk_nos: list[int] = []
        self.lines: list[str] = []
        self.done: list[str] = []
        self._chunk_by_msg: dict[int, int] | None = None

    def _person(self, name: str | None) -> str | None:
        k = self.resolve(name)
        return self.names.get(k) if k else None

    async def run(self, lk: Lookup) -> None:
        repo, store, pid = get_repository(), get_graph_store(), self.page.id
        if lk.tool == "messages":
            who = self._person(lk.sender) if lk.sender else None
            if lk.sender and not who:
                self.lines.append(f"No one called {lk.sender!r} is in this chat.")
                return
            rows = await repo.chat_messages(
                pid,
                senders=[who] if who else None,
                since=parse_when(lk.since, self.tz, end=False),
                until=parse_when(lk.until, self.tz, end=True),
                contains=(lk.contains or "").strip() or None,
                newest=lk.newest,
                limit=5000,  # all that match: the count is exact; only the first few become excerpts
            )
            total, rows = len(rows), rows[:MAX_MESSAGES]
            parts = [
                f"by {who}" if who else "",
                f"from {named_day(lk.since)}" if lk.since else "",
                f"to {named_day(lk.until)}" if lk.until else "",
                f"containing {lk.contains!r}" if lk.contains else "",
            ]
            what = " ".join(x for x in parts if x) or "(all)"
            self.done.append(f"messages {what}: {total}")
            shown = (
                f"; the excerpts hold the {'newest' if lk.newest else 'first'} {MAX_MESSAGES}"
                if total > MAX_MESSAGES
                else ""
            )
            self.lines.append(f"Messages {what}: exactly {total} in the chat{shown}.")
            for r in rows:
                if r["chunk_no"] not in self.chunk_nos:
                    self.chunk_nos.append(r["chunk_no"])
            return
        if lk.tool == "people":
            stats = await repo.chat_stats(pid)
            replies = {}
            if store is not None:
                replies = {r["person"]: r for r in await store.query(current_owner(), pid, "people")}
            self.done.append("people")
            self.lines.append(f"Messages per person ({sum(s['messages'] for s in stats)} in all):")
            for s in stats:
                r = replies.get(s["sender"])
                extra = f", replied {r['replies_given']} times, got {r['replies_received']} replies" if r else ""
                first, last = _stamp(s["first"], self.tz), _stamp(s["last"], self.tz)
                self.lines.append(f"- {s['sender']}: {s['messages']} messages, first {first}, last {last}{extra}")
            return
        if store is None:
            self.lines.append("(The conversation's graph isn't available here: topics and decisions can't be listed.)")
            return
        params = {}
        if lk.tool == "decisions" and lk.topic:
            params["topic"] = lk.topic
        if lk.tool == "person_topics":
            k = self.resolve(lk.sender)
            if not k:
                self.lines.append(f"No one called {lk.sender!r} is in this chat.")
                return
            params["person"] = k
        rows = await store.query(current_owner(), pid, lk.tool, params)
        self.done.append(lk.tool)
        if not rows:
            self.lines.append(
                f"{lk.tool.replace('_', ' ').capitalize()}: none recorded (or the graph is still being built)."
            )
            return
        if lk.tool == "decisions":
            self.lines.append("Decisions:")
            for d in rows:
                by = ", ".join(d["by"]) or "someone"
                self.lines.append(f"- {_stamp(d['when'], self.tz)[:10]}: {d['decision']} (by {by})")
                if d.get("message") is not None:
                    await self._chunk_of(d["message"])
        elif lk.tool == "topics":
            self.lines.append("Topics (most discussed first):")
            for tp in rows[:15]:
                span = f"{_stamp(tp['first'], self.tz)[:10]} to {_stamp(tp['last'], self.tz)[:10]}"
                n = tp["sessions"]
                self.lines.append(
                    f"- {tp['topic']}: {tp['messages']} messages, {n} session{'' if n == 1 else 's'}, {span}"
                )
        elif lk.tool == "discussions":
            self.lines.append("Main discussions:")
            for d in rows[:6]:
                self.lines.append(
                    f"- {', '.join(d['topics'][:6])} ({d['messages']} messages): {' '.join(d['summaries'][:3])}"
                )
        elif lk.tool == "reply_pairs":
            self.lines.append("Who replies to whom:")
            self.lines += [f"- {r['from']} → {r['to']}: {r['replies']} replies" for r in rows[:15]]
        elif lk.tool == "person_topics":
            self.lines.append(f"What {self.names.get(params['person'], lk.sender)} talks about:")
            self.lines += [f"- {r['topic']}: {r['messages']} messages" for r in rows[:10]]

    async def _chunk_of(self, msg_no: int) -> None:
        """The chunk that holds a message (a decision's): read once per question, then looked up."""
        if self._chunk_by_msg is None:
            self._chunk_by_msg = {
                r["msg_no"]: r["chunk_no"] for r in await get_repository().chat_messages(self.page.id, limit=5000)
            }
        n = self._chunk_by_msg.get(msg_no)
        if n is not None and n not in self.chunk_nos:
            self.chunk_nos.append(n)

    def records_chunk(self) -> ChunkRecord | None:
        if not self.lines:
            return None
        content = "\n".join(self.lines)
        return ChunkRecord(
            self.page.n_chunks,  # after the chat's own chunks: cited as "the conversation's records"
            "Conversation records (counts, decisions and topics from the whole chat)",
            content,
            count_tokens(content),
            meta={"kind": "chat_records"},
        )


async def plan_lookups(question: str, page: PageRecord) -> LookupPlan:
    """The helper model's choice of lookups for this question (replaced in tests)."""
    from app.agent import llm

    return await llm._structured(LookupPlan, plan_messages(question, page))  # noqa: SLF001


async def look_up(question: str, page: PageRecord, known: list[ChunkRecord]) -> tuple[list[ChunkRecord], list[str]]:
    """→ (extra excerpts: the chunks holding the messages found, then the records; what was looked up)."""
    plan = await plan_lookups(question, page)
    days = days_meant(question, page)
    if not plan.lookups and not days:
        return [], []
    records = ChatRecords(page)
    for d in days:  # the excerpts carry dates, not weekdays: say which date the question is about
        records.lines.append(f"{d.name} in the question is {d.date.isoformat()}.")
    for lk in plan.lookups[:MAX_LOOKUPS]:
        if lk.tool == "messages" and len(days) == 1 and days[0].exact:  # one day was asked about: that day, whole
            lk = lk.model_copy(update={"since": days[0].date.isoformat(), "until": days[0].date.isoformat()})
        try:
            await records.run(lk)
        except Exception as e:  # one lookup failing never blocks the answer
            log.warning("chat lookup %s failed (%s)", lk.tool, type(e).__name__)
    have = {c.chunk_no for c in known}
    wanted = [n for n in records.chunk_nos if n not in have][:MAX_EXTRA_CHUNKS]
    extra: list[ChunkRecord] = []
    if wanted:
        by_no = {c.chunk_no: c for c in await get_repository().all_chunks(page.id)}
        extra = [by_no[n] for n in wanted if n in by_no]
    rec = records.records_chunk()
    return extra + ([rec] if rec else []), records.done
