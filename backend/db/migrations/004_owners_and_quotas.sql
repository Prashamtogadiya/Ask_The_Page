-- 004_owners_and_quotas.sql — per-user data for the hosted backend (PROJECT_PLAN.md §24.5b).
-- A self-hosted backend has one owner, 'local' (every existing row).

-- Pages belong to an owner; the same content can be indexed by different users, each with their own copy.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS owner_id text NOT NULL DEFAULT 'local';
ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_content_hash_key;
CREATE UNIQUE INDEX IF NOT EXISTS pages_owner_content_hash ON pages (owner_id, content_hash);

-- Questions answered on this backend's own keys, per day: one row per user, and one for the shared pool ('*').
CREATE TABLE IF NOT EXISTS free_usage (
  day        date NOT NULL,
  subject    text NOT NULL,            -- a user id, or '*' for everyone together
  questions  int  NOT NULL DEFAULT 0,
  PRIMARY KEY (day, subject)
);
