# Retrieval eval — 2026-12-22

- pages: 9 · questions: 34 (28 answerable) · chunk size 200/25
- embedding model: jina-embeddings-v5-text-nano · new embeddings this run: 0
- chunks per page: angolaid-getting-started 32, angolaid-rate-limits 10, fastapi-sse 21, github-pgvector 96, mdn-highlight-api 18, medium-embeddings-blog 28, python-zoneinfo 24, wiki-1971-war 238, wiki-llm 184
- unreachable gold quotes (split across chunks / in headings): none

| ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| bm25 | 0.79 | 0.93 | 0.93 | 0.86 | 1.00 |
| vector | 0.79 | 0.89 | 0.96 | 0.86 | 1.00 |
| hybrid | 0.71 | 0.96 | 1.00 | 0.84 | 1.00 |
| hybrid+rerank | 0.96 | 1.00 | 1.00 | 0.98 | 1.00 |

**Hit@5 by category**

| category | n | bm25 | vector | hybrid | hybrid+rerank |
|---|---|---|---|---|---|
| factual | 8 | 0.88 | 0.88 | 1.00 | 1.00 |
| multi_section | 8 | 1.00 | 1.00 | 1.00 | 1.00 |
| numeric | 8 | 1.00 | 1.00 | 1.00 | 1.00 |
| table | 4 | 0.75 | 1.00 | 1.00 | 1.00 |

**Questions missed (not in top 5) by at least one ranker**

- q13 (github-pgvector, table): In which pgvector release did vector_dims start working on sparse vectors? — ranks bm25=13, vector=1, hybrid=4, hybrid+rerank=1
- q16 (github-pgvector, factual): Can a database using pgvector be replicated? — ranks bm25=9, vector=1, hybrid=2, hybrid+rerank=1
- q23 (python-zoneinfo, factual): How can I make zoneinfo ignore the operating system's time zone files and only use the tzdata package? — ranks bm25=1, vector=6, hybrid=3, hybrid+rerank=1
