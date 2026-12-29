"""The graph in memory: tests and offline evals. Same answers as the Neo4j store for every query (the tests run
the same assertions on both where Neo4j is available); communities by label propagation instead of Leiden."""

from collections import Counter, defaultdict

from app.graph.store import QUERIES, ThreadGraph


class MemoryGraph:
    name = "memory"

    def __init__(self) -> None:
        self.threads: dict[tuple[str, str], ThreadGraph] = {}
        self.communities: dict[tuple[str, str], dict[str, int]] = {}

    async def ping(self) -> bool:
        return True

    async def write_thread(self, g: ThreadGraph) -> None:
        self.threads[(g.owner, g.thread)] = g
        self.communities.pop((g.owner, g.thread), None)

    async def detect_communities(self, owner: str, thread: str) -> int:
        g = self.threads.get((owner, thread))
        if not g:
            return 0
        edges = _co_occurrence(g)
        label = {t["key"]: i for i, t in enumerate(g.topics)}
        for _ in range(10):  # label propagation: each topic takes the label most of its weight points to
            changed = False
            for t in g.topics:
                weights: Counter = Counter()
                for (a, b), w in edges.items():
                    if a == t["key"]:
                        weights[label[b]] += w
                    elif b == t["key"]:
                        weights[label[a]] += w
                if weights:
                    best = max(sorted(weights), key=lambda lbl: weights[lbl])
                    if weights[best] > weights.get(label[t["key"]], 0) and best != label[t["key"]]:
                        label[t["key"]], changed = best, True
            if not changed:
                break
        renumber = {old: new for new, old in enumerate(dict.fromkeys(label.values()))}
        self.communities[(owner, thread)] = {k: renumber[v] for k, v in label.items()}
        return len(renumber)

    async def delete_thread(self, owner: str, thread: str) -> None:
        self.threads.pop((owner, thread), None)
        self.communities.pop((owner, thread), None)

    async def delete_owner(self, owner: str) -> None:
        for key in [k for k in self.threads if k[0] == owner]:
            await self.delete_thread(*key)

    async def close(self) -> None:
        return None

    async def query(self, owner: str, thread: str, name: str, params: dict | None = None) -> list[dict]:
        if name not in QUERIES:
            raise ValueError(f"unknown graph query {name!r}")
        g = self.threads.get((owner, thread))
        if not g:
            return []
        p = params or {}
        sender = {m["no"]: m["sender_key"] for m in g.messages}
        names = {x["key"]: x["name"] for x in g.people}
        sessions = {s["no"]: s for s in g.sessions}
        comm = self.communities.get((owner, thread), {})
        if name == "people":
            sent = Counter(m["sender_key"] for m in g.messages)
            given = Counter(sender[a] for a, _ in g.replies)
            got = Counter(sender[b] for _, b in g.replies)
            rows = [
                {
                    "person": x["name"],
                    "me": x["me"],
                    "messages": sent[x["key"]],
                    "replies_given": given[x["key"]],
                    "replies_received": got[x["key"]],
                }
                for x in g.people
            ]
            return sorted(rows, key=lambda r: -r["messages"])
        if name == "reply_pairs":
            pairs = Counter((sender[a], sender[b]) for a, b in g.replies if sender[a] != sender[b])
            return [{"from": names[a], "to": names[b], "replies": n} for (a, b), n in pairs.most_common()]
        if name == "decisions":
            topic = (p.get("topic") or "").casefold()
            rows = [
                {
                    "decision": d["text"],
                    "by": [names.get(k, k) for k in d["by"]],
                    "session": d["session"],
                    "when": sessions.get(d["session"], {}).get("start"),
                    "message": d.get("message"),
                }
                for d in g.decisions
                if not topic or topic in d["text"].casefold()
            ]
            return sorted(rows, key=lambda r: (r["when"] or "", r["session"]))
        if name == "topics":
            first_last = _span_of(g)
            rows = [
                {
                    "topic": t["name"],
                    "community": comm.get(t["key"]),
                    "sessions": len(t["sessions"]),
                    "messages": len(t["messages"]),
                    "first": first_last(t["sessions"])[0],
                    "last": first_last(t["sessions"])[1],
                }
                for t in g.topics
            ]
            return sorted(rows, key=lambda r: (-r["messages"], -r["sessions"], r["topic"]))
        if name == "discussions":
            groups: dict[int, list[dict]] = defaultdict(list)
            for t in g.topics:
                groups[comm.get(t["key"], -1)].append(t)
            rows = []
            for c, ts in groups.items():
                s_nos = sorted({s for t in ts for s in t["sessions"]})
                rows.append(
                    {
                        "community": c,
                        "topics": [t["name"] for t in sorted(ts, key=lambda t: -len(t["messages"]))],
                        "messages": len({m for t in ts for m in t["messages"]}),
                        "summaries": [sessions[s]["summary"] for s in s_nos if sessions.get(s, {}).get("summary")][:8],
                    }
                )
            return sorted(rows, key=lambda r: -r["messages"])
        if name == "person_topics":
            who = p.get("person", "")
            mine = {m["no"] for m in g.messages if m["sender_key"] == who}
            rows = [{"topic": t["name"], "messages": len(mine & set(t["messages"]))} for t in g.topics]
            return sorted([r for r in rows if r["messages"]], key=lambda r: -r["messages"])
        if name == "sessions":
            return [
                {"session": s["no"], "start": s["start"], "end": s["end"], "summary": s.get("summary")}
                for s in g.sessions
            ]
        if name == "entities":
            return [
                {
                    "entity": e["name"],
                    "kind": e["kind"],
                    "mentions": len(e["messages"]),
                    "in_chat_as": names.get(e["person"]) if e.get("person") else None,
                }
                for e in sorted(g.entities, key=lambda e: -len(e["messages"]))
            ]
        raise AssertionError(name)


def _co_occurrence(g: ThreadGraph) -> Counter:
    """Topics discussed in the same session, weighted by how many sessions they share."""
    by_session: dict[int, list[str]] = defaultdict(list)
    for t in g.topics:
        for s in t["sessions"]:
            by_session[s].append(t["key"])
    edges: Counter = Counter()
    for keys in by_session.values():
        for i, a in enumerate(sorted(set(keys))):
            for b in sorted(set(keys))[i + 1 :]:
                edges[(a, b)] += 1
    return edges


def _span_of(g: ThreadGraph):
    sessions = {s["no"]: s for s in g.sessions}

    def span(nos: list[int]) -> tuple[str | None, str | None]:
        starts = [sessions[n]["start"] for n in nos if sessions.get(n, {}).get("start")]
        ends = [sessions[n]["end"] for n in nos if sessions.get(n, {}).get("end")]
        return (min(starts) if starts else None, max(ends) if ends else None)

    return span


co_occurrence = _co_occurrence
