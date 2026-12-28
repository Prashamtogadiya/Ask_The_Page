-- 005_users.sql — signed-in users of a hosted backend (PROJECT_PLAN.md §24.5b). Only what's needed:
-- a pseudonymous id ("google:<sub>"), which terms they accepted and when, and when they were last seen.
-- No email, no name. Unused by a self-hosted backend.
CREATE TABLE IF NOT EXISTS users (
  id                text PRIMARY KEY,
  terms_version     text NOT NULL,
  terms_accepted_at timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_seen_at      timestamptz NOT NULL DEFAULT now()
);
