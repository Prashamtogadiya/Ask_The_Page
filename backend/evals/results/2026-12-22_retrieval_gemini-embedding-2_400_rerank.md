# Retrieval eval — 2026-12-22

- pages: 9 · questions: 34 (28 answerable) · chunk size 400/50
- embedding model: gemini-embedding-2 · new embeddings this run: 292
- chunks per page: angolaid-getting-started 18, angolaid-rate-limits 6, fastapi-sse 11, github-pgvector 76, mdn-highlight-api 13, medium-embeddings-blog 19, python-zoneinfo 14, wiki-1971-war 57, wiki-llm 50
- unreachable gold quotes (split across chunks / in headings): none

| ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| bm25 | 0.64 | 0.93 | 0.96 | 0.78 | 0.96 |
| vector | 0.82 | 0.96 | 0.96 | 0.90 | 1.00 |
| hybrid | 0.82 | 0.93 | 0.96 | 0.89 | 1.00 |
| hybrid+rerank | 0.96 | 1.00 | 1.00 | 0.98 | 1.00 |

**Hit@5 by category**

| category | n | bm25 | vector | hybrid | hybrid+rerank |
|---|---|---|---|---|---|
| factual | 8 | 1.00 | 0.88 | 1.00 | 1.00 |
| multi_section | 8 | 1.00 | 1.00 | 1.00 | 1.00 |
| numeric | 8 | 1.00 | 1.00 | 1.00 | 1.00 |
| table | 4 | 0.75 | 1.00 | 0.75 | 1.00 |

**Questions missed (not in top 5) by at least one ranker**

- q09 (mdn-highlight-api, factual): Which CSS pseudo-element do I use to style a highlight I registered in JavaScript? — ranks bm25=2, vector=7, hybrid=4, hybrid+rerank=2
- q13 (github-pgvector, table): In which pgvector release did vector_dims start working on sparse vectors? — ranks bm25=None, vector=1, hybrid=9, hybrid+rerank=1
