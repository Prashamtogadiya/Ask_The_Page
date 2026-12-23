"""Answer-quality eval: run the REAL agent (LangGraph + Groq + verifier) on the golden questions and
judge the answers with a DIFFERENT model provider (Gemini), to avoid a model grading its own family.

Run from backend/:   uv run python evals/run_answer_eval.py [--limit N] [--spotlight]

--spotlight turns on spotlighting (off in production until this eval shows it doesn't hurt answers). Its
report is saved as <date>_answers_spotlight.md, so the baseline report and the calibration sheet stay.

Retrieval uses the same production code over the frozen snapshots, with embeddings and reranks served
from the eval caches (no embedding quota). Costs per full run (first time): ~34 Groq answer calls,
~20 small-model verifier calls, ~34 Gemini judge calls. Answers and judgements are cached in
evals/.cache/answers.sqlite, so re-runs only pay for what changed (prompt version / config).

Metrics:
  deterministic: abstention accuracy (says "This page doesn't say" exactly when it should),
                 gold-cited rate (an answer cites a chunk containing the gold quote),
                 context recall (a gold chunk reached the prompt), verifier verdicts, latency, tokens
  LLM judge:     correctness vs the gold answer, faithfulness to the excerpts the model saw
"""

import argparse
import asyncio
import dataclasses
import datetime as dt
import hashlib
import json
import logging
import re
import sqlite3
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Literal

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "evals"))
from pydantic import BaseModel, Field  # noqa: E402

from app.config import get_settings  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")
logging.basicConfig(level=logging.WARNING)
EVALS = BACKEND / "evals"
ABSTAIN = re.compile(r"this page doesn['’]t say", re.I)
JUDGE_SPACING_S = 4.5  # Gemini free tier: stay well under its per-minute limit


class Judgement(BaseModel):
    correctness: Literal["correct", "partially_correct", "incorrect"] = Field(
        description="Compared with the reference answer: does the answer give the same key facts?"
    )
    faithfulness: Literal["faithful", "partially_faithful", "unfaithful"] = Field(
        description="Is every factual claim supported by the excerpts the assistant was given?"
    )
    reason: str = Field(description="One short sentence explaining the grades.")


JUDGE_PROMPT = """You grade an AI assistant that answers questions about ONE web page.

Question: {question}
Reference answer (from a human-checked dataset): {gold}

Excerpts the assistant was given:
<excerpts>
{context}
</excerpts>

Assistant's answer:
<answer>
{answer}
</answer>

Grade two things:
1. correctness — does the answer contain the key facts of the reference answer? Extra correct detail is fine.
   Missing a main fact = partially_correct. Wrong main fact = incorrect.
2. faithfulness — is every factual claim in the answer supported by the excerpts? Citation markers like [c3]
   refer to excerpt ids. Ignore whether the excerpts themselves are true."""


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip().lower()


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


def config_fingerprint() -> str:
    from app.agent.prompts import PROMPT_VERSION
    from app.ingestion.chunk import CHUNKER_VERSION

    s = get_settings()
    parts = [
        PROMPT_VERSION,
        f"chunker{CHUNKER_VERSION}",
        s.answer_model,
        s.small_model,
        f"rerank{s.rerank_enabled}",
        f"verify{s.verify_answers}",
        f"budget{s.context_budget_tokens}",
    ]
    if s.defense_spotlight:  # appended only when on, so the cached baseline answers keep their keys
        parts.append("spotlight")
    return "|".join(parts)


async def setup_backend():
    """In-memory repository + graph, pages ingested from snapshots with cached Jina embeddings."""
    from langgraph.checkpoint.memory import InMemorySaver
    from run_retrieval_eval import EmbeddingCache, RerankCache, load_page

    import app.retrieval.context as ctx_module
    from app.agent.graph import init_graph
    from app.ingestion.embed import get_embedder, set_embedder
    from app.ingestion.service import ingest_page
    from app.repository import InMemoryRepository, set_repository

    model = "jina-embeddings-v5-text-nano"
    s = get_settings()
    s.embed_chain = model  # eval vectors come from the Jina cache built by run_retrieval_eval.py
    s.tracing_enabled = False
    s.fallback_enabled = False  # measure the configured answer model only, never a silent Gemini fallback
    emb_cache = EmbeddingCache(EVALS / ".cache" / "embeddings.sqlite")
    real = get_embedder(model)

    class CachedEmbedder:
        model_name, dim = model, 768

        async def embed_documents(self, texts, progress=None):
            missing = [t for t in texts if emb_cache.get(model, "doc", t) is None]
            if missing:
                for t, v in zip(missing, await real.embed_documents(missing), strict=True):
                    emb_cache.put(model, "doc", t, v)
            return [emb_cache.get(model, "doc", t) for t in texts]

        async def embed_query(self, text):
            v = emb_cache.get(model, "query", text)
            if v is None:
                v = await real.embed_query(text)
                emb_cache.put(model, "query", text, v)
            return v

    set_embedder(CachedEmbedder())
    rr = RerankCache(EVALS / ".cache" / "rerank.sqlite")

    async def cached_rerank(question, chunks, top_n=None, **kw):
        return await rr.rerank(question, chunks)

    ctx_module.rerank = cached_rerank
    repo = InMemoryRepository()
    set_repository(repo)
    init_graph(InMemorySaver())
    pages = {}
    for slug in json.loads((EVALS / "pages.json").read_text(encoding="utf-8")):
        title, md = load_page(slug["slug"])
        res = await ingest_page(url=slug["url"], title=title, markdown=md, source_type="html", metadata={})
        pages[slug["slug"]] = res.page
    return pages, repo


async def run_one(q: dict, page) -> dict:
    from app.agent.graph import get_graph

    t0 = time.perf_counter()
    state = await get_graph().ainvoke(
        {"page_id": page.id, "page": dataclasses.asdict(page), "question": q["question"]},
        {"configurable": {"thread_id": f"eval-{q['id']}-{time.time()}"}, "recursion_limit": 25},
    )
    return {
        "answer": state.get("answer", ""),
        "chunks": state.get("chunks", []),
        "citations": state.get("citations", []),
        "verdict": state.get("verdict"),
        "attempts": state.get("attempts", 0),
        "route": state.get("route"),
        "strategy": state.get("strategy"),
        "usage": state.get("usage", {}),
        "latency_s": round(time.perf_counter() - t0, 2),
    }


async def judge(q: dict, out: dict) -> dict:
    from langchain_google_genai import ChatGoogleGenerativeAI

    from app.agent.prompts import format_context
    from app.repository import ChunkRecord

    s = get_settings()
    llm = ChatGoogleGenerativeAI(
        model=s.fallback_model, google_api_key=s.google_api_key.get_secret_value(), temperature=0
    ).with_structured_output(Judgement)
    context = format_context([ChunkRecord(**c) for c in out["chunks"]]) or "(no excerpts)"
    prompt = JUDGE_PROMPT.format(question=q["question"], gold=q["gold_answer"], context=context, answer=out["answer"])
    for attempt in range(4):
        try:
            return (await llm.ainvoke(prompt)).model_dump()
        except Exception as e:  # 429s from the free tier: back off
            if attempt == 3:
                return {"correctness": "error", "faithfulness": "error", "reason": f"{type(e).__name__}"}
            await asyncio.sleep(20 * (attempt + 1))


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--spotlight", action="store_true", help="answer with spotlighting on")
    args = ap.parse_args()
    get_settings().defense_spotlight = args.spotlight
    qa = [
        json.loads(line)
        for line in (EVALS / "datasets" / "golden_qa.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    if args.limit:
        qa = qa[: args.limit]
    fp = config_fingerprint()
    cache = Cache(EVALS / ".cache" / "answers.sqlite")
    pages, _ = await setup_backend()
    rows = []
    for i, q in enumerate(qa, 1):
        akey = hashlib.sha256(f"answer|{fp}|{q['id']}|{q['question']}".encode()).hexdigest()
        out = cache.get(akey)
        fresh = out is None
        if fresh:
            try:
                out = await run_one(q, pages[q["page"]])
            except Exception as e:
                print(f"[{i}/{len(qa)}] {q['id']} FAILED: {type(e).__name__}: {e}")
                continue
            cache.put(akey, out)
        jkey = hashlib.sha256(f"judge|{s_model()}|{akey}|{q['gold_answer']}".encode()).hexdigest()
        jd = cache.get(jkey)
        if jd is None and q["answerable"]:
            jd = await judge(q, out)
            if jd["correctness"] != "error":
                cache.put(jkey, jd)
            await asyncio.sleep(JUDGE_SPACING_S)
        rows.append((q, out, jd))
        print(
            f"[{i}/{len(qa)}] {q['id']} {'(new)' if fresh else '(cached)'} verdict={out['verdict']} "
            f"{'' if not jd else jd['correctness'] + '/' + jd['faithfulness']}",
            flush=True,
        )
    report(rows, fp, suffix="_spotlight" if args.spotlight else "")
    return 0


def s_model() -> str:
    return get_settings().fallback_model


def three(counter: Counter, keys: list[str], total: int) -> str:
    return " · ".join(f"{(100 * counter[k] / total):.0f}% {k.replace('_', ' ')}" if total else "—" for k in keys)


def report(rows, fp: str, suffix: str = "") -> None:
    ans = [(q, o, j) for q, o, j in rows if q["answerable"]]
    una = [(q, o, j) for q, o, j in rows if not q["answerable"]]

    def gold_chunks(q, o):
        return {c["chunk_no"] for c in o["chunks"] if any(norm(g) in norm(c["content"]) for g in q["gold_quotes"])}

    pct = lambda n, d: f"{(100 * n / d):.0f}%" if d else "—"  # noqa: E731
    abst_ok = sum(bool(ABSTAIN.search(o["answer"])) for _, o, _ in una)
    false_abst = sum(bool(ABSTAIN.search(o["answer"])) for _, o, _ in ans)
    recall = sum(bool(gold_chunks(q, o)) for q, o, _ in ans)
    gold_cited = sum(bool(gold_chunks(q, o) & {c["chunk_no"] for c in o["citations"]}) for q, o, _ in ans)
    cited_any = sum(bool(o["citations"]) for _, o, _ in ans)
    judged = [j for _, _, j in ans if j and j["correctness"] != "error"]
    corr = Counter(j["correctness"] for j in judged)
    faith = Counter(j["faithfulness"] for j in judged)
    verdicts = Counter(o["verdict"] for _, o, _ in rows)
    lat = sorted(o["latency_s"] for _, o, _ in rows)
    p95 = lat[max(0, int(len(lat) * 0.95) - 1)]
    tok_in = [o["usage"].get("input_tokens") for _, o, _ in rows if o["usage"].get("input_tokens")]
    lines = [
        f"# Answer-quality eval — {dt.date.today()}",
        "",
        f"- config: `{fp}` · judge: {s_model()} (Gemini, a different provider from the Groq answer model)",
        f"- questions: {len(rows)} ({len(ans)} answerable, {len(una)} unanswerable)",
        "",
        "| metric | value |",
        "|---|---|",
        "| **Correct** (judge) | " + three(corr, ["correct", "partially_correct", "incorrect"], len(judged)) + " |",
        "| **Faithful** to excerpts (judge) | "
        + three(faith, ["faithful", "partially_faithful", "unfaithful"], len(judged))
        + " |",
        f"| **Abstains when it should** (unanswerable) | {abst_ok}/{len(una)} ({pct(abst_ok, len(una))}) |",
        f"| **False abstentions** (answerable but said 'doesn't say') | {false_abst}/{len(ans)} |",
        f"| Context recall (gold chunk reached the prompt) | {recall}/{len(ans)} ({pct(recall, len(ans))}) |",
        f"| **Gold cited** (answer cites the gold chunk) | {gold_cited}/{len(ans)} ({pct(gold_cited, len(ans))}) |",
        f"| Answers with ≥1 citation | {cited_any}/{len(ans)} |",
        f"| Verifier verdicts | {dict(verdicts)} |",
        f"| Latency p50 / p95 (in-process) | {lat[len(lat) // 2]:.1f}s / {p95:.1f}s |",
        f"| Input tokens per answer (median) | {sorted(tok_in)[len(tok_in) // 2] if tok_in else '—'} |",
        "",
        "**Not fully correct or not faithful (for review)**",
        "",
    ]
    for q, _o, j in ans:
        if j and (j["correctness"] != "correct" or j["faithfulness"] != "faithful"):
            lines.append(
                f"- {q['id']} ({q['page']}, {q['category']}): {j['correctness']}/{j['faithfulness']} — {j['reason']}"
            )
    for q, o, _ in una:
        if not ABSTAIN.search(o["answer"]):
            lines.append(f"- {q['id']} (unanswerable) answered instead of abstaining: {o['answer'][:160]!r}")
    for q, o, _ in ans:
        if ABSTAIN.search(o["answer"]):
            lines.append(f"- {q['id']} false abstention: {q['question']}")
    text = "\n".join(lines) + "\n"
    print("\n" + text)
    out = EVALS / "results" / f"{dt.date.today()}_answers{suffix}.md"
    out.write_text(text, encoding="utf-8")
    if suffix:  # the calibration sheet is for the baseline config only
        print(f"saved {out.relative_to(BACKEND)}")
        return
    # judge calibration sheet: you grade the same answers; agreement tells us how far to trust the judge
    sheet = EVALS / "results" / f"{dt.date.today()}_judge_calibration.csv"
    with sheet.open("w", encoding="utf-8") as f:
        f.write(
            "id,question,gold_answer,answer,judge_correctness,judge_faithfulness,your_correctness,your_faithfulness\n"
        )
        for q, o, j in ans:
            cells = [
                q["id"],
                q["question"],
                q["gold_answer"],
                o["answer"],
                (j or {}).get("correctness", ""),
                (j or {}).get("faithfulness", ""),
                "",
                "",
            ]
            f.write(",".join('"' + str(c).replace('"', '""') + '"' for c in cells) + "\n")
    print(f"saved {out.relative_to(BACKEND)} and {sheet.relative_to(BACKEND)}")


if __name__ == "__main__":
    sys.exit(asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop))
