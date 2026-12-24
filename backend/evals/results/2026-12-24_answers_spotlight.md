# Answer-quality eval — 2026-12-24

- config: `w4-format-v1|chunker3|openai/gpt-oss-120b|openai/gpt-oss-20b|rerankTrue|verifyTrue|budget3000|spotlight` · judge: gemini-3.5-flash-lite (Gemini, a different provider from the Groq answer model)
- questions: 34 (28 answerable, 6 unanswerable)

| metric | value |
|---|---|
| **Correct** (judge) | 100% correct · 0% partially correct · 0% incorrect |
| **Faithful** to excerpts (judge) | 100% faithful · 0% partially faithful · 0% unfaithful |
| **Abstains when it should** (unanswerable) | 6/6 (100%) |
| **False abstentions** (answerable but said 'doesn't say') | 0/28 |
| Context recall (gold chunk reached the prompt) | 28/28 (100%) |
| **Gold cited** (answer cites the gold chunk) | 26/28 (93%) |
| Answers with ≥1 citation | 28/28 |
| Verifier verdicts | {'supported': 22, 'skipped': 12} |
| Latency p50 / p95 (in-process) | 19.5s / 27.5s |
| Input tokens per answer (median) | 3745 |

**Not fully correct or not faithful (for review)**

