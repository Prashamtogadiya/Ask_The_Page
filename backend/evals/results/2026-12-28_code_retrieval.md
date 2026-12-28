# Code retrieval: AST vs line chunks, keywords vs vectors (2026-12-28)

- corpus: this repository at 63328cde92d2 (289 files kept after filters), 20 questions
- ranker: code-aware BM25 (no model calls); hit = a chunk of the gold file holding the definition's first line
- vector: the AST chunks embedded as the indexer embeds them, jina-embeddings-v5-text-nano (query task: retrieval query); hybrid: reciprocal rank fusion of ast-scope BM25 and vector, top 20 each, as in production

| variant | Hit@1 | Hit@3 | Hit@5 | Hit@10 | MRR@20 | chunks | avg tokens |
|---|---|---|---|---|---|---|---|
| line | 0.15 | 0.30 | 0.50 | 0.65 | 0.29 | 1295 | 397 |
| ast-bare | 0.20 | 0.45 | 0.55 | 0.70 | 0.35 | 1313 | 392 |
| ast-scope | 0.20 | 0.45 | 0.55 | 0.65 | 0.35 | 1313 | 398 |
| ast | 0.10 | 0.40 | 0.55 | 0.65 | 0.29 | 1313 | 407 |
| vector | 0.35 | 0.60 | 0.65 | 0.75 | 0.48 | 1313 | 398 |
| hybrid | 0.35 | 0.60 | 0.70 | 0.80 | 0.51 | 1313 | 398 |

Per question (rank of the first hit, – = not in the top 20):

| id | line | ast-bare | ast-scope | ast | vector | hybrid |
|---|---|---|---|---|---|---|
| c01 | 20 | – | – | – | – | – |
| c02 | 5 | 1 | 1 | 2 | 3 | 1 |
| c03 | 4 | 5 | 5 | 5 | 6 | 2 |
| c04 | 13 | – | – | – | 9 | 15 |
| c05 | 6 | 10 | 11 | 14 | 11 | 4 |
| c06 | 12 | 7 | 7 | 7 | 2 | 3 |
| c07 | – | – | – | – | 14 | – |
| c08 | 3 | 3 | 3 | 4 | 1 | 1 |
| c09 | 3 | 3 | 3 | 3 | 1 | 1 |
| c10 | – | – | – | – | 4 | 9 |
| c11 | 6 | 2 | 2 | 2 | 1 | 1 |
| c12 | 1 | 1 | 1 | 1 | 1 | 1 |
| c13 | 1 | 2 | 2 | 2 | 1 | 1 |
| c14 | 10 | 10 | 10 | 10 | 1 | 2 |
| c15 | – | – | – | – | 3 | 6 |
| c16 | 2 | 2 | 2 | 2 | 3 | 2 |
| c17 | 4 | 4 | 4 | 4 | 1 | 2 |
| c18 | 1 | 1 | 1 | 1 | – | 4 |
| c19 | 4 | 1 | 1 | 2 | 2 | 1 |
| c20 | – | – | – | – | – | – |
