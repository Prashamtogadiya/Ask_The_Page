-- Week 7: answer cache. One row per (page content, normalised question, model, prompt and defense settings).
-- page_id cascades, so "Forget this page" also removes its cached answers.
ALTER TABLE answer_cache ADD COLUMN IF NOT EXISTS page_id uuid REFERENCES pages(id) ON DELETE CASCADE;
ALTER TABLE answer_cache ADD COLUMN IF NOT EXISTS hits integer NOT NULL DEFAULT 0;
ALTER TABLE answer_cache ADD COLUMN IF NOT EXISTS last_hit_at timestamptz;
CREATE INDEX IF NOT EXISTS answer_cache_page ON answer_cache (page_id);
