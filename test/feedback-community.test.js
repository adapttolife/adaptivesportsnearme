// Community feedback loop (PR E): the /feedback board and /feedback/:code status page, "Me too"
// votes (session-keyed in the beta, a Turnstile-minted signed cookie after launch), "Email me when
// this ships" watchers (verified session email, or double opt-in with a daily cap), the ship email
// that goes out once per watcher, and one-click unsubscribe.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import worker from "../src/index.js";
import {
  createFeedbackItem,
  updateFeedbackTriage,
  validateFeedbackInput,
} from "../src/feedback.js";
import {
  MAX_CONFIRMATIONS_PER_DAY,
  VOTER_COOKIE_NAME,
  feedbackSigningSecret,
  readVoterCookie,
  voterKey,
  watcherToken,
} from "../src/feedback-community.js";
import { createAdminSession, serializeAdminCookie } from "../src/admin-access.js";
import { createBetaSession, serializeBetaCookie } from "../src/beta-access.js";
import { matchPage, preloadHints } from "../src/pages.js";

const ROOT = new URL("../", import.meta.url);
const file = (p) => new URL(p, ROOT);
const ORIGIN = "https://staging.adaptivesportsnearme.com";
const SECRET = "profile-signing-key";

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(file("db/schema.sql"), "utf8"));
  sqlite.exec(readFileSync(file("db/intake-schema.sql"), "utf8"));
  const db = {
    prepare(sql) {
      let values = [];
      const stmt = sqlite.prepare(sql);
      return {
        bind(...args) {
          values = args;
          return this;
        },
        async first() {
          return stmt.get(...values) || null;
        },
        async all() {
          return { results: stmt.all(...values) };
        },
        async run() {
          const info = stmt.run(...values);
          return { meta: { changes: Number(info.changes) } };
        },
      };
    },
    async batch(stmts) {
      return Promise.all(stmts.map((s) => s.run()));
    },
  };
  return { sqlite, db };
}

async function makeItem(db, fields, extra = {}) {
  const v = validateFeedbackInput(fields);
  assert.equal(v.ok, true, JSON.stringify(v));
  return createFeedbackItem(db, { ...v.value, ...extra });
}

async function seed(db) {
  const published = await makeItem(
    db,
    { intent: "feature", description: "SECRET reporter words: please add indoor courts.", email: "reporter@example.org" },
    { reporter_kind: "tester" },
  );
  await updateFeedbackTriage(db, published.id, {
    status: "open",
    planned: true,
    is_public: true,
    public_title: "Filter for indoor courts",
    public_note: "Planned for the next release.",
  });
  const shipped = await makeItem(db, { intent: "bug", description: "Map pins do not open on tap." });
  await updateFeedbackTriage(db, shipped.id, {
    status: "complete",
    is_public: true,
    public_title: "Map pins open on tap again",
    fix_version: "0.9.2-beta",
  });
  const hidden = await makeItem(
    db,
    { intent: "suggestion", description: "PRIVATE text the public must never see." },
    { reporter_kind: "public" },
  );
  // A draft public title saved but not published stays private too.
  await updateFeedbackTriage(db, hidden.id, { public_title: "Draft title not yet published" });
  return { published, shipped, hidden };
}

const ASSETS = {
  async fetch() {
    return new Response("<!doctype html><html><head><title>t</title><!--asnm:meta--></head><body></body></html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
};

/** Captures Resend sends and answers Turnstile: "good-token" passes, anything else fails. */
function stubNetwork(t) {
  const original = globalThis.fetch;
  const mail = [];
  const turnstile = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://challenges.cloudflare.com/turnstile/")) {
      const body = JSON.parse(init.body);
      turnstile.push(body.response);
      return new Response(JSON.stringify({ success: body.response === "good-token" }));
    }
    if (u === "https://api.resend.com/emails") {
      mail.push({ ...JSON.parse(init.body), idempotencyKey: init.headers["Idempotency-Key"] });
      return new Response(JSON.stringify({ id: `msg_${mail.length}` }));
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return { mail, turnstile };
}

function baseEnv(db, extra = {}) {
  return {
    ENV_NAME: "staging",
    PRELAUNCH: "false",
    PROFILE_SIGNING_KEY: SECRET,
    TURNSTILE_SECRET_KEY: "ts-secret",
    MAIL_TRANSPORT: "resend",
    RESEND_API_KEY: "re_test",
    MAIL_FROM_DOMAINS: "mail.adaptivesportsnearme.com",
    MAIL_ALLOW: "@example.org",
    DB: db,
    INTAKE: db,
    ASSETS,
    ...extra,
  };
}

function caller(env) {
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const call = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, init), env, ctx);
  const post = (path, body, headers = {}) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body || {}),
    });
  return { call, post, settle: () => Promise.allSettled(waits.splice(0)) };
}

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (secret, s) => createHmac("sha256", secret).update(s).digest("hex");

/* ---------------- the board and the ticket page (server) ---------------- */

test("GET /api/feedback lists only published items with moderated words; /api/feedback/:code keeps the privacy boundary", async (t) => {
  stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published, shipped, hidden } = await seed(db);
    const { call } = caller(baseEnv(db));
    const list = await (await call("/api/feedback?limit=100")).json();
    assert.deepEqual(list.items.map((i) => i.ticket_code).sort(), [published.ticket_code, shipped.ticket_code].sort());
    const text = JSON.stringify(list);
    for (const secret of ["SECRET reporter", "PRIVATE text", "reporter@example.org", "Draft title"])
      assert.equal(text.includes(secret), false, secret);
    const pub = list.items.find((i) => i.ticket_code === published.ticket_code);
    assert.equal(pub.public_status, "planned");
    assert.equal(pub.public_title, "Filter for indoor courts");
    assert.equal(list.items.find((i) => i.ticket_code === shipped.ticket_code).public_status, "shipped");

    // Not published: status fields only, never the reporter's words or a draft title.
    const priv = await (await call(`/api/feedback/${hidden.ticket_code.toLowerCase()}`)).json();
    assert.equal(priv.item.is_public, 0);
    assert.equal(priv.item.public_status, "submitted");
    for (const key of ["public_title", "public_note", "vote_count", "description", "title", "reported_by_email"])
      assert.equal(key in priv.item, false, key);
    assert.equal(JSON.stringify(priv).includes("PRIVATE"), false);
    assert.equal(JSON.stringify(priv).includes("Draft title"), false);

    const open = await (await call(`/api/feedback/${published.ticket_code}`)).json();
    assert.equal(open.item.is_public, 1);
    assert.equal(open.item.public_title, "Filter for indoor courts");
    assert.equal(open.item.public_note, "Planned for the next release.");
    assert.equal(open.item.vote_count, 0);
    assert.equal(JSON.stringify(open).includes("SECRET"), false);
  } finally {
    sqlite.close();
  }
});

test("/feedback is the board's own page (no redirect), /beta-form draws the same view, /feedback/:code is a noindex page", async (t) => {
  stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { call } = caller(baseEnv(db));
    const board = await call("/feedback");
    assert.equal(board.status, 200);
    assert.match(await board.text(), /<title>Community feedback/);
    const alias = await call("/beta-form");
    assert.equal(alias.status, 200);
    assert.match(await alias.text(), /<title>Beta feedback/);
    const ticket = await call("/feedback/asnm-abc123");
    assert.equal(ticket.status, 200);
    assert.match(await ticket.text(), /<title>ASNM-ABC123 · Feedback status/);
    assert.match(ticket.headers.get("x-robots-tag") || "", /noindex/);
  } finally {
    sqlite.close();
  }
  for (const path of ["/feedback", "/feedback/ASNM-ABC123", "/beta-form"]) {
    const hit = matchPage(path);
    assert.ok(hit, path);
    assert.equal(hit.build(hit.m).noindex, true, path);
    assert.ok(preloadHints(path).some((tag) => tag.includes("/app/views/beta-form.js")), path);
  }
  // /feedback is the canonical address; /beta-form points at it.
  for (const path of ["/feedback", "/beta-form"]) {
    const hit = matchPage(path);
    assert.equal(hit.build(hit.m).canonical, "https://adaptivesportsnearme.com/feedback", path);
  }
  const router = readFileSync(file("public/app/app.js"), "utf8");
  assert.match(router, /\["\/feedback", "beta-form"\]/);
  assert.match(router, /\["\/feedback\/:code", "beta-form"\]/);
  assert.match(router, /item\("beta-form", "\/feedback", "Community feedback"\)/);
});

/* ---------------- Me too ---------------- */

test("Me too in the beta: keyed to the verified session email, idempotent, recounted, published items only", async (t) => {
  stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published, hidden } = await seed(db);
    const env = baseEnv(db, { PRELAUNCH: "true", BETA_AUTH_SIGNING_KEY: "beta-secret" });
    const { post } = caller(env);
    for (const email of ["tester@example.org", "second@example.org"])
      sqlite.prepare("INSERT INTO beta_testers (email, enabled, created_at, updated_at) VALUES (?, 1, 'x', 'x')").run(email);
    const cookieFor = async (email) => {
      const s = await createBetaSession(db, email, "beta-secret");
      return serializeBetaCookie(s.id, s.signature).split(";")[0];
    };
    const tester = await cookieFor("tester@example.org");

    // The beta gate keeps anonymous visitors out entirely.
    assert.equal((await post(`/api/feedback/${published.ticket_code}/vote`, {})).status, 401);

    const first = await post(`/api/feedback/${published.ticket_code}/vote`, { anon_id: "spoofed" }, { Cookie: tester });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, voted: true, vote_count: 1, added: true });
    assert.equal(first.headers.get("set-cookie"), null, "a session voter never gets a voter cookie");

    const row = sqlite.prepare("SELECT voter_key, voter_kind FROM feedback_votes").get();
    assert.equal(row.voter_kind, "tester");
    assert.equal(row.voter_key, hmac(SECRET, `${published.ticket_code}:tester@example.org`));
    assert.equal(row.voter_key, await voterKey(SECRET, published.ticket_code.toLowerCase(), "Tester@Example.org"));
    assert.equal(row.voter_key.includes("tester"), false);

    // Twice from the same tester: still one vote.
    const again = await (await post(`/api/feedback/${published.ticket_code}/vote`, {}, { Cookie: tester })).json();
    assert.equal(again.vote_count, 1);
    assert.equal(again.added, false);

    // The count is recounted from feedback_votes, never +1 on a stale number.
    sqlite.prepare("UPDATE feedback_items SET vote_count = 99 WHERE id = ?").run(published.id);
    const second = await (await post(`/api/feedback/${published.ticket_code}/vote`, {}, { Cookie: await cookieFor("second@example.org") })).json();
    assert.equal(second.vote_count, 2);
    assert.equal(sqlite.prepare("SELECT vote_count FROM feedback_items WHERE id = ?").get(published.id).vote_count, 2);

    // Unpublished and unknown tickets refuse votes.
    const unpublished = await post(`/api/feedback/${hidden.ticket_code}/vote`, {}, { Cookie: tester });
    assert.equal(unpublished.status, 404);
    assert.equal((await post("/api/feedback/ASNM-ZZZZ99/vote", {}, { Cookie: tester })).status, 404);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_votes WHERE item_id = ?").get(hidden.id).n, 0);
    assert.equal((await caller(env).call(`/api/feedback/${published.ticket_code}/vote`, { headers: { Cookie: tester } })).status, 405);
  } finally {
    sqlite.close();
  }
});

test("Me too after launch: the first vote needs Turnstile and mints a signed HttpOnly cookie; later votes reuse it", async (t) => {
  const net = stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published, shipped } = await seed(db);
    const env = baseEnv(db);
    const { post } = caller(env);
    const path = `/api/feedback/${published.ticket_code}/vote`;

    const noToken = await post(path, { anon_id: "client-made-id" });
    assert.equal(noToken.status, 403);
    assert.equal((await noToken.json()).code, "verify-required");
    assert.equal((await post(path, { cf_token: "bad-token" })).status, 403);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_votes").get().n, 0);

    const ok = await post(path, { cf_token: "good-token" });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).vote_count, 1);
    const setCookie = ok.headers.get("set-cookie");
    assert.match(setCookie, new RegExp(`^${VOTER_COOKIE_NAME}=[0-9a-f-]{36}\\.[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=\\d+$`));
    const cookie = setCookie.split(";")[0];
    const cookieId = await readVoterCookie(new Request(ORIGIN, { headers: { Cookie: cookie } }), SECRET);
    assert.ok(cookieId);
    const row = sqlite.prepare("SELECT voter_key, voter_kind FROM feedback_votes").get();
    assert.equal(row.voter_kind, "public");
    assert.equal(row.voter_key, hmac(SECRET, `${published.ticket_code}:cookie:${cookieId}`));

    // Reusing the verified cookie: no new challenge, no double count, and it works on other items.
    const checks = net.turnstile.length;
    const reuse = await post(path, {}, { Cookie: cookie });
    assert.equal(reuse.status, 200);
    assert.deepEqual(await reuse.json(), { ok: true, voted: true, vote_count: 1, added: false });
    assert.equal(reuse.headers.get("set-cookie"), null);
    const other = await post(`/api/feedback/${shipped.ticket_code}/vote`, {}, { Cookie: cookie });
    assert.equal((await other.json()).vote_count, 1);
    assert.equal(net.turnstile.length, checks, "a verified cookie is never re-challenged");

    // A forged or tampered cookie counts for nothing.
    const forged = cookie.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    assert.equal((await post(path, {}, { Cookie: forged })).status, 403);
    const madeUp = `${VOTER_COOKIE_NAME}=${crypto.randomUUID()}.${"a".repeat(64)}`;
    assert.equal((await post(path, {}, { Cookie: madeUp })).status, 403);

    // Another verified visitor is another vote.
    const stranger = await (await post(path, { cf_token: "good-token" })).json();
    assert.equal(stranger.vote_count, 2);
  } finally {
    sqlite.close();
  }
});

test("votes fail closed: VOTE_LIMITER, a missing limiter where one is required, and no signing secret", async (t) => {
  stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published } = await seed(db);
    const path = `/api/feedback/${published.ticket_code}/vote`;
    let keys = [];
    const limited = caller(
      baseEnv(db, {
        VOTE_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: false }) },
        FORM_LIMITER: { limit: async () => assert.fail("votes use VOTE_LIMITER, not FORM_LIMITER") },
      }),
    );
    const res = await limited.post(path, { cf_token: "good-token" }, { "CF-Connecting-IP": "203.0.113.9" });
    assert.equal(res.status, 429);
    assert.deepEqual(keys, ["203.0.113.9"]);
    assert.equal((await caller(baseEnv(db, { REQUIRE_FORM_LIMITER: "true" })).post(path, {})).status, 503);
    const noSecret = caller(baseEnv(db, { PROFILE_SIGNING_KEY: undefined }));
    assert.equal((await noSecret.post(path, { cf_token: "good-token" })).status, 503);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_votes").get().n, 0);
  } finally {
    sqlite.close();
  }
  assert.equal(feedbackSigningSecret({ FEEDBACK_VOTE_SECRET: "a", PROFILE_SIGNING_KEY: "b" }), "a");
  assert.equal(feedbackSigningSecret({ PROFILE_SIGNING_KEY: "b" }), "b");
  assert.equal(feedbackSigningSecret({}), "");
});

test("VOTE_LIMITER is bound in every wrangler config, production and staging alike", () => {
  const load = (p) => JSON.parse(readFileSync(file(p), "utf8"));
  const app = load("wrangler.json");
  for (const config of [app, app.env.staging, load("wrangler.preview.json"), load("wrangler.dev.json"), load("wrangler.gate.json")]) {
    // Namespace ids differ by environment: test/rate-limit.test.js.
    const { name, simple } = config.ratelimits.find((r) => r.name === "VOTE_LIMITER");
    assert.deepEqual({ name, simple }, { name: "VOTE_LIMITER", simple: { limit: 20, period: 60 } });
  }
  const secrets = load("config/production-secrets.json");
  assert.equal("FEEDBACK_VOTE_SECRET" in secrets.required, false, "never a mandatory unprovisioned secret");
  assert.ok("FEEDBACK_VOTE_SECRET" in secrets.optional);
});

/* ---------------- watchers ---------------- */

test("watching in the beta uses only the verified session email, verified at once, on the board and from the sheet", async (t) => {
  const net = stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published } = await seed(db);
    const env = baseEnv(db, { PRELAUNCH: "true", BETA_AUTH_SIGNING_KEY: "beta-secret" });
    const { post, settle } = caller(env);
    sqlite.prepare("INSERT INTO beta_testers (email, enabled, created_at, updated_at) VALUES ('tester@example.org', 1, 'x', 'x')").run();
    const s = await createBetaSession(db, "tester@example.org", "beta-secret");
    const Cookie = serializeBetaCookie(s.id, s.signature).split(";")[0];

    const res = await post(`/api/feedback/${published.ticket_code}/watch`, { email: "victim@example.org" }, { Cookie });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, watching: "verified", email: "tester@example.org" });
    const rows = sqlite.prepare("SELECT email, verified_at, token_hash FROM feedback_watchers").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email, "tester@example.org");
    assert.ok(rows[0].verified_at);
    assert.equal(rows[0].token_hash, sha256(await watcherToken(SECRET, published.id, "tester@example.org")));

    // Opt in from the sheet when sending a report.
    const fd = new FormData();
    fd.append("intent", "bug");
    fd.append("description", "The search box clears itself.");
    fd.append("email", "victim@example.org");
    fd.append("notify_on_ship", "1");
    fd.append("cf_token", "good-token");
    const sent = await worker.fetch(new Request(`${ORIGIN}/api/feedback`, { method: "POST", body: fd, headers: { Cookie } }), env, { waitUntil() {} });
    const out = await sent.json();
    assert.equal(out.watching, "verified");
    const w = sqlite.prepare("SELECT w.email, w.verified_at FROM feedback_watchers w WHERE w.item_id = ?").get(out.id);
    assert.equal(w.email, "tester@example.org");
    assert.ok(w.verified_at);
    await settle();
    assert.equal(net.mail.filter((m) => m.tags.some((tag) => tag.value === "feedback-watch-confirm")).length, 0, "no confirmation email in the beta");
  } finally {
    sqlite.close();
  }
});

test("watching after launch: Turnstile + email, double opt-in by POST (a link scanner's GET changes nothing)", async (t) => {
  const net = stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published, hidden } = await seed(db);
    const { post, call } = caller(baseEnv(db));
    const path = `/api/feedback/${published.ticket_code}/watch`;

    assert.equal((await post(path, { email: "person@example.org", cf_token: "bad-token" })).status, 403);
    assert.equal((await post(path, { email: "not-an-email", cf_token: "good-token" })).status, 422);
    assert.equal((await post(`/api/feedback/${hidden.ticket_code}/watch`, { email: "person@example.org", cf_token: "good-token" })).status, 404);

    const res = await post(path, { email: "Person@Example.org", cf_token: "good-token" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, watching: "pending" });
    const row = sqlite.prepare("SELECT email, verified_at, token_hash FROM feedback_watchers").get();
    assert.equal(row.verified_at, null);

    assert.equal(net.mail.length, 1);
    const confirm = net.mail[0];
    assert.deepEqual(confirm.to, ["person@example.org"]);
    assert.equal(confirm.tags.find((tag) => tag.name === "kind").value, "feedback-watch-confirm");
    const link = confirm.text.match(/https:\/\/\S+\/api\/feedback\/watch\/confirm\?token=([0-9a-f]{64})/);
    assert.ok(link, confirm.text);
    assert.equal(sha256(link[1]), row.token_hash, "D1 keeps only the token's hash");
    assert.equal(confirm.text.includes("SECRET"), false);

    const confirmPath = `/api/feedback/watch/confirm?token=${link[1]}`;
    const shown = await call(confirmPath);
    assert.equal(shown.status, 200);
    assert.match(await shown.text(), /<form method="post" action="\/api\/feedback\/watch\/confirm\?token=[0-9a-f]{64}"><button type="submit">Yes, email me<\/button>/);
    assert.equal(sqlite.prepare("SELECT verified_at FROM feedback_watchers").get().verified_at, null);

    const done = await call(confirmPath, { method: "POST" });
    assert.equal(done.status, 200);
    assert.match(await done.text(), /Confirmed/);
    assert.ok(sqlite.prepare("SELECT verified_at FROM feedback_watchers").get().verified_at);
    assert.equal((await call("/api/feedback/watch/confirm?token=" + "0".repeat(64), { method: "POST" })).status, 400);
    assert.equal((await call("/api/feedback/watch/confirm?token=nope")).status, 400);

    // Already confirmed: asking again sends nothing.
    assert.deepEqual(await (await post(path, { email: "person@example.org", cf_token: "good-token" })).json(), { ok: true, watching: "verified" });
    assert.equal(net.mail.length, 1);
  } finally {
    sqlite.close();
  }
});

test("at most five confirmation emails per address per 24h; asking twice for one item sends one", async (t) => {
  const net = stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const items = [];
    for (let i = 0; i < MAX_CONFIRMATIONS_PER_DAY + 1; i++) {
      const it = await makeItem(db, { intent: "feature", description: `Idea number ${i} for the site.` });
      await updateFeedbackTriage(db, it.id, { is_public: true, public_title: `Idea ${i}` });
      items.push(it);
    }
    const { post } = caller(baseEnv(db));
    // A new network each time: this is the per-address cap, not the per-IP one.
    let visitor = 0;
    const watch = (it, email = "target@example.org") =>
      post(
        `/api/feedback/${it.ticket_code}/watch`,
        { email, cf_token: "good-token" },
        { "CF-Connecting-IP": `203.0.113.${++visitor}` },
      );
    for (const it of items.slice(0, MAX_CONFIRMATIONS_PER_DAY)) assert.equal((await watch(it)).status, 200);
    assert.equal((await watch(items[0])).status, 200, "the same item again is fine");
    assert.equal(net.mail.length, MAX_CONFIRMATIONS_PER_DAY, "but sends nothing new");
    const capped = await watch(items[MAX_CONFIRMATIONS_PER_DAY], "TARGET@example.org");
    assert.equal(capped.status, 429);
    assert.equal((await capped.json()).code, "too-many");
    assert.equal(net.mail.length, MAX_CONFIRMATIONS_PER_DAY);
    // Another address is unaffected.
    assert.equal((await watch(items[MAX_CONFIRMATIONS_PER_DAY], "other@example.org")).status, 200);
    // A day later the address can confirm again.
    sqlite.prepare("UPDATE feedback_watchers SET created_at = '2000-01-01T00:00:00.000Z'").run();
    assert.equal((await watch(items[MAX_CONFIRMATIONS_PER_DAY])).status, 200);
  } finally {
    sqlite.close();
  }
});

test("shipping emails each verified watcher once: reopen and re-complete never mails twice; unsubscribe by POST", async (t) => {
  const net = stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const { published } = await seed(db);
    const env = baseEnv(db, { ADMIN_AUTH_SIGNING_KEY: "admin-key", PRELAUNCH: "true" });
    const { call, settle } = caller(env);
    const now = new Date().toISOString();
    const add = (email, verified, unsubscribed = null) =>
      sqlite
        .prepare("INSERT INTO feedback_watchers (item_id, email, verified_at, token_hash, created_at, unsubscribed_at) VALUES (?, ?, ?, 'h', ?, ?)")
        .run(published.id, email, verified ? now : null, now, unsubscribed);
    add("fan@example.org", true);
    add("unconfirmed@example.org", false);
    add("left@example.org", true, now);

    const session = await createAdminSession(db, "staff@adaptivesportsnearme.com", "admin-key");
    const Cookie = serializeAdminCookie(session.id, session.signature).split(";")[0];
    const patch = async (body) => {
      const res = await call(`/api/admin-data/feedback/${published.id}`, {
        method: "PATCH",
        headers: { Cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      await settle();
    };
    const shipped = () => net.mail.filter((m) => m.tags.some((tag) => tag.value === "feedback-shipped"));

    await patch({ public_note: "Still planned." });
    assert.equal(shipped().length, 0, "no email unless the status moves to complete");

    await patch({ status: "complete", fix_version: "0.9.3-beta" });
    assert.equal(shipped().length, 1);
    const mail = shipped()[0];
    assert.deepEqual(mail.to, ["fan@example.org"]);
    assert.match(mail.subject, /^Shipped: Filter for indoor courts$/);
    assert.match(mail.text, /0\.9\.3-beta/);
    assert.match(mail.text, new RegExp(`/feedback/${published.ticket_code}`));
    assert.equal(mail.text.includes("SECRET"), false, "never the reporter's own words");
    assert.equal(mail.idempotencyKey, `feedback-shipped:${published.id}:${sha256("fan@example.org")}`);
    const unsub = mail.text.match(/(https:\/\/\S+\/api\/feedback\/watch\/unsubscribe\?token=([0-9a-f]{64}))/);
    assert.ok(unsub, mail.text);
    assert.equal(mail.headers["List-Unsubscribe"], `<${unsub[1]}>`);
    assert.equal(mail.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    const notified = sqlite.prepare("SELECT email, notified_at FROM feedback_watchers ORDER BY email").all();
    assert.deepEqual(notified.map((r) => [r.email, !!r.notified_at]), [
      ["fan@example.org", true],
      ["left@example.org", false],
      ["unconfirmed@example.org", false],
    ]);

    // complete -> open -> complete, and complete -> complete: nothing more.
    await patch({ status: "open" });
    await patch({ status: "complete" });
    await patch({ status: "complete", fix_version: "0.9.4-beta" });
    assert.equal(shipped().length, 1);

    // One-click unsubscribe works without a beta session (the link sits before the beta gate).
    const linkPath = new URL(unsub[1]).pathname + new URL(unsub[1]).search;
    sqlite.prepare("UPDATE feedback_watchers SET token_hash = ? WHERE email = 'fan@example.org'").run(sha256(unsub[2]));
    const page = await call(linkPath);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<button type="submit">Unsubscribe<\/button>/);
    assert.equal(sqlite.prepare("SELECT unsubscribed_at FROM feedback_watchers WHERE email = 'fan@example.org'").get().unsubscribed_at, null);
    const oneClick = await call(linkPath, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    assert.equal(oneClick.status, 200);
    assert.match(await oneClick.text(), /You're unsubscribed/);
    assert.ok(sqlite.prepare("SELECT unsubscribed_at FROM feedback_watchers WHERE email = 'fan@example.org'").get().unsubscribed_at);
    assert.equal((await call("/api/feedback/watch/unsubscribe?token=" + "f".repeat(64))).status, 400);
  } finally {
    sqlite.close();
  }
});

test("the sheet's notify_on_ship after launch starts a double opt-in for the typed email", async (t) => {
  const net = stubNetwork(t);
  const { sqlite, db } = makeDb();
  try {
    const env = baseEnv(db);
    const waits = [];
    const fd = new FormData();
    fd.append("intent", "feature");
    fd.append("description", "Please add a filter for indoor courts.");
    fd.append("email", "visitor@example.org");
    fd.append("notify_on_ship", "1");
    fd.append("cf_token", "good-token");
    const res = await worker.fetch(new Request(`${ORIGIN}/api/feedback`, { method: "POST", body: fd }), env, { waitUntil: (p) => waits.push(p) });
    const out = await res.json();
    assert.equal(res.status, 200, JSON.stringify(out));
    assert.equal(out.watching, "pending");
    await Promise.allSettled(waits);
    const w = sqlite.prepare("SELECT email, verified_at FROM feedback_watchers WHERE item_id = ?").get(out.id);
    assert.equal(w.email, "visitor@example.org");
    assert.equal(w.verified_at, null);
    const confirm = net.mail.filter((m) => m.tags.some((tag) => tag.value === "feedback-watch-confirm"));
    assert.equal(confirm.length, 1);
    assert.match(confirm[0].text, new RegExp(`feedback ticket ${out.ticket_code}`));
    assert.equal(confirm[0].text.includes("indoor"), false, "the confirmation never repeats the report");

    // Without the box ticked, nobody is signed up.
    const plain = new FormData();
    plain.append("intent", "bug");
    plain.append("description", "Something else broke here.");
    plain.append("email", "visitor@example.org");
    plain.append("cf_token", "good-token");
    const out2 = await (await worker.fetch(new Request(`${ORIGIN}/api/feedback`, { method: "POST", body: plain }), env, { waitUntil() {} })).json();
    assert.equal("watching" in out2, false);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_watchers WHERE item_id = ?").get(out2.id).n, 0);
  } finally {
    sqlite.close();
  }
});

/* ---------------- the view (client), on a page that accepts anything and draws nothing ---------------- */
function any() {
  const f = function () {};
  return new Proxy(f, {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => "";
      if (k === "then") return undefined;
      if (k === Symbol.iterator) return function* () {};
      if (k === "length") return 0;
      return any();
    },
    apply: () => any(),
    construct: () => any(),
    set: () => true,
  });
}
const mem = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
};
async function loadViews() {
  const g = globalThis;
  if (g.__fbViews) return g.__fbViews;
  const doc = any();
  g.window = g;
  g.addEventListener = () => {};
  g.document = new Proxy(
    {},
    {
      get(t, k) {
        if (k === "createElement")
          return () => new Proxy({ firstChild: null }, { get: (o, j) => (j in o ? o[j] : any()), set: () => true });
        if (k === "querySelectorAll") return () => [];
        return doc[k];
      },
    },
  );
  g.location = {
    pathname: "/__test",
    search: "",
    hash: "",
    href: "https://adaptivesportsnearme.com/__test",
    origin: "https://adaptivesportsnearme.com",
  };
  g.history = any();
  g.localStorage = mem();
  g.sessionStorage = mem();
  g.matchMedia = () => ({ matches: true, addEventListener() {} });
  g.requestAnimationFrame = () => 0;
  g.scrollTo = () => {};
  g.scrollY = 0;
  g.CSS = { escape: (s) => s };
  g.__routes = {
    "/data/sports.json": JSON.parse(readFileSync(file("public/data/sports.json"), "utf8")),
    "/data/states.json": JSON.parse(readFileSync(file("public/data/states.json"), "utf8")),
    "/api/config": { ok: true, prelaunch: false, version: "0.9.0-beta" },
  };
  g.fetch = async (url) => {
    const body = g.__routes[String(url)] ?? { items: [] };
    return { ok: true, status: 200, json: async () => body };
  };
  await import(file("public/listing-art.js"));
  await import(file("public/app/core.js"));
  await import(file("public/app/app.js"));
  g.__fbViews = {
    board: await import(file("public/app/views/beta-form.js")),
    sheet: await import(file("public/app/views/feedback-sheet.js")),
  };
  return g.__fbViews;
}

const BOARD_ITEMS = [
  { ticket_code: "ASNM-AAA111", intent: "feature", public_status: "planned", public_title: "Indoor <courts>", public_note: "Next release.", vote_count: 4, created_at: "2026-12-01T10:00:00Z" },
  { ticket_code: "ASNM-BBB222", intent: "bug", public_status: "shipped", public_title: "Map pins", vote_count: 1, fix_version: "0.9.2-beta", created_at: "2026-12-01T10:00:00Z" },
  { ticket_code: "ASNM-CCC333", intent: "suggestion", public_status: "under_review", public_title: "Shorter footer", vote_count: 0, created_at: "2026-12-01T10:00:00Z" },
  // Never drawn: not published, or no moderated title.
  { ticket_code: "ASNM-DDD444", intent: "bug", public_status: "submitted", is_public: 0, public_title: "Leaked", vote_count: 0 },
  { ticket_code: "ASNM-EEE555", intent: "bug", public_status: "submitted", public_title: null, vote_count: 0 },
];

test("board view: published items only, filter pills, Me too with counts, friendly empty state", async () => {
  const { board } = await loadViews();
  const codes = (html) => [...html.matchAll(/href="\/feedback\/(ASNM-[A-Z0-9]+)"/g)].map((m) => m[1]);
  const all = board.boardListHtml(BOARD_ITEMS, "all", new Set(["ASNM-BBB222"]));
  assert.deepEqual(codes(all), ["ASNM-AAA111", "ASNM-BBB222", "ASNM-CCC333"]);
  assert.equal(all.includes("Leaked"), false);
  assert.match(all, /Indoor &lt;courts&gt;/);
  assert.match(all, /<p class="bf-item-note">Next release\.<\/p>/);
  assert.match(all, /data-bf-vote="ASNM-AAA111" aria-pressed="false">[^]*?<span>Me too<\/span><span class="bf-vote-n" data-bf-vote-n aria-label="4 people">4<\/span>/);
  assert.match(all, /data-bf-vote="ASNM-BBB222" aria-pressed="true" disabled>/);
  for (const word of [">Feature<", ">Bug<", ">Suggestion<", ">Planned<", ">Shipped<", ">Under review<", "Shipped in 0.9.2-beta"])
    assert.ok(all.includes(word), word);

  assert.deepEqual(codes(board.boardListHtml(BOARD_ITEMS, "bug")), ["ASNM-BBB222"]);
  assert.deepEqual(codes(board.boardListHtml(BOARD_ITEMS, "feature")), ["ASNM-AAA111"]);
  assert.deepEqual(codes(board.boardListHtml(BOARD_ITEMS, "suggestion")), ["ASNM-CCC333"]);
  assert.deepEqual(codes(board.boardListHtml(BOARD_ITEMS, "shipped")), ["ASNM-BBB222"]);
  assert.deepEqual(board.FILTERS.map(([, l]) => l), ["All", "Bugs", "Features", "Suggestions", "Shipped"]);
  assert.match(board.boardListHtml([], "all"), /Nothing on the board yet/);
  assert.match(board.boardListHtml([BOARD_ITEMS[3]], "all"), /Nothing on the board yet/);
});

test("launch switch: beta opens on Submit with beta words; public opens on the Community board with a Send feedback button", async () => {
  const { board } = await loadViews();
  const beta = board.boardPageHtml({ prelaunch: true, tab: undefined, submit: "<form data-bf-form></form>" });
  assert.match(beta, /data-bf-mode="beta"/);
  assert.match(beta, /<h1 tabindex="-1">Beta feedback<\/h1>/);
  assert.match(beta, /role="tablist"[^>]*>[^]*?id="bf-tab-submit"[^>]*aria-selected="true"[^]*?id="bf-tab-board"[^>]*aria-selected="false"/);
  assert.equal(beta.includes('data-open="feedback"'), false);

  const pub = board.boardPageHtml({ prelaunch: false, tab: undefined, submit: "<form data-bf-form></form>" });
  assert.match(pub, /data-bf-mode="public"/);
  assert.match(pub, /Community feedback · help build this directory/);
  assert.match(pub, /role="tablist"[^>]*>[^]*?id="bf-tab-board"[^>]*aria-selected="true"[^]*?id="bf-tab-submit"[^>]*aria-selected="false"/);
  assert.match(pub, /<a class="btn btn--ink" href="\/feedback\?tab=submit" data-open="feedback" aria-haspopup="dialog" data-fb-source="form">[^]*<span>Send feedback<\/span><\/a>/);
  assert.match(pub, /id="bf-panel-submit" role="tabpanel" aria-labelledby="bf-tab-submit" hidden>/);
  // ?tab= picks a tab either way.
  assert.match(board.boardPageHtml({ prelaunch: false, tab: "submit", submit: "" }), /id="bf-tab-submit"[^>]*aria-selected="true"/);

  // render() reads /api/config: public here, so the board comes first; the old ?tab=status opens it too.
  const out = await board.render({ query: { tab: "status" }, params: {} });
  assert.match(out.title, /^Community feedback/);
  assert.match(out.html, /id="bf-tab-board"[^>]*aria-selected="true"/);
  assert.match(out.html, /name="notify_on_ship"/);
  const ticket = await board.render({ query: {}, params: { code: "asnm-abc123" } });
  assert.match(ticket.html, /data-bf-ticket="ASNM-ABC123"/);
  assert.match(ticket.title, /^ASNM-ABC123 · Feedback status/);
});

test("ticket view: an unpublished ticket shows status only; a published one adds title, Me too and the watch form", async () => {
  const { board } = await loadViews();
  const base = {
    ticket_code: "ASNM-ABC123",
    intent: "bug",
    component: "map",
    status: "open",
    public_status: "under_review",
    fix_version: "0.9.2-beta",
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T11:00:00Z",
    resolved_at: null,
    is_public: 0,
  };
  const priv = board.ticketHtml(base);
  assert.match(priv, /<h1 tabindex="-1">Ticket ASNM-ABC123<\/h1>/);
  assert.match(priv, /what you wrote stays private/);
  assert.match(priv, /<li class="bf-step is-done">[^]*?Submitted[^]*?<li class="bf-step is-now" aria-current="step">[^]*?Under review/);
  for (const word of ["Planned", "In progress", "Shipped", "Map view", "0.9.2-beta"]) assert.ok(priv.includes(word), word);
  assert.equal(priv.includes("data-bf-vote="), false);
  assert.equal(priv.includes("data-bf-watch"), false);

  const pub = board.ticketHtml(
    { ...base, is_public: 1, public_title: "Map pins <fixed>", public_note: "Working on it.", vote_count: 3 },
    { signedInEmail: "", prelaunch: false },
  );
  assert.match(pub, /<h1 tabindex="-1">Map pins &lt;fixed&gt;<\/h1>/);
  assert.match(pub, /Working on it\./);
  assert.match(pub, /data-bf-vote="ASNM-ABC123" aria-pressed="false">/);
  assert.match(pub, /<form class="bf-watch" data-bf-watch novalidate>[^]*<h2>Email me when this ships<\/h2>[^]*name="email" type="email"[^]*send a quick link to confirm/);
  const beta = board.ticketHtml({ ...base, is_public: 1, public_title: "T", vote_count: 0 }, { signedInEmail: "tester@example.org", prelaunch: true });
  assert.match(beta, /We'll use the email you signed in with \(tester@example\.org\)/);
  assert.equal(/name="email"/.test(beta), false, "a signed-in tester never types an email");
  // Already shipped: nothing left to watch; a closed ticket sits off the timeline.
  assert.equal(board.ticketHtml({ ...base, is_public: 1, public_title: "T", public_status: "shipped" }).includes("data-bf-watch"), false);
  assert.match(board.timelineHtml("wont_fix"), /Not planned\. This one isn't moving forward/);
  assert.equal(board.ticketCode("abc123"), "ASNM-ABC123");
  assert.equal(board.ticketCode("../etc"), "");
});

test("the sheet's receipt links to the ticket's own status page and says what happens with the ship email", async () => {
  const { sheet } = await loadViews();
  const done = sheet.doneHtml({ code: "ASNM-ABC123", copy: sheet.COPY.public, watching: "pending" });
  assert.match(done, /<a class="tlink" href="\/feedback\/ASNM-ABC123">Track status/);
  assert.match(done, /Check your email to confirm/);
  assert.match(sheet.doneHtml({ code: "received", copy: sheet.COPY.beta }), /href="\/feedback">Track status/);
  const beta = sheet.sheetHtml({ copy: sheet.COPY.beta, intent: "", component: "other", prelaunch: true, ctxItems: [], draft: false });
  assert.match(beta, /<details class="fb-more"><summary>Keep me posted<\/summary>[^]*name="notify_on_ship"[^]*Email me when this ships[^]*signed in to the beta with/);
  assert.equal(/name="email"/.test(beta), false);
  const pub = sheet.sheetHtml({ copy: sheet.COPY.public, intent: "", component: "other", prelaunch: false, ctxItems: [], draft: false });
  assert.match(pub, /name="email"[^]*name="notify_on_ship"[^]*quick link to confirm/);
});
