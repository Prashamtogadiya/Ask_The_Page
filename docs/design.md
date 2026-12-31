# Design

How AskThePage works, and why it is built this way. Setup and results are in the [README](../README.md); threats and
defenses are in [security.md](security.md).

## Goals

- **Answers you can check.** Every factual sentence cites a passage of the page, and a click shows it there.
- **Honest when the page doesn't say.** It says so, then searches the web, and labels the answer as coming from there.
- **Private by default.** A page is sent only after you choose to use it, to a backend that runs on your own computer.
- **Usable on free API tiers.** Limits per minute and per day are part of the design, not an afterthought.

Not goals: acting on pages (clicking, filling forms), and running models locally.

## The parts

| Part | Job |
|---|---|
| Extension (`extension/`) | Reads the page in the tab, shows the chat, highlights citations, keeps the user's keys |
| Backend (`backend/`) | Indexing, retrieval, the agent, streaming answers over SSE |
| Postgres + pgvector | Pages, chunks, vectors, chat messages, conversation memory, answer cache, job queue |
| Neo4j (optional) | The graph of a group chat: people, replies, topics, decisions |

One Postgres holds almost everything, so there is one thing to back up, and deleting a page removes its text, vectors and
memory together.

## Reading a page

1. The extractor runs in the tab, so it sees what you see, also behind a login. It tries Defuddle, then Readability, then
   the visible text. When most of the content sits in an embedded frame, it reads that frame too.
2. PDFs are downloaded by the panel and read by the backend. YouTube pages use the video's transcript, in sections of
   about two minutes, so a citation can jump to its moment.
3. The panel asks the backend whether it already knows this text (by its hash). If not, it shows what sending it would
   cost, and waits for your choice.

A page is identified by its **content**, not its address. The same address can show different text, and an answer has to
stay with the text it was about.

## Indexing

- **Short pages (up to 2,500 tokens) are read whole.** Searching them would only risk missing something.
- **Longer pages** are split along their headings into chunks of up to 400 tokens. Code blocks and tables stay whole, or
  are split along their syntax or their rows.
- **Embeddings** have 768 dimensions. Three models can fill the same column (Gemini 001, Gemini 2, Jina v5), so a daily
  limit on one doesn't stop indexing. Each page records its model, and its questions use the same one.
- **An injection scan** runs next to the embeddings: a small model looks for text that gives orders to an AI.
- Without an embedding key, or when its limit is used up, keyword search still works, and the panel says so.

## Finding the right passages

```
question ─┬─ BM25 (exact words) ───────┐
          └─ pgvector (meaning), top 20 ┴─ reciprocal rank fusion → Jina rerank → fill 3,000 tokens
```

Keywords find names and error codes, vectors find reworded questions, and the reranker reads the question and each passage
together. The opening of the page comes along when it is short enough, because that is where a subject is usually defined.

## The agent

A LangGraph state machine (`backend/app/agent/graph.py`; the diagram is in the README). Explicit steps make each decision
visible in a trace and testable on its own.

- **Rules first, models second.** Routing and follow-ups call a small model only when simple rules can't decide.
- **A second model checks each searched answer** against the passages. An unsupported answer gets one wider search and one
  retry, then it is shown with a warning.
- **Web search** plans one to three queries. By default it runs by itself; a setting makes the graph pause for approval
  (`interrupt`). The paused state is stored in Postgres, so it survives a restart.
- **Memory** is a checkpoint per conversation. Older turns are folded into a short summary, so a long conversation doesn't
  outgrow the model's limit.
- **Small models get strict JSON** where every field is required, and one retry with a fallback behind it elsewhere.

## Code repositories

On a GitHub or GitLab page the extension downloads the archive with the browser's own access, so private repositories work
without a token. Files are parsed with tree-sitter and split into whole functions and classes. Names go into a symbol
index, so `getUserById` is found exactly. Secrets are removed before anything is stored or sent. A new commit embeds only
the code that changed.

## Group chats

- One reader per site turns the page into messages: sender, time, text, reply. A general reader covers other chat apps.
- A chunk is a run of **whole messages**, so a sentence never loses its sender or its time. A gap of three hours starts a
  new chunk.
- Language models are bad at counting. Questions like "how many messages did Riya send?" are answered with fixed queries
  on Postgres, and "what did we decide?" with fixed queries on the graph. A model picks the query and never writes one.
- Structure (people, replies, order) comes straight from the data. Topics and decisions need a model: one call per
  session, as a background job, so questions work while the graph is being built.

## Keys and models

Models are asked for by job (answer, helper, images, backup, embeddings, reranking, web), and each job can use another
provider. The user's keys stay in the extension, optionally encrypted with a password. They travel in request headers,
live for one request, and are never stored, logged or traced.

## Staying up

- Each provider has a **circuit breaker** and a cap on calls in flight. During an outage answers go to the backup model
  at once.
- **Long work is a job** in Postgres (`FOR UPDATE SKIP LOCKED`, a lease renewed by heartbeat). A crashed worker's job is
  taken over, retries back off, and jobs can be cancelled.
- A wrong setting stops the backend at start-up, with a message, instead of failing on the first question.
- Old rows are removed every hour, and caches have a size limit.

## Decisions

| Decision | Instead of | Why |
|---|---|---|
| A custom `StateGraph` | A ready-made agent | Every step can be seen, tested and measured; the order is fixed where it matters |
| Postgres + pgvector | A separate vector database | One database for vectors, text, memory and jobs, with ordinary SQL filters |
| Own rank fusion, about 20 lines | A library retriever | Full control over the ranking, and one dependency less |
| 768 dimensions | 1,536 or 3,072 | Smaller and faster, within pgvector's index limit, and several providers offer it |
| Reading the page in the tab | Fetching its address from the backend | Works behind logins and on pages built by JavaScript, and skips hidden text |
| SSE over POST | WebSockets | Answers flow one way, and it is plain HTTP |
| CSS Custom Highlight API | Wrapping text in `<mark>` | The page's own markup is never changed |
| Neo4j with fixed queries | Letting a model write Cypher | A fixed query can't be talked into reading or changing something else |
| Keys in the extension | Keys in the backend's settings | Nobody's key is shared, and nobody edits a file |

## Tried and dropped

| Idea | What the measurements said |
|---|---|
| Removing stop words from keyword search | Hit@5 fell from 0.96 to 0.89: "can" and "be" matter in questions |
| MMR (more varied passages) | No gain after reranking |
| Regular expressions against prompt injection | 0 of 12 on attacks they weren't written for |
| Prompt Guard 2 | Missed fake system messages, and flagged harmless text about prompt injection |
| Strict JSON for chat lookups | It fills optional fields too, so questions got dates nobody asked for |

## Known limits

They are listed in the [README](../README.md#limitations).
