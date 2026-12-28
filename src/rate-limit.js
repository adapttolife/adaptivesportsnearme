// The strict limits on routes that send mail (F-020).
//
// The Workers rate-limit binding is documented as approximate: each Cloudflare location counts
// separately, from a cached count that catches up in the background, so a burst can pass it.
// It stays in front as a cheap first check, but the limit that holds is counted here, in D1,
// where one statement both checks and counts. D1 runs statements one at a time on one primary,
// so requests that arrive together, anywhere in the world, cannot all read "still under the limit".
//
// One row per key, holding the times of the hits still inside the window (a true sliding
// window: never more than `limit` in any `windowMs`). A refused request writes nothing, so a
// flood from one address costs reads, not D1's daily write allowance.
//
// Keys are an HMAC of the address, never the IP or email itself.
import { hmacHex } from "./feedback-community.js";
import { newerOrOlder, SCHEMA_FEATURES } from "./schema-probe.js";

// Per IP, across every form and sign-in route together. The same numbers as FORM_LIMITER.
export const FORM_LIMIT = { limit: 60, windowMs: 60_000 };

// Rows idle longer than this are deleted. Longer than every window in use.
const KEEP_MS = 60 * 60_000;
const PURGE_ONE_IN = 50;

// The directory database. asnm-gate has no DB binding on purpose (DB would switch on the
// maintenance and beta gates there), so it reaches the same table as LIMITS.
export const limitsDb = (env) => env.LIMITS || env.DB || null;

// NEWSLETTER_LINK_SECRET first: the site and asnm-gate hold the same one (each signs links the
// other must read), so a visitor to both is one key, not two.
const limitSecret = (env) =>
  env.NEWSLETTER_LINK_SECRET ||
  env.PROFILE_SIGNING_KEY ||
  env.ADMIN_AUTH_SIGNING_KEY ||
  "asnm-rate-limit"; // no secret at all: local dev and tests

// One key per network, not per address: a home or phone gets a whole IPv6 /64, so
// counting single IPv6 addresses would let one device start over at will.
export function ipKey(ip) {
  const raw = String(ip || "").trim().toLowerCase();
  if (!raw) return "unknown";
  if (!raw.includes(":")) return raw;
  // "::ffff:203.0.113.7" ends in IPv4: write that part as the two hex groups it stands for.
  const [head, tail] = raw
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
      `${(a * 256 + +b).toString(16)}:${(c * 256 + +d).toString(16)}`)
    .split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  const n = groups.map((g) => parseInt(g, 16) || 0);
  // IPv4 written as IPv6 is that IPv4 address, not part of one shared network.
  if (n.length === 8 && n.slice(0, 5).every((g) => g === 0) && n[5] === 0xffff)
    return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join(".");
  return n.slice(0, 4).map((g) => g.toString(16)).join(":") + "::/64";
}

const TAKE = `INSERT INTO rate_limits (key, hits, last_at) VALUES (?, json_array(?), ?)
  ON CONFLICT (key) DO UPDATE SET
    hits = (SELECT json_group_array(value) FROM (
      SELECT value FROM json_each(rate_limits.hits) WHERE value > ? UNION ALL SELECT ?)),
    last_at = ?
  WHERE (SELECT COUNT(*) FROM json_each(rate_limits.hits) WHERE value > ?) < ?
  RETURNING 1 AS taken`;

/** Counts one hit. True when it fits under the limit; false (and nothing written) when it doesn't. */
export async function takeHit(env, scope, id, { limit, windowMs }, now = Date.now()) {
  const db = limitsDb(env);
  const key = `${scope}:${(await hmacHex(limitSecret(env), `rate-limit\n${scope}\n${id}`)).slice(0, 32)}`;
  const cutoff = now - windowMs;
  const row = await db
    .prepare(TAKE)
    .bind(key, now, now, cutoff, now, now, cutoff, limit)
    .first();
  if (row && Math.random() * PURGE_ONE_IN < 1) await purge(db, now);
  return !!row;
}

// The maintenance crons are off, so old rows are cleared by the traffic itself.
export async function purge(db, now = Date.now()) {
  try {
    await db
      .prepare(
        "DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE last_at < ? LIMIT 500)",
      )
      .bind(now - KEEP_MS)
      .run();
  } catch (err) {
    console.error("rate limit purge failed", { reason: String(err?.message || "").slice(0, 80) });
  }
}

/** takeHit(), or `older()` while db/migrations/0031_rate_limits.sql has not run on this database. */
export function takeHitOr(env, scope, id, rule, older, now) {
  return newerOrOlder(
    limitsDb(env),
    SCHEMA_FEATURES.rateLimits,
    () => takeHit(env, scope, id, rule, now),
    older,
  );
}

/** One Analytics Engine point per decision, so 429s can be counted against the traffic that
    could have earned them. No IP, address or typed text. docs/MAINTAINERS.md has the queries. */
export function recordLimit(env, request, outcome, by) {
  try {
    const route = new URL(request.url).pathname.replace(
      /^\/api\/feedback\/[^/]+\/(vote|watch)$/,
      "/api/feedback/:code/$1",
    );
    env.LIMIT_EVENTS?.writeDataPoint({
      indexes: [route],
      blobs: [outcome, by, route, env.ENV_NAME || ""],
      doubles: [1],
    });
  } catch (err) {
    console.error("rate limit count failed", { reason: String(err?.message || "").slice(0, 80) });
  }
}
