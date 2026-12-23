-- Backfill notes.content from notes.body for rows created before migration 003.
-- Migration 003 mistakenly used `WHERE content IS NOT NULL`, so it updated 0 rows.
UPDATE notes SET content = body WHERE content IS NULL;
