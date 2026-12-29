# Chat-thread eval (2026-12-29)

- a synthetic group chat: 282 messages, 4 people, 10 days, facts planted at known places (evals/run_chat_eval.py); 12 questions, scored by exact match of the gold name / number / date
- answer and helper model: gemini:gemini-3.5-flash-lite; embeddings: Jina v5 nano; verifier, reranker, injection scan off
- plain: the page text without chat support, 10 chunks · structured: whole-message chunks, 24 chunks · +records: structured + lookups and the graph (4 topics, 3 decisions, 2 discussions, 2 replies)

| question type | n | plain | structured | +records |
|---|---|---|---|---|
| who said | 4 | 4/4 | 4/4 | 4/4 |
| reply | 2 | 2/2 | 2/2 | 2/2 |
| decision | 2 | 2/2 | 2/2 | 2/2 |
| time | 2 | 1/2 | 1/2 | 2/2 |
| count | 2 | 0/2 | 1/2 | 2/2 |
| **all** | 12 | **9/12** | **10/12** | **12/12** |

Per question (✓ right, ✗ wrong):

| id | question | gold | plain | structured | +records |
|---|---|---|---|---|---|
| w1 | Who said the Lakeside venue was too expensive? | Meera | ✓ | ✓ | ✓ |
| w2 | Who offered to drive everyone? | Kabir | ✓ | ✓ | ✓ |
| w3 | Who reminded everyone about passports? | Kabir | ✓ | ✓ | ✓ |
| w4 | What did Arjun say about the train? | 9:40 + Dadar | ✓ | ✓ | ✓ |
| r1 | Who answered Arjun's question about the trip budget, and how much was it? | Kabir + 40,000 | ✓ | ✓ | ✓ |
| r2 | Who replied to Meera's question about the dates? | you | ✓ | ✓ | ✓ |
| d1 | What did we decide about the hotel? | beach | ✓ | ✓ | ✓ |
| d2 | Who made the final call on the hotel? | you | ✓ | ✓ | ✓ |
| t1 | What did Meera say on December 16? | slides | ✗ | ✗ | ✓ |
| t2 | When did we first talk about the budget? | December 12 | ✓ | ✓ | ✓ |
| c1 | Who sent the most messages in this chat? | Arjun | ✗ | ✓ | ✓ |
| c2 | How many messages did Kabir send? | 50 | ✗ | ✗ | ✓ |

Wrong answers (first 160 characters):

- t1 plain: 'On December 16, Meera Iyer said:\n\n* **"What time is it there?"** at 10:39 [c6].\n* **"Long day"** at 10:55 [c6].\n* **"Sure, no problem"** at 11:09 [c6].\n* **"Wee'
- t1 structured: "This page doesn't say. The excerpts do not contain any messages or chat logs from December 16, 2026."
- c1 plain: 'I\'m just here to help you with the "Trip planning" page! If you\'re curious about the chat logs on the page, you can ask me to summarize the conversation or look'
- c2 plain: "This page doesn't say."
- c2 structured: 'Based on the provided excerpts, Kabir Singh sent 32 messages across the sessions [c0][c1][c2][c3][c6][c9][c10][c16][c18][c20][c21]. Please note that these excer'
