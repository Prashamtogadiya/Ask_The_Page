# Retrieval eval — 2026-12-21

- pages: 9 · questions: 34 (28 answerable) · chunk size 400/50
- embedding model: jina-embeddings-v5-text-nano · new embeddings this run: 597
- chunks per page: angolaid-getting-started 19, angolaid-rate-limits 6, fastapi-sse 12, github-pgvector 80, mdn-highlight-api 14, medium-embeddings-blog 21, python-zoneinfo 16, wiki-1971-war 236, wiki-llm 165
- unreachable gold quotes (split across chunks / in headings): none

| ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| bm25 | 0.61 | 0.93 | 0.96 | 0.78 | 0.96 |
| vector | 0.71 | 0.93 | 1.00 | 0.83 | 1.00 |
| hybrid | 0.79 | 0.93 | 0.96 | 0.87 | 1.00 |

**Hit@5 by category**

| category | n | bm25 | vector | hybrid |
|---|---|---|---|---|
| factual | 8 | 1.00 | 1.00 | 1.00 |
| multi_section | 8 | 1.00 | 1.00 | 1.00 |
| numeric | 8 | 1.00 | 1.00 | 1.00 |
| table | 4 | 0.75 | 1.00 | 0.75 |

**Questions missed (not in top 5) by at least one ranker**

- q13 (github-pgvector, table): In which pgvector release did vector_dims start working on sparse vectors? — ranks bm25=None, vector=2, hybrid=10
