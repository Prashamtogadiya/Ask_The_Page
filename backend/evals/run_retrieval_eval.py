"""Retrieval eval: does the chunk containing the gold quote get retrieved, and how high? (no LLM calls)

Run from backend/:
    uv run python evals/run_retrieval_eval.py                       # BM25 only (free, offline)
    uv run python evals/run_retrieval_eval.py --model jina-embeddings-v5-text-nano
    uv run python evals/run_retrieval_eval.py --model gemini-embedding-001 --chunk-size 200   # experiment E1

Metrics over answerable questions (a "hit" = a chunk containing any gold quote):
  Hit@1/3/5, MRR (first hit within top 20), Hit@budget (the hit survives the 3,000-token budget fill,
  i.e. it would really reach the LLM). Embeddings are cached in evals/.cache/ so re-runs cost no quota.
"""

import argparse
import asyncio
import datetime as dt
import hashlib
import json
import re
import sqlite3
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
from app.config import get_settings  # noqa: E402
from app.ingestion.chunk import Chunk, chunk_markdown, embedding_text  # noqa: E402
from app.repository import ChunkRecord  # noqa: E402
from app.retrieval.context import TOP_K, bm25_rank, budget_fill  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")
EVALS = BACKEND / "evals"
RRF_K = 60


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip().lower()


def load_page(slug: str) -> tuple[str, str]:
    text = (EVALS / "snapshots" / f"{slug}.md").read_text(encoding="utf-8")
    first, _, rest = text.partition("\n")
    m = re.search(r"title: (.*?) -->", first)
    return (m.group(1) if m else slug), rest


class EmbeddingCache:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS emb (model TEXT, kind TEXT, h TEXT, vec TEXT, PRIMARY KEY (model, kind, h))"
        )
        self.new = 0

    def get(self, model: str, kind: str, text: str) -> list[float] | None:
        row = self.db.execute(
            "SELECT vec FROM emb WHERE model=? AND kind=? AND h=?",
            (model, kind, hashlib.sha256(text.encode()).hexdigest()),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, model: str, kind: str, text: str, vec: list[float]) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO emb VALUES (?,?,?,?)",
            (model, kind, hashlib.sha256(text.encode()).hexdigest(), json.dumps(vec)),
        )
        self.db.commit()
        self.new += 1


async def embed_all(model: str, cache: EmbeddingCache, docs: list[str], queries: list[str]):
    from app.ingestion.embed import get_embedder

    emb = get_embedder(model)
    todo = [t for t in dict.fromkeys(docs) if cache.get(model, "doc", t) is None]
    if todo:
        print(f"embedding {len(todo)} new chunks with {model} (cached afterwards)…")
        for start in range(0, len(todo), 60):  # save progress in steps
            part = todo[start : start + 60]
            for t, v in zip(part, await emb.embed_documents(part), strict=True):
                cache.put(model, "doc", t, v)
    for q in dict.fromkeys(queries):
        if cache.get(model, "query", q) is None:
            cache.put(model, "query", q, await emb.embed_query(q))


def to_records(chunks: list[Chunk]) -> list[ChunkRecord]:
    return [ChunkRecord(c.chunk_no, c.heading_path, c.content, c.token_count) for c in chunks]


def rrf(*rankings: list[int]) -> list[int]:
    score: dict[int, float] = defaultdict(float)
    for r in rankings:
        for rank, idx in enumerate(r):
            score[idx] += 1 / (RRF_K + rank + 1)
    return sorted(score, key=lambda i: score[i], reverse=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=None, help="embedding model for vector/hybrid (omit = BM25 only)")
    ap.add_argument("--chunk-size", type=int, default=400)
    ap.add_argument("--overlap", type=int, default=50)
    args = ap.parse_args()

    qa = [
        json.loads(line)
        for line in (EVALS / "datasets" / "golden_qa.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    answerable = [q for q in qa if q["answerable"]]
    pages: dict[str, tuple[str, list[Chunk]]] = {}
    for slug in sorted({q["page"] for q in qa}):
        title, md = load_page(slug)
        pages[slug] = (title, chunk_markdown(md, chunk_size=args.chunk_size, chunk_overlap=args.overlap))

    # gold chunk sets
    gold: dict[str, set[int]] = {}
    unreachable = []
    for q in answerable:
        chunks = pages[q["page"]][1]
        hits = {c.chunk_no for c in chunks if any(norm(g) in norm(c.content) for g in q["gold_quotes"])}
        gold[q["id"]] = hits
        if not hits:
            unreachable.append(q["id"])

    rankers = ["bm25"] + (["vector", "hybrid"] if args.model else [])
    cache = EmbeddingCache(EVALS / ".cache" / "embeddings.sqlite")
    if args.model:
        docs = [embedding_text(c, pages[s][0]) for s in pages for c in pages[s][1]]
        asyncio.run(
            embed_all(args.model, cache, docs, [q["question"] for q in answerable]),
            loop_factory=asyncio.SelectorEventLoop,
        )

    budget = get_settings().context_budget_tokens
    per_q: dict[str, dict[str, dict]] = defaultdict(dict)
    for q in answerable:
        title, chunks = pages[q["page"]]
        recs = to_records(chunks)
        rank_bm25 = [r.chunk_no for r in bm25_rank(recs, q["question"], k=len(recs))]
        orders = {"bm25": rank_bm25}
        if args.model:
            m = np.array([cache.get(args.model, "doc", embedding_text(c, title)) for c in chunks])
            qv = np.array(cache.get(args.model, "query", q["question"]))
            orders["vector"] = list(np.argsort(-(m @ qv)))
            orders["hybrid"] = rrf(orders["bm25"][:TOP_K], orders["vector"][:TOP_K])
        for name, order in orders.items():
            top = [int(i) for i in order[:TOP_K]]
            first = next((r for r, i in enumerate(top) if i in gold[q["id"]]), None)
            kept = budget_fill([recs[i] for i in top], budget, recs[0] if recs else None)  # as in production
            per_q[q["id"]][name] = {
                "rank": None if first is None else first + 1,
                "budget_hit": any(c.chunk_no in gold[q["id"]] for c in kept),
            }

    def metrics(ids: list[str], name: str) -> dict[str, float]:
        ranks = [per_q[i][name]["rank"] for i in ids]
        n = len(ids) or 1
        return {
            "Hit@1": sum(r is not None and r <= 1 for r in ranks) / n,
            "Hit@3": sum(r is not None and r <= 3 for r in ranks) / n,
            "Hit@5": sum(r is not None and r <= 5 for r in ranks) / n,
            "MRR": sum(1 / r for r in ranks if r) / n,
            "Hit@budget": sum(per_q[i][name]["budget_hit"] for i in ids) / n,
        }

    ids = [q["id"] for q in answerable]
    lines = [
        f"# Retrieval eval — {dt.date.today()}",
        "",
        f"- pages: {len(pages)} · questions: {len(qa)} ({len(answerable)} answerable)"
        f" · chunk size {args.chunk_size}/{args.overlap}",
        f"- embedding model: {args.model or '— (BM25 only)'} · new embeddings this run: {cache.new}",
        "- chunks per page: " + ", ".join(f"{s} {len(c)}" for s, (_, c) in pages.items()),
        f"- unreachable gold quotes (split across chunks / in headings): {unreachable or 'none'}",
        "",
        "| ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |",
        "|---|---|---|---|---|---|",
    ]
    for name in rankers:
        m = metrics(ids, name)
        lines.append(
            f"| {name} | " + " | ".join(f"{m[k]:.2f}" for k in ("Hit@1", "Hit@3", "Hit@5", "MRR", "Hit@budget")) + " |"
        )
    lines += [
        "",
        "**Hit@5 by category**",
        "",
        "| category | n | " + " | ".join(rankers) + " |",
        "|---|---|" + "---|" * len(rankers),
    ]
    by_cat: dict[str, list[str]] = defaultdict(list)
    for q in answerable:
        by_cat[q["category"]].append(q["id"])
    for cat, cids in sorted(by_cat.items()):
        lines.append(
            f"| {cat} | {len(cids)} | " + " | ".join(f"{metrics(cids, r)['Hit@5']:.2f}" for r in rankers) + " |"
        )
    misses = [
        f"- {q['id']} ({q['page']}, {q['category']}): {q['question']} — ranks "
        + ", ".join(f"{r}={per_q[q['id']][r]['rank']}" for r in rankers)
        for q in answerable
        if any(per_q[q["id"]][r]["rank"] is None or per_q[q["id"]][r]["rank"] > 5 for r in rankers)
    ]
    lines += ["", "**Questions missed (not in top 5) by at least one ranker**", ""] + (misses or ["- none"])
    report = "\n".join(lines) + "\n"
    print(report)
    tag = f"{dt.date.today()}_retrieval_{args.model or 'bm25'}_{args.chunk_size}"
    (EVALS / "results" / f"{tag}.md").write_text(report, encoding="utf-8")
    print(f"saved evals/results/{tag}.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
