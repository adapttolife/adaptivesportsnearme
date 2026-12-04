-- Beta feedback & bug/enhancement tracker (aligned with bugs_schema.csv)
-- Stores tester bug reports, enhancement suggestions, and screenshot metadata.
-- Public status queries MUST never return reported_by_email, assigned_to, root_cause, or resolution.

CREATE TABLE IF NOT EXISTS feedback_items (
  id TEXT PRIMARY KEY,
  ticket_code TEXT NOT NULL UNIQUE,
  item_type TEXT NOT NULL CHECK (item_type IN ('bug', 'enhancement')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'open', 'in_progress', 'complete', 'closed', 'wont_fix')),
  priority TEXT NOT NULL DEFAULT 'medium'
    CHECK (priority IN ('critical', 'high', 'medium', 'low')),
  severity TEXT NOT NULL DEFAULT 'medium'
    CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  reported_by_email TEXT,
  reported_by_name TEXT NOT NULL DEFAULT '',
  assigned_to TEXT,
  component TEXT NOT NULL DEFAULT 'other',
  environment TEXT NOT NULL DEFAULT 'production',
  page_url TEXT,
  listing_id TEXT,
  listing_name TEXT,
  browser_device TEXT,
  reproduction_steps TEXT,
  expected_result TEXT,
  actual_result TEXT,
  video_url TEXT,
  root_cause TEXT,
  resolution TEXT,
  release_version TEXT NOT NULL DEFAULT '',
  fix_version TEXT,
  clickup_task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS feedback_items_created_idx
  ON feedback_items (created_at DESC);

CREATE INDEX IF NOT EXISTS feedback_items_status_idx
  ON feedback_items (status, created_at DESC);

CREATE INDEX IF NOT EXISTS feedback_items_listing_idx
  ON feedback_items (listing_id);

CREATE TABLE IF NOT EXISTS feedback_attachments (
  attachment_id TEXT PRIMARY KEY,
  bug_id TEXT NOT NULL REFERENCES feedback_items(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  original_file_name TEXT NOT NULL,
  file_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL,
  storage_path TEXT,
  file_hash TEXT NOT NULL,
  description TEXT,
  uploaded_by TEXT,
  uploaded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS feedback_attachments_bug_idx
  ON feedback_attachments (bug_id);
