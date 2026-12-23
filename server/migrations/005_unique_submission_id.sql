-- Prevent duplicate lead submissions with the same submission_id.
-- Partial index allows multiple rows where submission_id IS NULL.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;
