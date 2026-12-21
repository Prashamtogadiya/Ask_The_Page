-- 002_embed_usage.sql — daily embedding usage per model (free tiers count per day, Pacific time).
CREATE TABLE IF NOT EXISTS embed_usage (
  day        date NOT NULL,          -- date in America/Los_Angeles (when Google's daily quota resets)
  model      text NOT NULL,
  texts      int  NOT NULL DEFAULT 0,
  tokens     bigint NOT NULL DEFAULT 0,
  exhausted  boolean NOT NULL DEFAULT false,   -- the API said "daily quota used up"
  PRIMARY KEY (day, model)
);
