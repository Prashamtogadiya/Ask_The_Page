"""Latency benchmark: what the side panel feels, measured over HTTP against the RUNNING server.

It indexes the golden pages (tagged ?askthepage-bench=1, deleted again at the end), asks every golden
question once with `fresh` (no answer cache), then asks a few of them again to time cached answers.
Production settings apply as the server runs them: Groq answers with the Gemini fallback on, verifier,
rerank, defenses.

Run from backend/ with the server up (uv run python run.py):
    uv run python evals/run_latency.py [--gap 30] [--limit N] [--base http://127.0.0.1:8000]

--gap spaces the questions out (seconds). Groq's free tier allows ~8K tokens a minute and one question
uses ~4-7K (answer + verifier), so back-to-back questions measure the fallback, not normal use.

Metrics per question: time to the first status event (the panel shows progress), time to the first
answer token (TTFT, client-side and the server's own), total time, model, route, retries, tokens.
"""

import argparse
import asyncio
import datetime as dt
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

import httpx

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "evals"))
sys.stdout.reconfigure(encoding="utf-8")

from run_retrieval_eval import load_page  # noqa: E402

from app.config import get_settings  # noqa: E402

EVALS = BACKEND / "evals"
BENCH_TAG = "askthepage-bench=1"


def pct(values: list[float], p: float) -> float | None:
    """Nearest-rank percentile (no interpolation: with few samples it reports a value that happened)."""
    if not values:
        return None
    v = sorted(values)
    return v[max(0, min(len(v) - 1, -(-len(v) * p // 100) - 1))]


async def sse(client: httpx.AsyncClient, path: str, body: dict):
    """Yield (event, data, seconds since the request started) from a server-sent-event stream."""
    t0 = time.perf_counter()
    async with client.stream("POST", path, json=body) as r:
        r.raise_for_status()
        event, data = "message", []
        async for line in r.aiter_lines():
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data.append(line[5:].strip())
            elif not line and data:
                raw = "\n".join(data)
                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError:
                    payload = raw
                yield event, payload, time.perf_counter() - t0
                event, data = "message", []


async def ask(client: httpx.AsyncClient, page_id: str, question: str, fresh: bool) -> dict:
    first_event = first_token = None
    done: dict = {}
    error = None
    t0 = time.perf_counter()
    async for event, data, t in sse(client, "/v1/chat", {"page_id": page_id, "question": question, "fresh": fresh}):
        if first_event is None:
            first_event = t
        if event == "token" and first_token is None:
            first_token = t
        elif event == "done":
            done = data
        elif event == "error":
            error = data.get("code") if isinstance(data, dict) else str(data)
    return {
        "first_event_s": first_event,
        "ttft_s": first_token,
        "total_s": time.perf_counter() - t0,
        "server_ttft_s": (done.get("ttft_ms") or 0) / 1000 or None,
        "model": done.get("model"),
        "route": done.get("route"),
        "attempts": done.get("attempts", 0),
        "cached": done.get("cached", False),
        "tokens_in": (done.get("tokens") or {}).get("in"),
        "strategy": (done.get("context") or {}).get("strategy"),
        "error": error,
    }


def stats_row(name: str, rows: list[dict]) -> str:
    def f(key, p):
        v = pct([r[key] for r in rows if r[key] is not None], p)
        return "—" if v is None else f"{v:.2f}s"

    return (
        f"| {name} | {len(rows)} | {f('first_event_s', 50)} | {f('ttft_s', 50)} / {f('ttft_s', 95)} "
        f"| {f('total_s', 50)} / {f('total_s', 95)} |"
    )


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8000")
    ap.add_argument("--gap", type=float, default=30.0, help="seconds between questions")
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--cached", type=int, default=5, help="questions to repeat for the answer-cache timing")
    ap.add_argument(
        "--ingest-gap",
        type=float,
        default=60.0,
        help="seconds between indexing pages: back to back, the embedding rate limiter (Gemini's tokens per"
        " minute) would pause for up to a minute, which measures the limiter, not indexing",
    )
    args = ap.parse_args()

    s = get_settings()
    token = s.api_token.get_secret_value() if s.api_token else ""
    qa = [json.loads(x) for x in (EVALS / "datasets" / "golden_qa.jsonl").read_text(encoding="utf-8").splitlines() if x]
    if args.limit:
        qa = qa[: args.limit]
    pages_meta = {p["slug"]: p for p in json.loads((EVALS / "pages.json").read_text(encoding="utf-8"))}
    timeout = httpx.Timeout(180.0, connect=5.0)
    async with httpx.AsyncClient(base_url=args.base, headers={"X-API-Token": token}, timeout=timeout) as client:
        try:
            (await client.get("/v1/health")).raise_for_status()
        except httpx.HTTPError as e:
            sys.exit(f"server not reachable at {args.base} ({type(e).__name__}); start it with: uv run python run.py")

        # 1. index the pages the questions need
        page_ids, ingest = {}, []
        for n, slug in enumerate(sorted({q["page"] for q in qa})):
            if n:
                await asyncio.sleep(args.ingest_gap)
            title, md = load_page(slug)
            url = pages_meta[slug]["url"]
            url += ("&" if "?" in url else "?") + BENCH_TAG
            t0 = time.perf_counter()
            r = await client.post(
                "/v1/pages/ingest", json={"url": url, "title": title, "markdown": md, "reindex": True}
            )
            r.raise_for_status()
            body = r.json()
            page_ids[slug] = body["page_id"]
            ingest.append(
                {
                    "slug": slug,
                    "s": time.perf_counter() - t0,
                    "chunks": body["n_chunks"],
                    "strategy": body["strategy"],
                    "embedded": body.get("embedded_chunks"),
                    "embed_s": (body.get("embed_ms") or 0) / 1000,
                    "model": body.get("embed_model"),
                }
            )
            print(f"indexed {slug}: {ingest[-1]['s']:.2f}s, {body['n_chunks']} chunks ({body['strategy']})", flush=True)

        # 2. every question once, no answer cache
        rows = []
        try:
            for i, q in enumerate(qa, 1):
                if i > 1:
                    await asyncio.sleep(args.gap)
                r = await ask(client, page_ids[q["page"]], q["question"], fresh=True)
                r["id"] = q["id"]
                rows.append(r)
                ttft = f"{r['ttft_s']:.2f}s" if r["ttft_s"] is not None else "—"
                print(
                    f"[{i}/{len(qa)}] {q['id']} ttft={ttft} total={r['total_s']:.2f}s model={r['model']} "
                    f"route={r['route']} attempts={r['attempts']} {r['error'] or ''}",
                    flush=True,
                )

            # 3. the answer cache: the same questions again, cache allowed
            cached = []
            for q in [q for q in qa if q["answerable"]][: args.cached]:
                r = await ask(client, page_ids[q["page"]], q["question"], fresh=False)
                cached.append(r)
                print(f"[cache] {q['id']} total={r['total_s']:.3f}s cached={r['cached']}", flush=True)
        finally:
            for pid in page_ids.values():
                await client.delete(f"/v1/pages/{pid}")
            print(f"deleted the {len(page_ids)} benchmark pages", flush=True)

    report(rows, cached, ingest, args, s.answer_model)
    return 0


def report(rows: list[dict], cached: list[dict], ingest: list[dict], args, answer_model: str) -> None:
    ok = [r for r in rows if not r["error"]]
    by_model, by_route = defaultdict(list), defaultdict(list)
    for r in ok:
        by_model[r["model"] or "?"].append(r)
        by_route[r["route"] or "?"].append(r)
    retried = [r for r in ok if r["attempts"]]
    ing = [i["s"] for i in ingest]
    lines = [
        f"# Latency benchmark ({dt.date.today()})",
        "",
        f"- {len(rows)} golden questions over HTTP against the running server, one every {args.gap:.0f}s,"
        f" `fresh` (no answer cache); production settings (answer model `{answer_model}`, fallback on)",
        f"- errors: {len(rows) - len(ok)}"
        + (f" ({', '.join(sorted({r['error'] for r in rows if r['error']}))})" if len(ok) < len(rows) else ""),
        f"- answered by the fallback model: {sum(r['model'] != answer_model for r in ok)}/{len(ok)}",
        f"- verifier retries (wider second search): {len(retried)}/{len(ok)}",
        "",
        "| | n | first status p50 | TTFT p50 / p95 | total p50 / p95 |",
        "|---|---|---|---|---|",
        stats_row("**all**", ok),
        *[stats_row(f"model `{m}`", rs) for m, rs in sorted(by_model.items())],
        *[stats_row(f"route `{rt}`", rs) for rt, rs in sorted(by_route.items())],
        *([stats_row("with a verifier retry", retried)] if retried else []),
        "",
        "TTFT is measured in the client, from sending the request to the first answer token. The panel"
        " shows a status line before that (first status).",
        "",
        "## Answer cache",
        "",
        f"- {sum(c['cached'] for c in cached)}/{len(cached)} repeats served from the cache",
        f"- total p50 {pct([c['total_s'] for c in cached], 50) or 0:.3f}s"
        f" (vs {pct([r['total_s'] for r in ok], 50) or 0:.2f}s uncached)",
        "",
        "## Indexing (re-index of each page: embeddings and the injection scan run in parallel)",
        "",
        f"- p50 {pct(ing, 50) or 0:.2f}s, max {max(ing, default=0):.2f}s over {len(ing)} pages,"
        f" {args.ingest_gap:.0f}s apart",
        "",
        "| page | chunks | strategy | embedding model | embedding | total |",
        "|---|---|---|---|---|---|",
        *[
            f"| {i['slug']} | {i['chunks']} | {i['strategy']} | {i['model'] or 'none'} | {i['embed_s']:.2f}s"
            f" | {i['s']:.2f}s |"
            for i in ingest
        ],
    ]
    text = "\n".join(lines) + "\n"
    print("\n" + text)
    out = EVALS / "results" / f"{dt.date.today()}_latency.md"
    out.write_text(text, encoding="utf-8")
    (EVALS / "results" / f"{dt.date.today()}_latency.jsonl").write_text(
        "\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8"
    )
    print(f"saved {out.relative_to(BACKEND)}")


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
