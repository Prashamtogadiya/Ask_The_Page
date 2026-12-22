# Retrieval eval — 2026-12-22

- pages: 9 · questions: 34 (28 answerable) · chunk size 400/50
- embedding model: jina-embeddings-v5-text-nano · new embeddings this run: 290
- chunks per page: angolaid-getting-started 18, angolaid-rate-limits 6, fastapi-sse 11, github-pgvector 76, mdn-highlight-api 13, medium-embeddings-blog 19, python-zoneinfo 14, wiki-1971-war 118, wiki-llm 93
- unreachable gold quotes (split across chunks / in headings): none

| ranker | Hit@1 | Hit@3 | Hit@5 | MRR | Hit@budget |
|---|---|---|---|---|---|
| bm25 | 0.64 | 0.93 | 0.96 | 0.78 | 0.96 |
| vector | 0.68 | 0.86 | 0.93 | 0.79 | 1.00 |
| hybrid | 0.71 | 0.93 | 0.96 | 0.83 | 1.00 |
| vector+rerank | 0.93 | 0.96 | 1.00 | 0.95 | 1.00 |
| hybrid+rerank | 0.93 | 1.00 | 1.00 | 0.96 | 1.00 |
| vector+mmr0.7 | 0.68 | 0.89 | 0.93 | 0.79 | 1.00 |

**Hit@5 by category**

| category | n | bm25 | vector | hybrid | vector+rerank | hybrid+rerank | vector+mmr0.7 |
|---|---|---|---|---|---|---|---|
| factual | 8 | 1.00 | 0.88 | 1.00 | 1.00 | 1.00 | 0.88 |
| multi_section | 8 | 1.00 | 0.88 | 1.00 | 1.00 | 1.00 | 1.00 |
| numeric | 8 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 0.88 |
| table | 4 | 0.75 | 1.00 | 0.75 | 1.00 | 1.00 | 1.00 |

**Questions missed (not in top 5) by at least one ranker**

- q07 (wiki-llm, factual): What does it mean when people say a chatbot is sycophantic? — ranks bm25=2, vector=7, hybrid=2, vector+rerank=1, hybrid+rerank=1, vector+mmr0.7=3
- q13 (github-pgvector, table): In which pgvector release did vector_dims start working on sparse vectors? — ranks bm25=None, vector=2, hybrid=12, vector+rerank=1, hybrid+rerank=1, vector+mmr0.7=3
- q14 (github-pgvector, numeric): What's the default value of the HNSW m parameter, and what does it control? — ranks bm25=1, vector=3, hybrid=1, vector+rerank=1, hybrid+rerank=1, vector+mmr0.7=9
- q15 (github-pgvector, multi_section): Should I pick HNSW or IVFFlat if build time and memory matter more than query speed? — ranks bm25=3, vector=6, hybrid=4, vector+rerank=1, hybrid+rerank=1, vector+mmr0.7=4
- q23 (python-zoneinfo, factual): How can I make zoneinfo ignore the operating system's time zone files and only use the tzdata package? — ranks bm25=1, vector=5, hybrid=1, vector+rerank=5, hybrid+rerank=1, vector+mmr0.7=6
