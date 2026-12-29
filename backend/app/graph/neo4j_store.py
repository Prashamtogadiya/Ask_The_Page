"""The graph in Neo4j (Bolt + Cypher). Writes replace a thread's whole graph in one transaction; reads are the fixed
templates in QUERIES (read transactions, parameters only: no text from a model or a user ever becomes Cypher).
Communities: GDS Leiden on the topics' co-occurrence graph, falling back to label propagation without GDS."""

import logging

from neo4j import AsyncGraphDatabase

from app.graph.memory_store import MemoryGraph, co_occurrence
from app.graph.store import QUERIES, ThreadGraph

log = logging.getLogger("askthepage.graph")

LABELS = ("Person", "Message", "Session", "Topic", "Decision", "Entity")
INDEXES = [
    "CREATE INDEX thread_id IF NOT EXISTS FOR (t:Thread) ON (t.id)",
    *[f"CREATE INDEX {lbl.lower()}_thread IF NOT EXISTS FOR (n:{lbl}) ON (n.thread)" for lbl in LABELS],
    "CREATE INDEX message_no IF NOT EXISTS FOR (n:Message) ON (n.thread, n.no)",
    "CREATE INDEX person_key IF NOT EXISTS FOR (n:Person) ON (n.thread, n.key)",
    "CREATE INDEX session_no IF NOT EXISTS FOR (n:Session) ON (n.thread, n.no)",
    "CREATE INDEX topic_key IF NOT EXISTS FOR (n:Topic) ON (n.thread, n.key)",
]

_WRITE = [
    # the thread and its people
    """CREATE (t:Thread {id: $thread, owner: $owner, title: $title, site: $site})
       WITH t UNWIND $people AS p
       CREATE (x:Person {thread: $thread, owner: $owner, key: p.key, name: p.name, me: p.me, order: p.order})
       CREATE (x)-[:IN_THREAD]->(t)""",
    # sessions, then messages: who sent each, in which session
    """UNWIND $sessions AS s
       CREATE (:Session {thread: $thread, owner: $owner, no: s.no, start: s.start, end: s.end, summary: s.summary})""",
    """UNWIND $messages AS m
       MATCH (x:Person {thread: $thread, key: m.sender_key})
       MATCH (s:Session {thread: $thread, no: m.session})
       CREATE (n:Message {thread: $thread, owner: $owner, no: m.no, time: m.time, session: m.session, chunk: m.chunk})
       CREATE (x)-[:SENT]->(n) CREATE (n)-[:IN_SESSION]->(s)""",
    """UNWIND $next AS p
       MATCH (a:Message {thread: $thread, no: p[0]}) MATCH (b:Message {thread: $thread, no: p[1]})
       CREATE (a)-[:NEXT]->(b)""",
    """UNWIND $replies AS r
       MATCH (a:Message {thread: $thread, no: r[0]}) MATCH (b:Message {thread: $thread, no: r[1]})
       CREATE (a)-[:REPLIES_TO]->(b)""",
    """UNWIND $mentions AS r
       MATCH (a:Message {thread: $thread, no: r[0]}) MATCH (x:Person {thread: $thread, key: r[1]})
       CREATE (a)-[:MENTIONS]->(x)""",
    # what the sessions were about (helper model): topics, decisions, entities
    """UNWIND $topics AS t
       CREATE (tp:Topic {thread: $thread, owner: $owner, key: t.key, name: t.name})
       WITH tp, t
       CALL (tp, t) {
         UNWIND t.sessions AS sno MATCH (s:Session {thread: $thread, no: sno}) CREATE (s)-[:ABOUT]->(tp)
       }
       CALL (tp, t) {
         UNWIND t.messages AS mno MATCH (m:Message {thread: $thread, no: mno}) CREATE (m)-[:ABOUT]->(tp)
       }""",
    """UNWIND $co AS e
       MATCH (a:Topic {thread: $thread, key: e[0]}) MATCH (b:Topic {thread: $thread, key: e[1]})
       CREATE (a)-[:CO_OCCURS {weight: e[2]}]->(b)""",
    """UNWIND $decisions AS d
       MATCH (s:Session {thread: $thread, no: d.session})
       CREATE (x:Decision {thread: $thread, owner: $owner, key: d.key, text: d.text, session: d.session})
       CREATE (x)-[:IN_SESSION]->(s)
       WITH x, d
       CALL (x, d) { UNWIND d.by AS who MATCH (p:Person {thread: $thread, key: who}) CREATE (p)-[:DECIDED]->(x) }
       CALL (x, d) {
         WITH x, d WHERE d.message IS NOT NULL
         MATCH (m:Message {thread: $thread, no: d.message}) CREATE (x)-[:FROM]->(m)
       }""",
    """UNWIND $entities AS e
       CREATE (x:Entity {thread: $thread, owner: $owner, key: e.key, name: e.name, kind: e.kind})
       WITH x, e
       CALL (x, e) { UNWIND e.messages AS mno MATCH (m:Message {thread: $thread, no: mno}) CREATE (m)-[:NAMES]->(x) }
       CALL (x, e) {
         WITH x, e WHERE e.person IS NOT NULL
         MATCH (p:Person {thread: $thread, key: e.person}) CREATE (x)-[:IS]->(p)
       }""",
]

_READ = {
    "people": """
        MATCH (p:Person {thread: $t, owner: $o})
        CALL (p) { OPTIONAL MATCH (p)-[:SENT]->(m:Message) RETURN count(m) AS messages }
        CALL (p) { OPTIONAL MATCH (p)-[:SENT]->(:Message)-[:REPLIES_TO]->(x:Message) RETURN count(x) AS replies_given }
        CALL (p) {
          OPTIONAL MATCH (p)-[:SENT]->(:Message)<-[:REPLIES_TO]-(y:Message) RETURN count(y) AS replies_received
        }
        RETURN p.name AS person, p.me AS me, messages, replies_given, replies_received
        ORDER BY messages DESC, p.order""",
    "reply_pairs": """
        MATCH (a:Person {thread: $t, owner: $o})-[:SENT]->(:Message)-[:REPLIES_TO]->(:Message)<-[:SENT]-(b:Person)
        WHERE a <> b
        WITH a, b, count(*) AS replies
        RETURN a.name AS from, b.name AS to, replies ORDER BY replies DESC, a.order, b.order""",
    "decisions": """
        MATCH (d:Decision {thread: $t, owner: $o})
        WHERE $topic = '' OR toLower(d.text) CONTAINS toLower($topic)
        OPTIONAL MATCH (p:Person)-[:DECIDED]->(d)
        OPTIONAL MATCH (d)-[:IN_SESSION]->(s:Session)
        OPTIONAL MATCH (d)-[:FROM]->(m:Message)
        WITH d, s, m, p ORDER BY p.order
        WITH d, s, m, collect(p.name) AS by
        RETURN d.text AS decision, by, d.session AS session, s.start AS when, m.no AS message
        ORDER BY coalesce(when, ''), session""",
    "topics": """
        MATCH (tp:Topic {thread: $t, owner: $o})
        OPTIONAL MATCH (s:Session)-[:ABOUT]->(tp)
        WITH tp, collect(DISTINCT s) AS ss
        OPTIONAL MATCH (m:Message)-[:ABOUT]->(tp)
        WITH tp, ss, count(DISTINCT m) AS messages
        WITH tp, ss, messages, [x IN ss WHERE x.start IS NOT NULL | x.start] AS starts,
             [x IN ss WHERE x.end IS NOT NULL | x.end] AS ends
        RETURN tp.name AS topic, tp.community AS community, size(ss) AS sessions, messages,
               reduce(a = null, x IN starts | CASE WHEN a IS NULL OR x < a THEN x ELSE a END) AS first,
               reduce(a = null, x IN ends | CASE WHEN a IS NULL OR x > a THEN x ELSE a END) AS last
        ORDER BY messages DESC, sessions DESC, topic""",
    "discussions": """
        MATCH (tp:Topic {thread: $t, owner: $o})
        OPTIONAL MATCH (m:Message)-[:ABOUT]->(tp)
        WITH tp, collect(DISTINCT m.no) AS msgs
        OPTIONAL MATCH (s:Session)-[:ABOUT]->(tp)
        WITH coalesce(tp.community, -1) AS community, tp, msgs, collect(DISTINCT s) AS ss
        ORDER BY size(msgs) DESC
        WITH community, collect(tp.name) AS topics, apoc_free_flatten(collect(msgs)) AS all_msgs,
             apoc_free_flatten(collect(ss)) AS all_ss
        RETURN community, topics, all_msgs, all_ss""",
    "person_topics": """
        MATCH (p:Person {thread: $t, owner: $o, key: $person})-[:SENT]->(m:Message)-[:ABOUT]->(tp:Topic)
        RETURN tp.name AS topic, count(DISTINCT m) AS messages ORDER BY messages DESC, topic""",
    "sessions": """
        MATCH (s:Session {thread: $t, owner: $o})
        RETURN s.no AS session, s.start AS start, s.end AS end, s.summary AS summary ORDER BY s.no""",
    "entities": """
        MATCH (e:Entity {thread: $t, owner: $o})
        OPTIONAL MATCH (m:Message)-[:NAMES]->(e)
        OPTIONAL MATCH (e)-[:IS]->(p:Person)
        RETURN e.name AS entity, e.kind AS kind, count(DISTINCT m) AS mentions, p.name AS in_chat_as
        ORDER BY mentions DESC, entity""",
}
# Cypher has no built-in "flatten a list of lists" (APOC isn't installed): written out with reduce
_READ["discussions"] = (
    _READ["discussions"]
    .replace("apoc_free_flatten(collect(msgs))", "reduce(acc = [], x IN collect(msgs) | acc + x)")
    .replace("apoc_free_flatten(collect(ss))", "reduce(acc = [], x IN collect(ss) | acc + x)")
)


class Neo4jStore:
    name = "neo4j"

    def __init__(self, uri: str, user: str, password: str) -> None:
        self.driver = AsyncGraphDatabase.driver(
            uri,
            auth=(user, password),
            connection_timeout=5,
            max_connection_pool_size=20,
            connection_acquisition_timeout=10,
        )
        self._ready = False

    async def ping(self) -> bool:
        try:
            await self.driver.verify_connectivity()
        except Exception as e:  # down or unreachable: chats still work, without the graph
            log.warning("Neo4j unreachable (%s)", type(e).__name__)
            return False
        if not self._ready:
            async with self.driver.session() as s:
                for stmt in INDEXES:
                    await s.run(stmt)
            self._ready = True
        return True

    async def close(self) -> None:
        await self.driver.close()

    async def _delete(self, tx, owner: str, thread: str) -> None:
        for lbl in LABELS:
            await tx.run(f"MATCH (n:{lbl} {{thread: $t, owner: $o}}) DETACH DELETE n", t=thread, o=owner)  # noqa: S608
        await tx.run("MATCH (t:Thread {id: $t, owner: $o}) DETACH DELETE t", t=thread, o=owner)

    async def write_thread(self, g: ThreadGraph) -> None:
        nos = sorted(m["no"] for m in g.messages)
        params = {
            "thread": g.thread,
            "owner": g.owner,
            "title": g.title,
            "site": g.site,
            "people": [{**p, "order": i} for i, p in enumerate(g.people)],
            "sessions": g.sessions,
            "messages": g.messages,
            "next": [[a, b] for a, b in zip(nos, nos[1:], strict=False)],
            "replies": [list(r) for r in g.replies],
            "mentions": [list(r) for r in g.mentions],
            "topics": g.topics,
            "co": [[a, b, w] for (a, b), w in co_occurrence(g).items()],
            "decisions": g.decisions,
            "entities": g.entities,
        }

        async def work(tx):
            await self._delete(tx, g.owner, g.thread)  # replace: a re-read chat, or a rebuilt graph
            for stmt in _WRITE:
                await tx.run(stmt, **params)

        async with self.driver.session() as s:
            await s.execute_write(work)

    async def detect_communities(self, owner: str, thread: str) -> int:
        name = f"topics-{thread}"
        try:
            async with self.driver.session() as s:
                edges = await (
                    await s.run(
                        "MATCH (:Topic {thread: $t, owner: $o})-[r:CO_OCCURS]->() RETURN count(r) AS n",
                        t=thread,
                        o=owner,
                    )
                ).single()
                if not edges or edges["n"] == 0:  # nothing links the topics: each is its own discussion
                    rec = await (
                        await s.run(
                            """MATCH (tp:Topic {thread: $t, owner: $o}) WITH tp ORDER BY tp.name
                               WITH collect(tp) AS ts UNWIND range(0, size(ts) - 1) AS i
                               WITH ts[i] AS tp, i SET tp.community = i RETURN count(*) AS n""",
                            t=thread,
                            o=owner,
                        )
                    ).single()
                    return rec["n"] if rec else 0
                await s.run(
                    """MATCH (a:Topic {thread: $t, owner: $o})
                       OPTIONAL MATCH (a)-[r:CO_OCCURS]->(b:Topic {thread: $t, owner: $o})
                       WITH gds.graph.project($g, a, b, {relationshipProperties: r {.weight}},
                                              {undirectedRelationshipTypes: ['*']}) AS g
                       RETURN g.graphName""",
                    t=thread,
                    o=owner,
                    g=name,
                )
                try:
                    rec = await (
                        await s.run(
                            """CALL gds.leiden.write($g, {writeProperty: 'community',
                                                          relationshipWeightProperty: 'weight',
                                                          randomSeed: 42, concurrency: 1})
                               YIELD communityCount RETURN communityCount""",
                            g=name,
                        )
                    ).single()
                finally:
                    await s.run("CALL gds.graph.drop($g, false) YIELD graphName RETURN graphName", g=name)
                return rec["communityCount"] if rec else 0
        except Exception as e:  # no GDS plugin (or it failed): label propagation, written back
            log.warning("GDS communities unavailable (%s): label propagation instead", type(e).__name__)
            return await self._communities_without_gds(owner, thread)

    async def _communities_without_gds(self, owner: str, thread: str) -> int:
        async with self.driver.session() as s:
            topics = [
                r.data()
                async for r in await s.run(
                    "MATCH (tp:Topic {thread: $t, owner: $o}) RETURN tp.key AS key", t=thread, o=owner
                )
            ]
            sessions = [
                r.data()
                async for r in await s.run(
                    "MATCH (s:Session {thread: $t, owner: $o})-[:ABOUT]->(tp:Topic) RETURN s.no AS s, tp.key AS key",
                    t=thread,
                    o=owner,
                )
            ]
            g = ThreadGraph(thread, owner, "", "")
            by: dict[str, list[int]] = {}
            for r in sessions:
                by.setdefault(r["key"], []).append(r["s"])
            g.topics = [
                {"key": t["key"], "name": t["key"], "sessions": by.get(t["key"], []), "messages": []} for t in topics
            ]
            mem = MemoryGraph()
            await mem.write_thread(g)
            n = await mem.detect_communities(owner, thread)
            labels = mem.communities[(owner, thread)]
            await s.run(
                "UNWIND $rows AS r MATCH (tp:Topic {thread: $t, owner: $o, key: r[0]}) SET tp.community = r[1]",
                rows=[[k, v] for k, v in labels.items()],
                t=thread,
                o=owner,
            )
            return n

    async def delete_thread(self, owner: str, thread: str) -> None:
        async with self.driver.session() as s:
            await s.execute_write(self._delete, owner, thread)

    async def delete_owner(self, owner: str) -> None:
        async with self.driver.session() as s:
            for lbl in (*LABELS, "Thread"):
                await s.run(f"MATCH (n:{lbl} {{owner: $o}}) DETACH DELETE n", o=owner)  # noqa: S608

    async def query(self, owner: str, thread: str, name: str, params: dict | None = None) -> list[dict]:
        if name not in QUERIES:
            raise ValueError(f"unknown graph query {name!r}")
        p = {"t": thread, "o": owner, "topic": "", "person": "", **(params or {})}

        async def work(tx):
            return [r.data() async for r in await tx.run(_READ[name], **p)]

        async with self.driver.session() as s:
            rows = await s.execute_read(work)
        if name == "discussions":  # group in Python, exactly as the memory store does
            out = []
            for r in rows:
                sessions = {x["no"]: x for x in r["all_ss"]}
                out.append(
                    {
                        "community": r["community"],
                        "topics": r["topics"],
                        "messages": len(set(r["all_msgs"])),
                        "summaries": [sessions[n]["summary"] for n in sorted(sessions) if sessions[n].get("summary")][
                            :8
                        ],
                    }
                )
            return sorted(out, key=lambda r: -r["messages"])
        return rows
