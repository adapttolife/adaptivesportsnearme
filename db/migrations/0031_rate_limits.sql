-- Strict per-IP and per-email limits for routes that send mail (F-020, src/rate-limit.js).
-- Runs on the directory database (asnm-db-staging, asnm-db). Only adds; safe to run twice.
-- Code runs with or without it: until it exists, the per-IP limit is the approximate
-- FORM_LIMITER binding alone and sign-in links are counted from the token tables.
--
--   npx wrangler d1 execute asnm-db-staging --config wrangler.preview.json --remote --file db/migrations/0031_rate_limits.sql
--   npx wrangler d1 execute asnm-db --config wrangler.json --remote --file db/migrations/0031_rate_limits.sql
--
-- key: "<scope>:<HMAC>", never an IP or an email. hits: JSON array of times (ms) still in the
-- window. No index on last_at on purpose: every index is another billed write per request.
CREATE TABLE IF NOT EXISTS rate_limits (
  key     TEXT PRIMARY KEY,
  hits    TEXT NOT NULL,
  last_at INTEGER NOT NULL
) WITHOUT ROWID;
