-- 006_jobs_and_leases.sql — production system design (PROJECT_PLAN.md §25.1).

-- A durable job queue: work that outlives a request (indexing a repository) survives restarts and crashes.
-- Workers claim with FOR UPDATE SKIP LOCKED and hold a lease (locked_until) renewed by a heartbeat; a job whose
-- lease ran out (its worker died) is claimed again. The user's own API keys are NEVER stored here.
CREATE TABLE IF NOT EXISTS jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         text NOT NULL,
  kind             text NOT NULL,
  idempotency_key  text,
  status           text NOT NULL DEFAULT 'queued',  -- queued | running | waiting_keys | succeeded | failed | cancelled
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  progress         jsonb NOT NULL DEFAULT '{}'::jsonb,  -- {"done": n, "total": n, "step": "..."}
  result           jsonb,
  error            jsonb,                                -- {"code": ..., "message": ...}: safe to show
  attempts         int  NOT NULL DEFAULT 0,
  max_attempts     int  NOT NULL DEFAULT 3,
  run_after        timestamptz NOT NULL DEFAULT now(),
  locked_by        text,
  locked_until     timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
-- the same request twice (a double click, a retry) gives the same job while it isn't finished
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_idempotency ON jobs (owner_id, kind, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status IN ('queued', 'running', 'waiting_keys');
CREATE INDEX IF NOT EXISTS jobs_claimable ON jobs (run_after) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS jobs_owner ON jobs (owner_id, created_at DESC);

-- Leases: one holder per name across every backend instance (one answer per conversation at a time).
CREATE TABLE IF NOT EXISTS leases (
  name        text PRIMARY KEY,
  holder      text NOT NULL,
  expires_at  timestamptz NOT NULL
);

-- Per-minute request counts (hosted: the per-user rate limit, shared by every instance).
CREATE TABLE IF NOT EXISTS rate_windows (
  key           text NOT NULL,
  window_start  timestamptz NOT NULL,
  count         int  NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
