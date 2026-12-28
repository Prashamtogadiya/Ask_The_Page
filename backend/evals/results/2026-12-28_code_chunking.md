# Code retrieval: AST vs line chunks (2026-12-28)

- corpus: this repository at bc537865f83f (284 files kept after filters), 20 questions
- ranker: code-aware BM25 (no model calls); hit = a chunk of the gold file holding the definition's first line

| variant | Hit@1 | Hit@3 | Hit@5 | Hit@10 | MRR@20 | chunks | avg tokens |
|---|---|---|---|---|---|---|---|
| line | 0.15 | 0.30 | 0.50 | 0.65 | 0.30 | 1262 | 398 |
| ast-bare | 0.20 | 0.45 | 0.55 | 0.70 | 0.35 | 1283 | 391 |
| ast-scope | 0.20 | 0.45 | 0.55 | 0.65 | 0.35 | 1283 | 397 |
| ast | 0.10 | 0.40 | 0.55 | 0.65 | 0.29 | 1283 | 406 |

Per question (rank of the first hit, – = not in the top 20):

| id | line | ast-bare | ast-scope | ast |
|---|---|---|---|---|
| c01 | 18 | – | – | – |
| c02 | 5 | 1 | 1 | 2 |
| c03 | 4 | 5 | 5 | 5 |
| c04 | 13 | – | – | – |
| c05 | 6 | 10 | 11 | 13 |
| c06 | 12 | 7 | 7 | 7 |
| c07 | – | – | – | – |
| c08 | 3 | 3 | 3 | 4 |
| c09 | 2 | 2 | 2 | 2 |
| c10 | – | – | – | – |
| c11 | 6 | 2 | 2 | 2 |
| c12 | 1 | 1 | 1 | 1 |
| c13 | 1 | 2 | 2 | 2 |
| c14 | 10 | 10 | 10 | 10 |
| c15 | – | – | – | – |
| c16 | 2 | 3 | 3 | 3 |
| c17 | 4 | 4 | 4 | 4 |
| c18 | 1 | 1 | 1 | 1 |
| c19 | 4 | 1 | 1 | 2 |
| c20 | – | – | – | – |
