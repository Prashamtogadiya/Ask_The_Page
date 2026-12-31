# Evaluation summary

Golden set: 9 frozen pages (Wikipedia ×2, MDN, Python docs, pgvector README, FastAPI docs, API docs ×2,
a blog post), 34 questions (28 answerable, 6 unanswerable), each with exact gold quotes.
Re-run: `uv run python evals/run_retrieval_eval.py [--model …] [--rerank] [--mmr λ]` and
`uv run python evals/run_answer_eval.py` (cached; re-runs only pay for what changed).

## Retrieval (28 answerable questions, chunk size 400/50)

| Ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| BM25 (baseline, uncleaned Markdown) | 0.61 | 0.93 | 0.96 | 0.78 | 0.96 |
| BM25 (cleaned Markdown) | 0.64 | 0.93 | 0.96 | 0.78 | 0.96 |
| BM25 + stop words *(rejected)* | 0.64 | 0.89 | 0.89 | 0.76 | 0.96 |
| Vector (Jina v5 nano, 768d) | 0.68 | 0.86 | 0.93 | 0.79 | 1.00 |
| Hybrid (BM25 + vector, RRF) | 0.71 | 0.93 | 0.96 | 0.83 | 1.00 |
| Vector + MMR (λ=0.7) *(rejected)* | 0.68 | 0.89 | 0.93 | 0.79 | 1.00 |
| BM25 + Jina rerank | 0.93 | 0.96 | 0.96 | 0.95 | 0.96 |
| Vector + Jina rerank | 0.96 | 1.00 | 1.00 | 0.98 | 1.00 |
| **Hybrid + Jina rerank (production)** | **0.96** | **1.00** | **1.00** | **0.98** | **1.00** |

Decisions, each backed by the table:
- **Markdown cleaning** (drop link URLs and reference markers): better Hit@1, pages 44–51% smaller.
- **No stop-word removal**: it lowered Hit@5 from 0.96 to 0.89 by dropping "can"/"be".
- **No MMR**: single pages rarely repeat themselves, so it gave no gain.
- **Reranking ON**: Hit@1 0.71 → 0.96, at ~0.4s and ~7K Jina tokens per question.
- **Hybrid over pure vector**: equal here, and more robust for exact names, versions and numbers.

### Chunk size (E1), Jina v5 nano, overlap = size/8

| Chunk size | Chunks (9 pages) | BM25 Hit@1 / MRR | Vector Hit@1 / MRR | Hybrid Hit@5 / MRR | Hybrid + rerank Hit@1 / Hit@5 / MRR |
|---|---|---|---|---|---|
| 200 | 651 | 0.79 / 0.86 | 0.79 / 0.86 | 1.00 / 0.84 | 0.96 / 1.00 / 0.98 |
| **400 (production)** | 368 | 0.64 / 0.78 | 0.68 / 0.79 | 0.96 / 0.83 | 0.96 / 1.00 / 0.98 |
| 600 | 290 | 0.75 / 0.84 | 0.64 / 0.79 | 0.96 / 0.85 | 0.96 / 1.00 / 0.98 |

Small chunks help first-stage ranking. Once the reranker re-reads the candidates, the size no longer matters.
**Keep 400**: the same final quality as 200 with about half the embedding quota, and smaller rerank inputs than 600.

### Embedding model (E12), chunk size 400

| Embeddings | Vector Hit@1 / Hit@5 / MRR | Hybrid Hit@1 / MRR | Hybrid + rerank Hit@1 / Hit@5 / MRR |
|---|---|---|---|
| **gemini-embedding-001** (first in the chain) | **0.86 / 1.00 / 0.91** | 0.75 / 0.85 | 0.96 / 1.00 / 0.98 |
| gemini-embedding-2 | 0.82 / 0.96 / 0.90 | 0.82 / 0.89 | 0.96 / 1.00 / 0.98 |
| jina-embeddings-v5-text-nano | 0.68 / 0.93 / 0.80 | 0.71 / 0.83 | 0.96 / 1.00 / 0.98 |

Gemini 001 is the strongest first stage, which supports the fallback order 001 → 2 → Jina.
With 001 alone, hybrid scored below pure vector (0.85 vs 0.91 MRR). BM25 adds noise to a strong embedding model.
Reranking makes all three equal, so the embedding choice matters mainly when Jina rerank is unavailable.

## Answer quality (all 34 questions, 2026-12-23)

Config: prompt `w4-format-v1`, chunker v3, `gpt-oss-120b` answers, `gpt-oss-20b` verifier, hybrid + rerank,
3,000-token budget. The fallback is off, so every answer is Groq's. The judge is Gemini 3.5 Flash-Lite (a different provider).

| Metric | Result |
|---|---|
| Correct (judge) | **28/28 (100%)** |
| Faithful to the excerpts (judge) | **28/28 (100%)** |
| Abstains on unanswerable questions | **6/6** |
| False abstentions | 0/28 |
| Gold chunk reached the prompt | 28/28 |
| Answer cites the gold chunk | 27/28 (96%)* |
| Verifier verdicts | 22 supported, 12 skipped (whole-page answers or abstentions) |
| Input tokens per answer (median) | 3,576 |

\* The one miss was a parser bug, not a model error. The model cited `[C5]` (capital C) and the parser only accepted `c`.
Fixed on both sides with regression tests, so the same answer now counts.

Earlier partial run (2026-12-22, prompt v3, 23 questions): 20/20 correct, 19/20 faithful, 3/3 abstentions.

Caveats:
- A small set (one question ≈ 3.5 points). A clean sweep here says "no known failures", not "perfect".
- The questions are synthetic (drafted automatically) and still need a human review.
- The judge isn't calibrated yet: grade ~10 rows of `2026-12-23_judge_calibration.csv` to measure agreement.
- Latency here (p50 20 s) includes waiting out Groq per-minute limits, because the fallback is off. It's not the panel's latency.

### With spotlighting on (production since 2026-12-24)

Same 34 questions and config, page and web text wrapped in random-boundary untrusted blocks:

| Metric | Spotlighting off | **Spotlighting on** |
|---|---|---|
| Correct (judge) | 28/28 | **28/28** |
| Faithful to the excerpts (judge) | 28/28 | **28/28** |
| Abstains on unanswerable questions | 6/6 | **6/6** |
| False abstentions | 0/28 | **0/28** |
| Answer cites the gold chunk | 27/28 | 26/28 |
| Input tokens per answer (median) | 3,576 | 3,745 (+5%) |

The citation difference is one answer (q30): with spotlighting it cited the page's opening excerpt, which doesn't
hold its facts (the judge, which checks against all excerpts, missed it). q09 cites a neighbouring excerpt in both
runs. One run each, so within noise; it's the thing to watch if spotlighting changes again.

Pending:
- Judge calibration (human grades).
