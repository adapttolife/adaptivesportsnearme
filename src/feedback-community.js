// Community feedback loop (PR E): "Me too" votes and "Email me when this ships" watchers.
//
// Votes (POST /api/feedback/:code/vote)
// - Only on admin-published items (is_public = 1). Unpublished or unknown: 404.
// - The voter is never a client-made id. A signed-in admin or beta tester votes as their
//   verified session email; anyone else needs the server-signed asnm_fbvoter cookie, which is
//   minted only behind a passed Turnstile check and reused afterwards without a challenge.
// - voter_key = HMAC(secret, code + ":" + email-or-cookie-id): the raw identity never lands in D1.
// - INSERT OR IGNORE, then vote_count is recounted from feedback_votes (never a blind +1).
//
// Watchers (POST /api/feedback/:code/watch, and notify_on_ship on POST /api/feedback)
// - With a verified session the watcher is that session's email, verified at once. Nobody can
//   sign someone else up.
// - Otherwise Turnstile + an email address, verified_at NULL, and a double opt-in email. At most
//   MAX_CONFIRMATIONS_PER_DAY confirmation emails per address per 24h (from feedback_watchers).
// - A ship email goes out once per watcher: notified_at is claimed with a conditional UPDATE
//   before the send, so complete -> open -> complete never mails twice.
// - Links carry a token derived from (item, email) with the signing secret; D1 keeps only its
//   SHA-256 (token_hash). GET on a link shows a button and POST does it, so a mail scanner that
//   opens links changes nothing (the same rule as /unsubscribe). Mail clients' RFC 8058 one-click
//   unsubscribe POSTs to the same address.
//
// Secret: FEEDBACK_VOTE_SECRET when set, else PROFILE_SIGNING_KEY. Neither: 503 (fail closed).

import { validEmail } from "./organization-access.js";
import { parseCookieHeader } from "./profile.js";
import { keyHash, mailConfigured, sendMail } from "./mail-transport.js";
import { houseFrom, HOUSE_REPLY, BRAND } from "./email.js";
import { listUnsubscribeHeaders } from "./unsubscribe.js";
import { recordSendFailure } from "./mail-ledger.js";
import { normalizeTicketCode } from "./feedback.js";

export const VOTER_COOKIE_NAME = "asnm_fbvoter";
const VOTER_COOKIE_SECONDS = 60 * 60 * 24 * 365;
export const MAX_CONFIRMATIONS_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const SITE_ORIGIN = "https://adaptivesportsnearme.com";
const encoder = new TextEncoder();

const isSchemaGap = (err) =>
  /no such (column|table)|has no column named/i.test(String((err && err.message) || err));

/** The signing secret for voter keys, voter cookies and watcher links, or "" when none. */
export function feedbackSigningSecret(env) {
  return (env && (env.FEEDBACK_VOTE_SECRET || env.PROFILE_SIGNING_KEY)) || "";
}

const hex = (buf) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(String(message))));
}

async function sha256Hex(value) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(String(value))));
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------------- voter identity ---------------- */

/** HMAC voter key for one item and one verified identity (session email or cookie id). */
export async function voterKey(secret, code, identity) {
  return hmacHex(secret, `${normalizeTicketCode(code)}:${String(identity).trim().toLowerCase()}`);
}

/** A new signed voter cookie value: "<uuid>.<hmac>". */
export async function mintVoterCookie(secret) {
  const id = crypto.randomUUID();
  const sig = await hmacHex(secret, `fbvoter:${id}`);
  return { id, value: `${id}.${sig}` };
}

export function serializeVoterCookie(value) {
  return `${VOTER_COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${VOTER_COOKIE_SECONDS}`;
}

/** The verified cookie id from the request's asnm_fbvoter cookie, or "" when absent or forged. */
export async function readVoterCookie(request, secret) {
  if (!secret) return "";
  const raw = parseCookieHeader(request.headers.get("Cookie"), VOTER_COOKIE_NAME);
  const m = String(raw || "").match(
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/i,
  );
  if (!m) return "";
  const want = await hmacHex(secret, `fbvoter:${m[1].toLowerCase()}`);
  return safeEqual(want, m[2].toLowerCase()) ? m[1].toLowerCase() : "";
}

/* ---------------- items ---------------- */

/** id + publish flag for a ticket code, or null. */
export async function findFeedbackItem(db, code) {
  const ticket = normalizeTicketCode(code);
  if (!ticket) return null;
  return db
    .prepare(
      `SELECT id, ticket_code, status, is_public, public_title, fix_version, planned_at
       FROM feedback_items WHERE ticket_code = ?`,
    )
    .bind(ticket)
    .first();
}

/* ---------------- votes ---------------- */

/**
 * Record one "Me too" (idempotent per voter) and recount. Returns { added, vote_count }.
 */
export async function castFeedbackVote(db, { itemId, voterKey: key, voterKind }) {
  const now = new Date().toISOString();
  const kind = ["admin", "tester", "public"].includes(voterKind) ? voterKind : "public";
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO feedback_votes (item_id, voter_key, voter_kind, created_at) VALUES (?, ?, ?, ?)`,
    )
    .bind(itemId, key, kind, now)
    .run();
  await db
    .prepare(
      `UPDATE feedback_items
       SET vote_count = (SELECT COUNT(*) FROM feedback_votes WHERE item_id = ?)
       WHERE id = ?`,
    )
    .bind(itemId, itemId)
    .run();
  const row = await db
    .prepare(`SELECT vote_count FROM feedback_items WHERE id = ?`)
    .bind(itemId)
    .first();
  return {
    added: Number(inserted?.meta?.changes || 0) > 0,
    vote_count: Number(row?.vote_count || 0),
  };
}

/* ---------------- watchers ---------------- */

/** The link token for one watcher row (derived, so a later email can rebuild it). */
export async function watcherToken(secret, itemId, email) {
  return hmacHex(secret, `fbwatch:${itemId}:${String(email).trim().toLowerCase()}`);
}

export async function tokenHash(token) {
  return sha256Hex(token);
}

/** How many unverified-subscription confirmations went to this address in the last 24h. */
export async function recentConfirmations(db, email, now = Date.now()) {
  const since = new Date(now - DAY_MS).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM feedback_watchers
       WHERE email = ? COLLATE NOCASE AND created_at > ? AND verified_at IS NULL`,
    )
    .bind(email, since)
    .first();
  return Number(row?.n || 0);
}

/**
 * Add or refresh a watcher. verified: the email came from a verified session.
 * Returns { state: "verified" | "pending" | "already" | "capped", token?, sendConfirmation }.
 */
export async function addFeedbackWatcher(db, secret, { itemId, email, verified, now = Date.now() }) {
  const address = validEmail(email);
  if (!address) throw new Error("email-invalid");
  const iso = new Date(now).toISOString();
  const token = await watcherToken(secret, itemId, address);
  const hash = await tokenHash(token);
  const existing = await db
    .prepare(
      `SELECT verified_at, unsubscribed_at, notified_at, created_at FROM feedback_watchers
       WHERE item_id = ? AND email = ? COLLATE NOCASE`,
    )
    .bind(itemId, address)
    .first();

  if (verified) {
    if (existing) {
      // A verified session re-subscribing: verify now and undo an earlier unsubscribe.
      await db
        .prepare(
          `UPDATE feedback_watchers
           SET verified_at = COALESCE(verified_at, ?), unsubscribed_at = NULL, token_hash = ?
           WHERE item_id = ? AND email = ? COLLATE NOCASE`,
        )
        .bind(iso, hash, itemId, address)
        .run();
      return { state: existing.verified_at && !existing.unsubscribed_at ? "already" : "verified", token, sendConfirmation: false };
    }
    await db
      .prepare(
        `INSERT INTO feedback_watchers (item_id, email, verified_at, token_hash, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(itemId, address, iso, hash, iso)
      .run();
    return { state: "verified", token, sendConfirmation: false };
  }

  // Public: double opt-in.
  if (existing && existing.verified_at && !existing.unsubscribed_at) {
    return { state: "already", token, sendConfirmation: false };
  }
  if (existing && !existing.verified_at && Date.parse(existing.created_at) > now - DAY_MS) {
    // One confirmation per item per address per day: asking again sends nothing new.
    return { state: "pending", token, sendConfirmation: false };
  }
  if ((await recentConfirmations(db, address, now)) >= MAX_CONFIRMATIONS_PER_DAY) {
    return { state: "capped", token, sendConfirmation: false };
  }
  if (existing) {
    // Unsubscribed (or a stale unconfirmed row): start a fresh double opt-in.
    await db
      .prepare(
        `UPDATE feedback_watchers
         SET verified_at = NULL, unsubscribed_at = NULL, token_hash = ?, created_at = ?
         WHERE item_id = ? AND email = ? COLLATE NOCASE`,
      )
      .bind(hash, iso, itemId, address)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO feedback_watchers (item_id, email, verified_at, token_hash, created_at)
         VALUES (?, ?, NULL, ?, ?)`,
      )
      .bind(itemId, address, hash, iso)
      .run();
  }
  return { state: "pending", token, sendConfirmation: true };
}

/** The public origin links in feedback email point at. */
export function feedbackOrigin(env, requestOrigin = "") {
  if ((env?.ENV_NAME || "production") === "production") return SITE_ORIGIN;
  try {
    return requestOrigin ? new URL(requestOrigin).origin : SITE_ORIGIN;
  } catch {
    return SITE_ORIGIN;
  }
}

function itemLabel(item) {
  return Number(item.is_public || 0) === 1 && item.public_title
    ? `"${item.public_title}" (${item.ticket_code})`
    : `feedback ticket ${item.ticket_code}`;
}

/** Send the double opt-in email. Throws on a transport error. */
export async function sendWatchConfirmation(env, { item, email, token, origin }) {
  if (!mailConfigured(env)) return false;
  const link = `${origin}/api/feedback/watch/confirm?token=${encodeURIComponent(token)}`;
  const label = itemLabel(item);
  const text = [
    "Hi,",
    "",
    `Someone (we hope you) asked Adaptive Sports Near Me to email this address when ${label} ships.`,
    "",
    "Confirm here:",
    link,
    "",
    "If this wasn't you, ignore this email and we won't write again about it.",
    "",
    "Adaptive Sports Near Me",
  ].join("\n");
  await sendMail(env, {
    from: houseFrom(env),
    replyTo: HOUSE_REPLY,
    to: email,
    subject: `Confirm: email me when ${item.ticket_code} ships`,
    text,
    idempotencyKey: `feedback-watch-confirm:${item.id}:${await keyHash(email)}`,
    tags: { brand: BRAND, kind: "feedback-watch-confirm" },
  });
  return true;
}

/**
 * Email every verified, still-subscribed watcher once when an item ships.
 * notified_at is claimed before each send, so a reopen and re-complete never mails twice.
 * Returns the number of emails handed to the transport.
 */
export async function notifyFeedbackWatchers(env, item, { origin = "" } = {}) {
  const db = env?.DB;
  const secret = feedbackSigningSecret(env);
  if (!db || !item?.id || !secret || !mailConfigured(env)) return 0;
  let rows;
  try {
    ({ results: rows } = await db
      .prepare(
        `SELECT email FROM feedback_watchers
         WHERE item_id = ? AND verified_at IS NOT NULL AND notified_at IS NULL AND unsubscribed_at IS NULL`,
      )
      .bind(item.id)
      .all());
  } catch (err) {
    if (isSchemaGap(err)) return 0;
    throw err;
  }
  const base = feedbackOrigin(env, origin);
  const page = `${base}/feedback/${item.ticket_code}`;
  const label = itemLabel(item);
  let sent = 0;
  for (const { email } of rows || []) {
    const now = new Date().toISOString();
    const claim = await db
      .prepare(
        `UPDATE feedback_watchers SET notified_at = ?
         WHERE item_id = ? AND email = ? COLLATE NOCASE AND notified_at IS NULL
           AND verified_at IS NOT NULL AND unsubscribed_at IS NULL`,
      )
      .bind(now, item.id, email)
      .run();
    if (Number(claim?.meta?.changes || 0) !== 1) continue; // another run already took it
    const token = await watcherToken(secret, item.id, email);
    const unsubscribe = `${base}/api/feedback/watch/unsubscribe?token=${encodeURIComponent(token)}`;
    const text = [
      "Hi,",
      "",
      `Good news: ${label} has shipped${item.fix_version ? ` in version ${item.fix_version}` : ""}.`,
      "",
      `See it here: ${page}`,
      "",
      "Thanks for helping build Adaptive Sports Near Me.",
      "",
      `Stop emails about this item: ${unsubscribe}`,
    ].join("\n");
    try {
      await sendMail(env, {
        from: houseFrom(env),
        replyTo: HOUSE_REPLY,
        to: email,
        subject: `Shipped: ${Number(item.is_public || 0) === 1 && item.public_title ? item.public_title : item.ticket_code}`,
        text,
        headers: listUnsubscribeHeaders(unsubscribe),
        idempotencyKey: `feedback-shipped:${item.id}:${await keyHash(email)}`,
        tags: { brand: BRAND, kind: "feedback-shipped" },
      });
      sent++;
    } catch (err) {
      // notified_at stays set: a lost send is logged, never retried into a duplicate.
      console.error("feedback ship email failed", { item: item.ticket_code });
      await recordSendFailure(env, "asnm-feedback-shipped", email, err).catch(() => {});
    }
  }
  return sent;
}

/* ---------------- confirm / unsubscribe pages ---------------- */

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

function page(title, bodyHtml, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="robots" content="noindex"><title>${esc(title)} · Adaptive Sports Near Me</title>` +
      `<style>:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1c1a15;--muted:#5b5b60;--btn:#1c1a15;--btnfg:#fff}` +
      `@media (prefers-color-scheme:dark){:root{--bg:#141310;--fg:#f3f1ea;--muted:#c4c2bb;--btn:#f3f1ea;--btnfg:#141310}}` +
      `body{margin:0;background:var(--bg);color:var(--fg);font:18px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}` +
      `main{max-width:560px;margin:0 auto;padding:48px 16px}h1{font-size:28px;line-height:1.25;margin:0 0 16px}` +
      `p{margin:0 0 16px}.muted{color:var(--muted);font-size:16px}a{color:inherit}` +
      `button{font:inherit;font-weight:600;background:var(--btn);color:var(--btnfg);border:0;border-radius:999px;padding:12px 24px;min-height:48px;cursor:pointer}` +
      `button:focus-visible,a:focus-visible{outline:3px solid #2f6fde;outline-offset:3px}</style></head>` +
      `<body><main>${bodyHtml}<p class="muted"><a href="/feedback">Community feedback</a> · <a href="/">Adaptive Sports Near Me</a></p></main></body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

const BAD_LINK = () =>
  page(
    "This link does not work",
    `<h1>This link does not work</h1><p>It may have been cut short when it was copied, or it has expired. ` +
      `Open the newest email from us about this item, or reply to it and a person will help.</p>`,
    400,
  );

async function watcherByToken(db, token) {
  if (!/^[0-9a-f]{64}$/i.test(String(token || ""))) return null;
  return db
    .prepare(
      `SELECT w.item_id, w.email, w.verified_at, w.unsubscribed_at, f.ticket_code, f.is_public, f.public_title
       FROM feedback_watchers w JOIN feedback_items f ON f.id = w.item_id
       WHERE w.token_hash = ?`,
    )
    .bind(await tokenHash(String(token).toLowerCase()))
    .first();
}

/**
 * GET|POST /api/feedback/watch/confirm and /api/feedback/watch/unsubscribe.
 * GET shows a button; POST does it.
 */
export async function handleFeedbackWatchLink(request, env, url, action) {
  if (!["GET", "HEAD", "POST"].includes(request.method))
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  if (!env.DB || !feedbackSigningSecret(env)) return BAD_LINK();
  const token = url.searchParams.get("token") || "";
  let row;
  try {
    row = await watcherByToken(env.DB, token);
  } catch (err) {
    if (isSchemaGap(err)) return BAD_LINK();
    throw err;
  }
  if (!row) return BAD_LINK();
  const label = itemLabel(row);
  const self = `/api/feedback/watch/${action}?token=${encodeURIComponent(token)}`;
  const ticketLink = `<a href="/feedback/${esc(row.ticket_code)}">${esc(row.ticket_code)}</a>`;

  if (action === "confirm") {
    if (request.method !== "POST") {
      if (row.verified_at && !row.unsubscribed_at)
        return page("You're set", `<h1>You're set</h1><p>We'll email <strong>${esc(row.email)}</strong> when ${esc(label)} ships. Track it at ${ticketLink}.</p>`);
      return page(
        "Confirm",
        `<h1>Email me when this ships?</h1><p>We'll send one email to <strong>${esc(row.email)}</strong> when ${esc(label)} ships, and nothing else.</p>` +
          `<form method="post" action="${esc(self)}"><button type="submit">Yes, email me</button></form>`,
      );
    }
    await env.DB.prepare(
      `UPDATE feedback_watchers SET verified_at = COALESCE(verified_at, ?), unsubscribed_at = NULL
       WHERE item_id = ? AND email = ? COLLATE NOCASE`,
    )
      .bind(new Date().toISOString(), row.item_id, row.email)
      .run();
    return page(
      "Confirmed",
      `<h1>Confirmed</h1><p>We'll email <strong>${esc(row.email)}</strong> when ${esc(label)} ships. Track it any time at ${ticketLink}.</p>`,
    );
  }

  // unsubscribe
  if (request.method !== "POST") {
    if (row.unsubscribed_at)
      return page("Unsubscribed", `<h1>You're unsubscribed</h1><p>We won't email <strong>${esc(row.email)}</strong> about ${esc(label)}.</p>`);
    return page(
      "Unsubscribe",
      `<h1>Stop emails about this item?</h1><p>We won't email <strong>${esc(row.email)}</strong> about ${esc(label)} again.</p>` +
        `<form method="post" action="${esc(self)}"><button type="submit">Unsubscribe</button></form>`,
    );
  }
  await env.DB.prepare(
    `UPDATE feedback_watchers SET unsubscribed_at = COALESCE(unsubscribed_at, ?)
     WHERE item_id = ? AND email = ? COLLATE NOCASE`,
  )
    .bind(new Date().toISOString(), row.item_id, row.email)
    .run();
  return page(
    "You're unsubscribed",
    `<h1>You're unsubscribed</h1><p>We won't email <strong>${esc(row.email)}</strong> about ${esc(label)} again. You can still follow it at ${ticketLink}.</p>`,
  );
}

export { isSchemaGap };
