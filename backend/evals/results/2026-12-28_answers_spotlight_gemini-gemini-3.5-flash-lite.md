# Answer-quality eval — 2026-12-28

- config: `w4-format-v1|chunker3|gemini:gemini-3.5-flash-lite|gemini:gemini-3.5-flash-lite|pipeline-2026-12-28b|openai/gpt-oss-20b|rerankTrue|verifyTrue|budget3000|spotlight` · judge: groq:openai/gpt-oss-120b (another provider than the answering model)
- questions: 34 (28 answerable, 6 unanswerable)

| metric | value |
|---|---|
| **Correct** (judge) | 93% correct · 7% partially correct · 0% incorrect |
| **Faithful** to excerpts (judge) | 96% faithful · 0% partially faithful · 4% unfaithful |
| **Abstains when it should** (unanswerable) | 6/6 (100%) |
| **False abstentions** (answerable but said 'doesn't say') | 0/28 |
| Context recall (gold chunk reached the prompt) | 28/28 (100%) |
| **Gold cited** (answer cites the gold chunk) | 27/28 (96%) |
| Answers with ≥1 citation | 28/28 |
| Verifier verdicts | {'supported': 19, 'unchecked': 3, 'skipped': 12} |
| Latency p50 / p95 (in-process) | 3.5s / 4.6s |
| Input tokens per answer (median) | 3928 |

**Not fully correct or not faithful (for review)**

- q07 (wiki-llm, factual): correct/unfaithful — The answer captures the key fact about sycophancy but cites the wrong excerpt; the sycophancy description is not in c42, so the factual claims lack proper support.
- q16 (github-pgvector, factual): partially_correct/faithful — The answer confirms replication and cites WAL, matching the reference, but omits the point-in-time recovery detail, so it's not fully complete.
- q27 (angolaid-rate-limits, numeric): partially_correct/faithful — The answer gives the 300 per minute limit but omits the fact that there is no daily limit, so it is only partially correct, while the stated fact is supported by the excerpt.
