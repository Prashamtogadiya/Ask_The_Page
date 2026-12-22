# Evaluation summary

Golden set: 9 frozen pages (Wikipedia ×2, MDN, Python docs, pgvector README, FastAPI docs, API docs ×2,
a blog post), 34 questions (28 answerable, 6 unanswerable), each with exact gold quotes.
Re-run: `uv run python evals/run_retrieval_eval.py [--model …] [--rerank] [--mmr λ]` and
`uv run python evals/run_answer_eval.py` (cached; re-runs only pay for what changed).

## Retrieval (28 answerable questions, chunk size 400/50)

| Ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| BM25 (week 2 baseline, uncleaned) | 0.61 | 0.93 | 0.96 | 0.78 | 0.96 |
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

## Answer quality (first 23 of 34 questions; the rest hit Groq's free daily token cap)

| Metric | Result |
|---|---|
| Correct (Gemini judge, a different provider from the Groq answer model) | 20/20 (100%) |
| Faithful to the excerpts (judge) | 19/20 (95%); 1 partial: a neighbouring chunk cited |
| Abstains on unanswerable questions | 3/3 |
| False abstentions | 0/20 |
| Gold chunk reached the prompt | 20/20 |
| Answer cites the gold chunk | 18/20 (90%) |

Caveats:
- A small set (one question ≈ 4–5 points).
- An AI wrote the questions (to be reviewed by a human).
- The judge isn't calibrated yet: compare it with your own grades in `*_judge_calibration.csv`.
- Latency from this run is not meaningful, because it includes rate-limit waits.

Pending:
- The 11 remaining questions (after Groq's daily reset).
- E12: Gemini vs Jina embeddings (after the Gemini quota reset).
- E1: chunk sizes 200 / 600.
- Judge calibration.
