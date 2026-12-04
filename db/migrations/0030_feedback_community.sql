-- Feedback & community loop (PR A): intent/source/context, build stamp, moderated public
-- status fields, votes, verified watchers, and tester last-seen.
-- Columns-only additions: no table rebuild. item_type keeps its CHECK ('bug','enhancement');
-- intent ('bug','feature','suggestion') is validated in src/feedback.js.
-- Public reads MUST only return moderated public_title/public_note, never reporter text.

ALTER TABLE feedback_items ADD COLUMN intent TEXT NOT NULL DEFAULT 'bug';
ALTER TABLE feedback_items ADD COLUMN source TEXT;
ALTER TABLE feedback_items ADD COLUMN context_json TEXT;
ALTER TABLE feedback_items ADD COLUMN reporter_kind TEXT NOT NULL DEFAULT 'tester';
ALTER TABLE feedback_items ADD COLUMN build_id TEXT;
ALTER TABLE feedback_items ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feedback_items ADD COLUMN public_title TEXT;
ALTER TABLE feedback_items ADD COLUMN public_note TEXT;
ALTER TABLE feedback_items ADD COLUMN planned_at TEXT;
ALTER TABLE feedback_items ADD COLUMN vote_count INTEGER NOT NULL DEFAULT 0;

UPDATE feedback_items SET intent = 'suggestion' WHERE item_type = 'enhancement' AND intent = 'bug';

CREATE TABLE IF NOT EXISTS feedback_votes (
  item_id TEXT NOT NULL REFERENCES feedback_items(id) ON DELETE CASCADE,
  voter_key TEXT NOT NULL,
  voter_kind TEXT NOT NULL DEFAULT 'tester',
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, voter_key)
);

CREATE TABLE IF NOT EXISTS feedback_watchers (
  item_id TEXT NOT NULL REFERENCES feedback_items(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  verified_at TEXT,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_at TEXT,
  unsubscribed_at TEXT,
  PRIMARY KEY (item_id, email)
);

CREATE INDEX IF NOT EXISTS feedback_items_public_idx
  ON feedback_items (is_public, status, vote_count DESC, created_at DESC);

ALTER TABLE beta_testers ADD COLUMN last_seen_at TEXT;
