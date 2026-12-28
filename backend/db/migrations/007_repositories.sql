-- 007_repositories.sql — code you can ask about (PROJECT_PLAN.md §25.2).
-- A repository snapshot (one commit) is a page of source_type 'repo': chat, retrieval, per-user isolation and
-- "forget" work as for any page. Deleting that page deletes the snapshot (cascade).

-- code chunks: {"path", "start_line", "end_line", "language", "kind", "scope", "defines"}
ALTER TABLE chunks ADD COLUMN IF NOT EXISTS meta jsonb;

CREATE TABLE IF NOT EXISTS repos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    text NOT NULL,
  host        text NOT NULL,                -- github.com, gitlab.com, git.company.com
  path        text NOT NULL,                -- owner/name (GitLab: group/subgroup/name)
  ref         text NOT NULL DEFAULT '',     -- the branch or tag the user was looking at
  commit_sha  text NOT NULL,                -- from the archive itself (or "archive-<hash>" when it has none)
  page_id     uuid REFERENCES pages(id) ON DELETE CASCADE,
  status      text NOT NULL DEFAULT 'indexing',   -- indexing | ready | failed
  stats       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS repos_owner_repo ON repos (owner_id, host, path, created_at DESC);

-- the files, secrets already redacted: read_file and the repo map read them; blob_hash finds unchanged files
CREATE TABLE IF NOT EXISTS repo_files (
  repo_id    uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path       text NOT NULL,
  kind       text NOT NULL,     -- code | doc | config
  language   text,
  blob_hash  text NOT NULL,
  content    text NOT NULL,
  lines      int  NOT NULL,
  PRIMARY KEY (repo_id, path)
);

-- every definition, for exact-name lookups ("where is get_page defined?")
CREATE TABLE IF NOT EXISTS symbols (
  repo_id     uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  name        text NOT NULL,
  qualified   text NOT NULL,
  kind        text NOT NULL,
  path        text NOT NULL,
  start_line  int  NOT NULL,
  end_line    int  NOT NULL,
  signature   text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols (repo_id, lower(name));
