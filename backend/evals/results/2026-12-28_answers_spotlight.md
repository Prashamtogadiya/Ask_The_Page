# Answer-quality eval — 2026-12-28

- config: `w4-format-v1|chunker3|openai/gpt-oss-120b||pipeline-2026-12-28b|openai/gpt-oss-20b|rerankTrue|verifyTrue|budget3000|spotlight` · judge: gemini:gemini-3.5-flash-lite (another provider than the answering model)
- questions: 29 (24 answerable, 5 unanswerable)

| metric | value |
|---|---|
| **Correct** (judge) | 96% correct · 4% partially correct · 0% incorrect |
| **Faithful** to excerpts (judge) | 96% faithful · 4% partially faithful · 0% unfaithful |
| **Abstains when it should** (unanswerable) | 5/5 (100%) |
| **False abstentions** (answerable but said 'doesn't say') | 0/24 |
| Context recall (gold chunk reached the prompt) | 24/24 (100%) |
| **Gold cited** (answer cites the gold chunk) | 23/24 (96%) |
| Answers with ≥1 citation | 24/24 |
| Verifier verdicts | {'supported': 18, 'skipped': 11} |
| Latency p50 / p95 (in-process) | 15.9s / 24.8s |
| Input tokens per answer (median) | 3742 |

**Not fully correct or not faithful (for review)**

- q03 (wiki-1971-war, multi_section): partially_correct/partially_faithful — The assistant incorrectly claims that Pakistan returned captured territory to India under the agreement (contradicting the text which states Pakistan retained Chhamb and both sides kept territory they captured in Kashmir).
