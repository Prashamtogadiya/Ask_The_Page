"""Code retrieval eval: AST chunks (cAST) vs line chunks, on this repository (PROJECT_PLAN.md §25.2). No model calls.

Run from backend/:   uv run python evals/run_code_eval.py [--embed]

--embed adds vector search and hybrid (BM25 + vectors, reciprocal rank fusion as in production) over the AST chunks,
embedded exactly as the indexer does (`embed_text`), with Jina v5 nano (Gemini's 1,000-texts-a-day cap is less than
the corpus). Vectors are cached in evals/.cache/embeddings.sqlite, so re-runs cost nothing.

Corpus: `git archive HEAD` of this repository, read exactly as an uploaded one is (filters, secret redaction).
Questions: evals/code/questions.jsonl: natural-language questions, mostly without the identifier, each with a gold
(file, definition). A hit: a retrieved chunk of that file containing the definition's first line.
Variants, ranked by the same code-aware BM25:
  line         fixed windows of lines (blank-line aware) under the same non-whitespace budget, path as header
  ast-bare     cAST chunk boundaries, path as header (isolates the boundaries)
  ast-scope    cAST boundaries + what production's keyword search ranks: "path:lines · class > def signature"
  ast          cAST boundaries + the full AST header (scope and the symbols it defines: what gets embedded)
"""

import argparse
import asyncio
import datetime as dt
import json
import math
import subprocess
import sys
from pathlib import Path

from rank_bm25 import BM25Okapi

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
from app.code.archive import read_archive  # noqa: E402
from app.code.chunker import MAX_NWS, chunk_code, line_chunks  # noqa: E402
from app.code.indexer import embed_text  # noqa: E402
from app.retrieval.context import search_tokens  # noqa: E402
from app.tokens import count_tokens  # noqa: E402

EVALS = BACKEND / "evals"
KS = (1, 3, 5, 10)


def corpus() -> tuple[list, str]:
    root = BACKEND.parent
    commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True).stdout.strip()
    data = subprocess.run(["git", "archive", "--format=tar.gz", "HEAD"], cwd=root, capture_output=True).stdout
    return read_archive(data).files, commit


def variants(files) -> dict[str, list[tuple[str, int, int, str]]]:
    """name → [(path, start_line, end_line, text to rank)]. "embed" holds what the indexer embeds, per AST chunk."""
    out: dict[str, list[tuple[str, int, int, str]]] = {
        "line": [],
        "ast-bare": [],
        "ast-scope": [],
        "ast": [],
        "embed": [],
    }
    for f in files:
        if f.kind == "code":
            for c in line_chunks(f.path, f.text, f.language, MAX_NWS):
                out["line"].append((f.path, c.start_line, c.end_line, f"{c.path}\n{c.content}"))
            chunks, _ = chunk_code(f.path, f.text)
            for c in chunks:
                out["ast-bare"].append((f.path, c.start_line, c.end_line, f"{c.path}\n{c.content}"))
                scope = " > ".join(c.scope)
                heading = f"{c.path}:{c.start_line}-{c.end_line}" + (f" · {scope}" if scope else "")
                out["ast-scope"].append((f.path, c.start_line, c.end_line, f"{heading}\n{c.content}"))
                out["ast"].append((f.path, c.start_line, c.end_line, f"{c.header()}\n{c.content}"))
                out["embed"].append((f.path, c.start_line, c.end_line, embed_text(c)))
        else:  # docs and config: the same line chunks in every variant
            for c in line_chunks(f.path, f.text, None, MAX_NWS):
                for v in out.values():
                    v.append((f.path, c.start_line, c.end_line, f"{c.path}\n{c.content}"))
    return out


def gold_lines(files) -> dict[tuple[str, str], int]:
    out = {}
    for f in files:
        if f.kind == "code":
            for s in chunk_code(f.path, f.text)[1]:
                out[(f.path, s.qualified)] = s.start_line
    return out


EMBED_MODEL = "jina-embeddings-v5-text-nano"


async def embed_all(docs: list[str], queries: list[str]) -> tuple[list[list[float]], list[list[float]]]:
    from run_retrieval_eval import EmbeddingCache

    from app.ingestion.embed import get_embedder

    cache = EmbeddingCache(EVALS / ".cache" / "embeddings.sqlite")
    emb = get_embedder(EMBED_MODEL)
    missing = list(dict.fromkeys(t for t in docs if cache.get(EMBED_MODEL, "doc", t) is None))
    print(f"embedding {len(missing)} new chunks of {len(docs)} ({EMBED_MODEL})", flush=True)
    for start in range(0, len(missing), 200):  # cache as we go: an interrupted run keeps what it paid for
        part = missing[start : start + 200]
        for t, v in zip(part, await emb.embed_documents(part), strict=True):
            cache.put(EMBED_MODEL, "doc", t, v)
        print(f"  {min(start + 200, len(missing))}/{len(missing)}", flush=True)
    qv = []
    for q in queries:
        v = cache.get(EMBED_MODEL, "code-query", q)
        if v is None:
            v = await emb.embed_query(q, code=True)
            cache.put(EMBED_MODEL, "code-query", q, v)
        qv.append(v)
    return [cache.get(EMBED_MODEL, "doc", t) for t in docs], qv


def rrf(*rankings: list[int], k: int = 60) -> list[int]:
    score: dict[int, float] = {}
    for ranking in rankings:
        for r, i in enumerate(ranking):
            score[i] = score.get(i, 0) + 1 / (k + r + 1)
    return sorted(score, key=score.get, reverse=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--embed", action="store_true", help="add vector and hybrid search (Jina, cached)")
    args = ap.parse_args()
    sys.path.insert(0, str(EVALS))
    files, commit = corpus()
    questions = [
        json.loads(line)
        for line in (EVALS / "code" / "questions.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    gold = gold_lines(files)
    missing = [q["id"] for q in questions if (q["path"], q["symbol"]) not in gold]
    if missing:
        raise SystemExit(f"gold definitions not found: {missing}")
    rows, per_q = [], {}
    all_variants = variants(files)
    embed_chunks = all_variants.pop("embed")
    rankers: dict[str, tuple[list, object]] = {}
    for name, chunks in all_variants.items():
        bm25 = BM25Okapi([search_tokens(text) for *_, text in chunks])

        def by_bm25(qi, q, bm25=bm25):
            scores = bm25.get_scores(search_tokens(q["q"]))
            return sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)

        rankers[name] = (chunks, by_bm25)
    if args.embed:
        # the same chunk list as "ast-scope" (same order), embedded as the indexer embeds it
        assert [c[:3] for c in embed_chunks] == [c[:3] for c in all_variants["ast-scope"]]
        dv, qv = asyncio.run(embed_all([c[3] for c in embed_chunks], [q["q"] for q in questions]))

        def by_vector(qi, q):
            sims = [sum(a * b for a, b in zip(qv[qi], d, strict=True)) if d else -math.inf for d in dv]
            return sorted(range(len(dv)), key=lambda i: sims[i], reverse=True)

        scope_rank = rankers["ast-scope"][1]
        rankers["vector"] = (all_variants["ast-scope"], by_vector)
        rankers["hybrid"] = (
            all_variants["ast-scope"],
            lambda qi, q: rrf(scope_rank(qi, q)[:20], by_vector(qi, q)[:20]),  # as production: top 20 each
        )
    for name, (chunks, rank_fn) in rankers.items():
        hits = {k: 0 for k in KS}
        rr = 0.0
        for qi, q in enumerate(questions):
            line = gold[(q["path"], q["symbol"])]
            order = rank_fn(qi, q)[:20]
            rank = next(
                (
                    r
                    for r, i in enumerate(order, 1)
                    if chunks[i][0] == q["path"] and chunks[i][1] <= line <= chunks[i][2]
                ),
                None,
            )
            per_q.setdefault(q["id"], {})[name] = rank
            for k in KS:
                hits[k] += rank is not None and rank <= k
            rr += 1 / rank if rank else 0
        n = len(questions)
        tokens = [count_tokens(text) for *_, text in chunks]
        rows.append((name, *(hits[k] / n for k in KS), rr / n, len(chunks), sum(tokens) / len(tokens)))

    lines = [
        f"# Code retrieval: {'AST vs line chunks, keywords vs vectors' if args.embed else 'AST vs line chunks'} "
        f"({dt.date.today().isoformat()})",
        "",
        f"- corpus: this repository at {commit[:12]} ({len(files)} files kept after filters), "
        f"{len(questions)} questions",
        "- ranker: code-aware BM25 (no model calls); hit = a chunk of the gold file holding the definition's "
        "first line",
        *(
            [
                f"- vector: the AST chunks embedded as the indexer embeds them, {EMBED_MODEL} (query task: retrieval "
                "query); hybrid: reciprocal rank fusion of ast-scope BM25 and vector, top 20 each, as in production"
            ]
            if args.embed
            else []
        ),
        "",
        "| variant | Hit@1 | Hit@3 | Hit@5 | Hit@10 | MRR@20 | chunks | avg tokens |",
        "|---|---|---|---|---|---|---|---|",
        *[
            f"| {r[0]} | {r[1]:.2f} | {r[2]:.2f} | {r[3]:.2f} | {r[4]:.2f} | {r[5]:.2f} | {r[6]} | {r[7]:.0f} |"
            for r in rows
        ],
        "",
        "Per question (rank of the first hit, – = not in the top 20):",
        "",
        "| id | " + " | ".join(rankers) + " |",
        "|---" * (len(rankers) + 1) + "|",
        *[f"| {qid} | " + " | ".join(str(r.get(v) or "–") for v in rankers) + " |" for qid, r in per_q.items()],
    ]
    report = "\n".join(lines) + "\n"
    out = EVALS / "results" / f"{dt.date.today().isoformat()}_code_{'retrieval' if args.embed else 'chunking'}.md"
    out.write_text(report, encoding="utf-8")
    print(report)
    print(f"saved {out.relative_to(BACKEND)}")


if __name__ == "__main__":
    main()
