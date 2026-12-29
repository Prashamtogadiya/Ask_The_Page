"""The knowledge graph of conversations (PROJECT_PLAN.md §24.7, C4), behind a small interface: Neo4j in production
(app/graph/neo4j_store.py, Bolt + Cypher, so a Bolt/Cypher database such as HydraDB could stand in), an in-memory
graph for tests. Off when no graph database is configured: chats are still asked about, without the graph.

Model (every node carries `owner` and `thread`, and every query filters on both: one user's graph never answers
another's question):

    (:Thread {id, title, site})
    (:Person {key, name, me})           -[:IN_THREAD]->(:Thread)
    (:Message {no, time, session, chunk}) (text stays in Postgres: one copy of what people wrote)
    (:Session {no, start, end, summary})
    (:Topic {key, name, community})     (:Decision {key, text})     (:Entity {key, name, kind})

    (Person)-[:SENT]->(Message)-[:NEXT]->(Message)      (Message)-[:REPLIES_TO]->(Message)
    (Message)-[:MENTIONS]->(Person)                     (Message)-[:IN_SESSION]->(Session)
    (Session)-[:ABOUT]->(Topic)   (Message)-[:ABOUT]->(Topic)   (Topic)-[:CO_OCCURS {weight}]-(Topic)
    (Person)-[:DECIDED]->(Decision)-[:IN_SESSION]->(Session)    (Decision)-[:FROM]->(Message)
    (Message)-[:NAMES]->(Entity)   (Entity)-[:IS]->(Person)     (a person talked about who is also in the chat)

Structure comes from the data (no model); sessions' summaries, topics, decisions and entities come from one helper
call per session (app/graph/extract.py); communities of topics (GDS Leiden) are the "main discussions".
"""

from dataclasses import dataclass, field
from typing import Protocol


@dataclass
class ThreadGraph:
    """Everything written for one conversation (replaces what was there)."""

    thread: str  # the chat's page id
    owner: str
    title: str
    site: str
    people: list[dict] = field(default_factory=list)  # {key, name, me}
    messages: list[dict] = field(default_factory=list)  # {no, sender_key, time, session, chunk}
    replies: list[tuple[int, int]] = field(default_factory=list)  # (message no, the no it replies to)
    mentions: list[tuple[int, str]] = field(default_factory=list)  # (message no, person key)
    sessions: list[dict] = field(default_factory=list)  # {no, start, end, summary}
    topics: list[dict] = field(default_factory=list)  # {key, name, sessions: [no], messages: [no]}
    decisions: list[dict] = field(default_factory=list)  # {key, text, session, by: [person key], message}
    entities: list[dict] = field(default_factory=list)  # {key, name, kind, messages: [no], person: key|None}


class GraphStore(Protocol):
    name: str

    async def ping(self) -> bool: ...
    async def write_thread(self, g: ThreadGraph) -> None: ...
    async def detect_communities(self, owner: str, thread: str) -> int: ...  # number of communities
    async def delete_thread(self, owner: str, thread: str) -> None: ...
    async def delete_owner(self, owner: str) -> None: ...
    async def query(self, owner: str, thread: str, name: str, params: dict | None = None) -> list[dict]: ...
    async def close(self) -> None: ...


# The read-only questions the agent may ask the graph (C5 tools): fixed templates, never text-to-Cypher.
QUERIES = (
    "people",  # each person: messages sent, replies given and received
    "reply_pairs",  # who replies to whom, how often
    "decisions",  # what was decided, by whom, when (optional: topic)
    "topics",  # topics with their community, how many sessions and messages, first and last time
    "discussions",  # communities of topics (the main discussions) with their sessions' summaries
    "person_topics",  # what one person talks about (param: person key)
    "sessions",  # each session's time span and summary
    "entities",  # things named in the chat, and who in the chat they are
)

_store: GraphStore | None = None


def get_graph_store() -> GraphStore | None:
    return _store


def set_graph_store(store: GraphStore | None) -> None:
    global _store
    _store = store


def person_key(name: str) -> str:
    """How a name is matched: case and spacing don't matter."""
    return " ".join(name.casefold().split())
