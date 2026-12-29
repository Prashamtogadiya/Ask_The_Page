# ruff: noqa: E501  (one question, one line: easier to read than wrapped)
"""Chat-thread eval (PROJECT_PLAN.md §24.7, C7): does structure help on questions about a conversation?

Run from backend/:   uv run python evals/run_chat_eval.py [--limit N] [--model provider:model]

A synthetic group chat (seeded, so the same every run): 4 people, 10 days, everyday filler, with facts planted at
known places: who said something, a question and who answered it, a decision and who made it, one person's message
on a given day, when a subject first came up; counts follow from the data. Three ways to answer the same questions:

  plain        the page text the extension would read from WhatsApp Web without chat support: a sender's name once
               per run of messages, times on their own lines, days only as date chips; chunked as a page
  structured   the conversation chunked by whole messages (C2): every line "[date time] Sender: text"
  +records     structured, plus the lookups (C5): messages by person / day / phrase, counts, and the graph
               (decisions, topics) built by the helper model (C4)

Scored without a judge: an answer is right when it contains the gold name / number / date (any spelling listed).
Answers: Gemini 3.5 Flash-Lite for answering and the helper (Groq's free tier stays for the app); embeddings:
Jina v5 nano (cached); verifier, reranker and injection scan off in all three, so only the chunking and lookups
differ. Answers are cached (evals/.cache/chat_eval.sqlite): a re-run pays only for what changed.
"""

import argparse
import asyncio
import dataclasses
import datetime as dt
import hashlib
import json
import logging
import random
import re
import sqlite3
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "evals"))
sys.stdout.reconfigure(encoding="utf-8")
logging.basicConfig(level=logging.WARNING)

from app.config import get_settings  # noqa: E402

EVALS = BACKEND / "evals"
MODEL = "gemini:gemini-3.5-flash-lite"
EVAL_VERSION = "chat-eval-2"  # 2: "this chat" isn't small talk; exact counts in lookups
SPACING_S = 4.0  # stay under the free tier's per-minute limit

PEOPLE = ["Arjun Mehta", "Meera Iyer", "Kabir Singh", "You"]
START = dt.datetime(2026, 12, 10, 9, 0, tzinfo=dt.UTC)
FILLER = [
    "good morning everyone", "anyone up for chai later?", "lol that meme", "busy day at work today",
    "did you watch the match last night?", "it's raining here again", "ok cool", "haha true",
    "I'm stuck in traffic", "lunch was great", "send the photos when you can", "thanks!", "sure, no problem",
    "can't talk now, in a meeting", "that's hilarious", "what time is it there?", "sleepy today", "agreed lol",
    "my phone battery is dying", "see you all later", "the new cafe near office is nice", "weekend plans?",
    "I need a holiday", "who's cooking tonight?", "happy friday", "on my way", "brb", "nice one",
    "the wifi is so slow today", "coffee first", "long day", "omg yes", "will check and tell you", "good night all",
]  # fmt: skip


def build_chat(seed: int = 7) -> tuple[list[dict], list[dict]]:
    """→ (messages as the panel sends them, questions with gold answers)."""
    rng = random.Random(seed)
    msgs: list[dict] = []
    planted: dict[int, list[tuple[str, str, dict]]] = defaultdict(list)  # day → [(sender, text, extra)]
    # the facts, at known days (day 0 = Dec 10)
    planted[1] += [("Meera Iyer", "The venue at Lakeside is too expensive for us", {})]
    planted[2] += [
        ("Arjun Mehta", "What's our budget for the trip?", {}),
        ("Kabir Singh", "Around 40,000 rupees in total", {"reply": ("Arjun Mehta", "What's our budget for the trip?")}),
    ]
    planted[4] += [
        ("Meera Iyer", "Should we take the hotel in Goa on the beach or the one in town?", {}),
        ("Arjun Mehta", "Beach one has better reviews", {}),
        ("You", "Agreed, we book the Goa hotel on the beach. Final.", {}),
    ]
    planted[5] += [("Arjun Mehta", "The overnight train leaves at 9:40 pm from Dadar", {})]
    planted[6] += [("Kabir Singh", "I'll drive, I can pick everyone up at 6 am", {})]
    planted[6] += [("Meera Iyer", "I finished the slides for the Monday review", {})]
    planted[7] += [
        ("Meera Iyer", "Which dates work for everyone?", {}),
        ("You", "The 26th to the 29th works for me", {"reply": ("Meera Iyer", "Which dates work for everyone?")}),
    ]
    planted[8] += [("Kabir Singh", "Don't forget your passport for the ID check", {})]
    # Arjun talks the most (a clear answer to "who sent the most")
    weights = {"Arjun Mehta": 4, "Meera Iyer": 3, "Kabir Singh": 2, "You": 2}
    no = 0
    for day in range(10):
        for session in range(1 + (day % 2)):  # one or two sessions a day, hours apart
            t = START + dt.timedelta(days=day, hours=session * 8 + rng.randint(0, 2), minutes=rng.randint(0, 50))
            n = rng.randint(14, 24)
            facts = planted[day] if session == 0 else []
            at = sorted(rng.sample(range(2, n), len(facts))) if facts else []
            f_iter = iter(facts)
            for i in range(n):
                if i in at:
                    sender, text, extra = next(f_iter)
                else:
                    sender = rng.choices(list(weights), weights=list(weights.values()))[0]
                    text, extra = rng.choice(FILLER), {}
                t += dt.timedelta(minutes=rng.randint(1, 6))
                m = {"id": f"m{no}", "sender": sender, "text": text, "time": t.isoformat(), "from_me": sender == "You"}
                if "reply" in extra:
                    m["reply_to"] = {"sender": extra["reply"][0], "text": extra["reply"][1]}
                msgs.append(m)
                no += 1
    counts = Counter(m["sender"] for m in msgs)
    top = counts.most_common(1)[0][0]
    first_budget = next(dt.datetime.fromisoformat(m["time"]) for m in msgs if "budget" in m["text"].lower())

    def day_name(d: dt.datetime) -> list[str]:
        """The ways an answer may name a day: "December 16", "16 December", "2026-12-16", "Dec 16"."""
        return [f"{d:%B} {d.day}", f"{d.day} {d:%B}", f"{d:%Y-%m-%d}", f"{d:%b} {d.day}"]

    questions = [
        {"id": "w1", "type": "who said", "q": "Who said the Lakeside venue was too expensive?", "gold": [["Meera"]]},
        {"id": "w2", "type": "who said", "q": "Who offered to drive everyone?", "gold": [["Kabir"]]},
        {"id": "w3", "type": "who said", "q": "Who reminded everyone about passports?", "gold": [["Kabir"]]},
        {"id": "w4", "type": "who said", "q": "What did Arjun say about the train?", "gold": [["9:40", "9.40", "21:40"], ["Dadar"]]},
        {"id": "r1", "type": "reply", "q": "Who answered Arjun's question about the trip budget, and how much was it?", "gold": [["Kabir"], ["40,000", "40000", "40k", "40 000"]]},
        {"id": "r2", "type": "reply", "q": "Who replied to Meera's question about the dates?", "gold": [["you"]]},
        {"id": "d1", "type": "decision", "q": "What did we decide about the hotel?", "gold": [["beach"]]},
        {"id": "d2", "type": "decision", "q": "Who made the final call on the hotel?", "gold": [["you"]]},
        {"id": "t1", "type": "time", "q": f"What did Meera say on {day_name(START + dt.timedelta(days=6))[0]}?", "gold": [["slides"]]},
        {"id": "t2", "type": "time", "q": "When did we first talk about the budget?", "gold": [day_name(first_budget)]},
        {"id": "c1", "type": "count", "q": "Who sent the most messages in this chat?", "gold": [[top.split()[0]]]},
        {"id": "c2", "type": "count", "q": "How many messages did Kabir send?", "gold": [[str(counts["Kabir Singh"])]]},
    ]  # fmt: skip
    return msgs, questions


def plain_text(title: str, msgs: list[dict]) -> str:
    """What reading WhatsApp Web as an ordinary page gives: a date chip per day, a sender once per run, times apart."""
    lines = [title, ""]
    day, last = None, None
    for m in msgs:
        t = dt.datetime.fromisoformat(m["time"])
        if t.date() != day:
            day, last = t.date(), None
            lines += ["", t.strftime("%B %d, %Y").replace(" 0", " "), ""]
        if m["sender"] != last:
            lines.append(m["sender"])
            last = m["sender"]
        if m.get("reply_to"):
            lines += [m["reply_to"]["sender"], m["reply_to"]["text"]]
        lines += [m["text"], t.strftime("%H:%M")]
    return "\n".join(lines)


def correct(answer: str, gold: list[list[str]]) -> bool:
    """Every group needs one of its spellings in the answer (case-insensitive; 'you' as a whole word)."""
    a = answer.casefold()
    return all(any(re.search(rf"\b{re.escape(g.casefold())}\b", a) for g in group) for group in gold)


class Cache:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)")

    def get(self, key: str):
        row = self.db.execute("SELECT v FROM kv WHERE k=?", (key,)).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, key: str, value) -> None:
        self.db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, json.dumps(value)))
        self.db.commit()


async def setup(msgs: list[dict]):
    from langgraph.checkpoint.memory import InMemorySaver
    from run_retrieval_eval import EmbeddingCache

    from app.agent.graph import init_graph
    from app.chat.ingest import IncomingMessage, ingest_chat
    from app.graph.build import build_thread_graph
    from app.graph.memory_store import MemoryGraph
    from app.graph.store import set_graph_store
    from app.ingestion.embed import get_embedder, set_embedder
    from app.ingestion.service import ingest_page
    from app.repository import InMemoryRepository, set_repository

    s = get_settings()
    model = "jina-embeddings-v5-text-nano"
    s.embed_chain = model
    s.tracing_enabled = s.verify_answers = s.rerank_enabled = s.defense_guard = s.fallback_enabled = False
    s.answer_cache_enabled = False
    cache = EmbeddingCache(EVALS / ".cache" / "embeddings.sqlite")
    real = get_embedder(model)

    class CachedEmbedder:
        model_name, dim = model, 768

        async def embed_documents(self, texts, progress=None):
            missing = [t for t in texts if cache.get(model, "doc", t) is None]
            if missing:
                for t, v in zip(missing, await real.embed_documents(missing), strict=True):
                    cache.put(model, "doc", t, v)
            return [cache.get(model, "doc", t) for t in texts]

        async def embed_query(self, text, code=False):
            v = cache.get(model, "query", text)
            if v is None:
                v = await real.embed_query(text)
                cache.put(model, "query", text, v)
            return v

    set_embedder(CachedEmbedder())
    set_repository(InMemoryRepository())
    init_graph(InMemorySaver())
    plain = await ingest_page(
        url="https://web.whatsapp.com/",
        title="Trip planning",
        markdown=plain_text("Trip planning", msgs),
        source_type="html",
        metadata={},
    )
    chat = await ingest_chat(
        url="https://web.whatsapp.com/",
        title="Trip planning",
        site="whatsapp",
        messages=[IncomingMessage(**m) for m in msgs],
        timezone="UTC",
    )
    set_graph_store(MemoryGraph())
    graph = await build_thread_graph(chat.page.id)
    return plain.page, chat.page, graph


async def ask(page, question: str, lookups: bool) -> dict:
    import app.chat.lookup as lookup_module
    from app.agent.graph import get_graph

    original = lookup_module.plan_lookups
    if not lookups:

        async def none(q, p):
            return lookup_module.LookupPlan(lookups=[])

        lookup_module.plan_lookups = none
    try:
        t0 = time.perf_counter()
        state = await get_graph().ainvoke(
            {"page_id": page.id, "page": dataclasses.asdict(page), "question": question, "web_auto": False},
            {"configurable": {"thread_id": f"chat-eval-{time.time()}"}, "recursion_limit": 25},
        )
    finally:
        lookup_module.plan_lookups = original
    return {
        "answer": state.get("answer", ""),
        "strategy": state.get("strategy"),
        "seconds": round(time.perf_counter() - t0, 1),
    }


async def main() -> int:
    global MODEL
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--model", default=MODEL, help="answer and helper model, provider:model")
    args = ap.parse_args()
    MODEL = args.model
    from app.credentials import Credentials, ModelChoice, use

    msgs, questions = build_chat()
    questions = questions[: args.limit] if args.limit else questions
    provider, _, model = MODEL.partition(":")
    creds = Credentials(models={"answer": ModelChoice(provider, model), "helper": ModelChoice(provider, model)})
    cache = Cache(EVALS / ".cache" / "chat_eval.sqlite")
    with use(creds):
        plain, chat, graph = await setup(msgs)
        print(
            f"chat: {len(msgs)} messages, {chat.n_chunks} structured chunks; plain page: {plain.n_chunks} chunks; graph: {graph}"
        )
        variants = [("plain", plain, False), ("structured", chat, False), ("+records", chat, True)]
        rows = []
        for q in questions:
            row = {"q": q}
            for name, page, lookups in variants:
                key = hashlib.sha256(
                    f"{EVAL_VERSION}|{MODEL}|{name}|{q['id']}|{q['q']}|{len(msgs)}".encode()
                ).hexdigest()
                out = cache.get(key)
                if out is None:
                    try:
                        out = await ask(page, q["q"], lookups)
                    except Exception as e:
                        print(f"  {q['id']} {name}: FAILED {type(e).__name__}: {e}")
                        continue
                    cache.put(key, out)
                    await asyncio.sleep(SPACING_S)
                row[name] = out | {"ok": correct(out["answer"], q["gold"])}
            rows.append(row)
            marks = " ".join(f"{n}={'✓' if row.get(n, {}).get('ok') else '✗'}" for n, _, _ in variants)
            print(f"[{q['id']}] {q['type']:9} {marks}  {q['q']}")
    report(rows, [v[0] for v in variants], msgs, chat, plain, graph)
    return 0


def report(rows, names, msgs, chat, plain, graph) -> None:
    types = list(dict.fromkeys(r["q"]["type"] for r in rows))
    acc = lambda rs, n: f"{sum(r.get(n, {}).get('ok', False) for r in rs)}/{len(rs)}"  # noqa: E731
    lines = [
        f"# Chat-thread eval ({dt.date.today().isoformat()})",
        "",
        f"- a synthetic group chat: {len(msgs)} messages, 4 people, 10 days, facts planted at known places "
        f"(evals/run_chat_eval.py); {len(rows)} questions, scored by exact match of the gold name / number / date",
        f"- answer and helper model: {MODEL}; embeddings: Jina v5 nano; verifier, reranker, injection scan off",
        f"- plain: the page text without chat support, {plain.n_chunks} chunks · structured: whole-message chunks, "
        f"{chat.n_chunks} chunks · +records: structured + lookups and the graph ({graph['topics']} topics, "
        f"{graph['decisions']} decisions, {graph['communities']} discussions, {graph['replies']} replies)",
        "",
        "| question type | n | " + " | ".join(names) + " |",
        "|---|---|" + "---|" * len(names),
        *[
            f"| {t} | {sum(r['q']['type'] == t for r in rows)} | "
            + " | ".join(acc([r for r in rows if r["q"]["type"] == t], n) for n in names)
            + " |"
            for t in types
        ],
        "| **all** | " + f"{len(rows)} | " + " | ".join(f"**{acc(rows, n)}**" for n in names) + " |",
        "",
        "Per question (✓ right, ✗ wrong):",
        "",
        "| id | question | gold | " + " | ".join(names) + " |",
        "|---|---|---|" + "---|" * len(names),
        *[
            f"| {r['q']['id']} | {r['q']['q']} | {' + '.join(g[0] for g in r['q']['gold'])} | "
            + " | ".join("✓" if r.get(n, {}).get("ok") else "✗" for n in names)
            + " |"
            for r in rows
        ],
        "",
        "Wrong answers (first 160 characters):",
        "",
        *[f"- {r['q']['id']} {n}: {r[n]['answer'][:160]!r}" for r in rows for n in names if n in r and not r[n]["ok"]],
    ]
    text = "\n".join(lines) + "\n"
    out = EVALS / "results" / f"{dt.date.today().isoformat()}_chat_threads.md"
    out.write_text(text, encoding="utf-8")
    print("\n" + text + f"\nsaved {out.relative_to(BACKEND)}")


if __name__ == "__main__":
    sys.exit(
        asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop) if sys.platform == "win32" else asyncio.run(main())
    )
