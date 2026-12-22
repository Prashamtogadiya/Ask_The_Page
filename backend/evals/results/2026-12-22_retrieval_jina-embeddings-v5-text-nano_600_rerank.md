# Retrieval eval — 2026-12-22

- pages: 9 · questions: 34 (28 answerable) · chunk size 600/75
- embedding model: jina-embeddings-v5-text-nano · new embeddings this run: 0
- chunks per page: angolaid-getting-started 14, angolaid-rate-limits 6, fastapi-sse 10, github-pgvector 69, mdn-highlight-api 10, medium-embeddings-blog 16, python-zoneinfo 11, wiki-1971-war 83, wiki-llm 71
- unreachable gold quotes (split across chunks / in headings): none

| ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| bm25 | 0.75 | 0.93 | 0.96 | 0.84 | 0.96 |
| vector | 0.64 | 0.93 | 0.96 | 0.79 | 1.00 |
| hybrid | 0.75 | 0.93 | 0.96 | 0.85 | 1.00 |
| hybrid+rerank | 0.96 | 1.00 | 1.00 | 0.98 | 1.00 |

**Hit@5 by category**

| category | n | bm25 | vector | hybrid | hybrid+rerank |
|---|---|---|---|---|---|
| factual | 8 | 1.00 | 0.88 | 1.00 | 1.00 |
| multi_section | 8 | 1.00 | 1.00 | 1.00 | 1.00 |
| numeric | 8 | 1.00 | 1.00 | 1.00 | 1.00 |
| table | 4 | 0.75 | 1.00 | 0.75 | 1.00 |

**Questions missed (not in top 5) by at least one ranker**

- q09 (mdn-highlight-api, factual): Which CSS pseudo-element do I use to style a highlight I registered in JavaScript? — ranks bm25=1, vector=7, hybrid=4, hybrid+rerank=2
- q13 (github-pgvector, table): In which pgvector release did vector_dims start working on sparse vectors? — ranks bm25=20, vector=2, hybrid=7, hybrid+rerank=1
