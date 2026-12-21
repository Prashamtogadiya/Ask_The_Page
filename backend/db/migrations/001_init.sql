-- 001_init.sql — pages, chunks (vector + text), answer cache.
-- Applied by: uv run python scripts/migrate.py   (tracked in schema_migrations)
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS pages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url           text NOT NULL,
  title         text NOT NULL DEFAULT '',
  content_hash  text NOT NULL UNIQUE,            -- same content → skip all work
  source_type   text NOT NULL,                   -- html | pdf | youtube | selection
  markdown      text NOT NULL,                   -- kept for re-chunking experiments and eval snapshots
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
  n_tokens      int  NOT NULL,
  n_chunks      int  NOT NULL,
  strategy      text NOT NULL,                   -- stuff | rag
  embed_model   text,                            -- NULL when the page is small enough to need no embeddings
  embed_dim     int,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chunks (
  id              bigserial PRIMARY KEY,
  page_id         uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  chunk_no        int  NOT NULL,                 -- shown to the model as [c<chunk_no>]
  heading_path    text NOT NULL DEFAULT '',
  content         text NOT NULL,
  token_count     int  NOT NULL,
  flagged         boolean NOT NULL DEFAULT false,  -- injection scan (week 6)
  injection_score real,
  embedding       vector(768),                   -- NULL for "stuff" pages (no retrieval needed)
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  UNIQUE (page_id, chunk_no)
);
CREATE INDEX IF NOT EXISTS chunks_page_id_idx ON chunks (page_id);
CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS chunks_tsv_gin ON chunks USING gin (tsv);

CREATE TABLE IF NOT EXISTS answer_cache (              -- used from week 7
  key         text PRIMARY KEY,                       -- hash(content_hash, question, model, prompt_version)
  answer      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
