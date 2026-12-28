-- 008_drop_unused_chunk_flags.sql — two columns from 001 that were never set (always false / empty).
-- Injection handling works per sentence: the scan stores the flagged sentences in pages.metadata
-- ("injection_scan") and they are cut out before a model sees the text; whole chunks are never excluded.
ALTER TABLE chunks DROP COLUMN IF EXISTS flagged;
ALTER TABLE chunks DROP COLUMN IF EXISTS injection_score;
