// F-020: the strict per-IP and per-email limits. Every FORM_LIMITER here always says yes, so a
// 429 below can only come from the count in D1.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import gate from "../src/signup-gate.js";
import { FORM_LIMIT, ipKey, purge, takeHit } from "../src/rate-limit.js";
import { LINKS_PER_WINDOW, WINDOW_MINUTES, signInLinkLimited } from "../src/signin-limit.js";
import { setBetaTester } from "../src/beta-access.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const load = (path) => JSON.parse(read(path));
const ORIGIN = "https://adaptivesportsnearme.com";
const IP = "203.0.113.7";
const ADMIN = "staff@adaptivesportsnearme.com";
const MANAGER = "manager@example.test";
const TESTER = "tester@example.test";

function d1(sqlite) {
  const prepare = (sql) => {
    const statement = sqlite.prepare(sql);
    let values = [];
    return {
      bind(...args) {
        values = args;
        return this;
      },
      first: async () => statement.get(...values) || null,
      all: async () => ({ results: statement.all(...values) }),
      run: async () => ({ meta: { changes: Number(statement.run(...values).changes) } }),
    };
  };
  return {
    prepare,
    batch: async (statements) => {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  };
}

function database(t, { migrated = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(read("db/schema.sql"));
  sqlite.exec(read("db/intake-schema.sql"));
  if (!migrated) sqlite.exec("DROP TABLE rate_limits");
  sqlite
    .prepare(
      `INSERT INTO organizations (id, name, claim_email, created_at, updated_at)
       VALUES ('11111111-2222-4333-8444-555555555555', 'Test Club', ?, '2026', '2026')`,
    )
    .run(MANAGER);
  t.after(() => sqlite.close());
  return { sqlite, DB: d1(sqlite) };
}

function quiet(t) {
  const seen = { log: [], warn: [], error: [] };
  for (const name of Object.keys(seen)) {
    const original = console[name];
    console[name] = (...args) => seen[name].push(args);
    t.after(() => (console[name] = original));
  }
  return seen;
}

/** Turnstile passes "good-token" only; everything sent to Resend is kept. */
function network(t) {
  const original = globalThis.fetch;
  const sent = { mail: [], checks: 0 };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes("challenges.cloudflare.com")) {
      sent.checks++;
      return Response.json({ success: JSON.parse(init.body).response === "good-token" });
    }
    sent.mail.push(String(url));
    return Response.json({ id: `re-${sent.mail.length}` });
  };
  t.after(() => (globalThis.fetch = original));
  return sent;
}

function site(t, extra = {}, options) {
  const { sqlite, DB } = database(t, options);
  const points = [];
  const asked = [];
  const env = {
    ENV_NAME: "production",
    PRELAUNCH: "false",
    MAIL_TRANSPORT: "resend",
    RESEND_API_KEY: "re_test",
    MAIL_FROM_DOMAINS: "mail.adaptivesportsnearme.com",
    REQUIRE_FORM_LIMITER: "true",
    FORM_LIMITER: { limit: async ({ key }) => (asked.push(key), { success: true }) },
    LIMIT_EVENTS: { writeDataPoint: (point) => points.push(point) },
    TURNSTILE_SECRET_KEY: "ts-secret",
    PROFILE_SIGNING_KEY: "profile-key",
    ADMIN_AUTH_SIGNING_KEY: "admin-key",
    ORG_AUTH_SIGNING_KEY: "org-key",
    DB,
    INTAKE: DB,
    ...extra,
  };
  const post = (path, body = {}, ip = IP, app = worker) =>
    app.fetch(
      new Request(ORIGIN + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}) },
        body: JSON.stringify(body),
      }),
      env,
      { waitUntil() {} },
    );
  return { sqlite, env, post, points, asked };
}

const statuses = async (responses) => (await Promise.all(responses)).map((r) => r.status);

// ---- per IP --------------------------------------------------------------------

const MAIL_ROUTES = [
  "/api/beta-auth/request-link",
  "/api/profile-auth/request-link",
  "/api/org-auth/request-link",
  "/api/admin-auth/request-link",
  "/api/profile",
  "/api/subscribe",
  "/api/submit-program",
  "/api/submit-organization",
  "/api/submit-event",
  "/api/feedback",
  "/api/feedback/ASNM-ABC123/watch",
];

for (const path of MAIL_ROUTES)
  test(`${path}: the 61st POST in a minute from one IP gets 429 while the binding still says yes`, async (t) => {
    quiet(t);
    network(t);
    const x = site(t);
    for (let i = 1; i <= 60; i++) assert.notEqual((await x.post(path)).status, 429, `request ${i}`);
    const sixtyFirst = await x.post(path);
    assert.equal(sixtyFirst.status, 429);
    assert.match((await sixtyFirst.json()).error, /Too many/);
    assert.equal(x.asked.length, 61, "the binding was asked, and allowed all sixty-one");
    assert.notEqual((await x.post(path, {}, "203.0.113.8")).status, 429, "another IP is unaffected");
  });

test("the limit is one count across routes, so moving between forms does not reset it", async (t) => {
  quiet(t);
  network(t);
  const x = site(t);
  for (let i = 0; i < 60; i++) {
    const path = MAIL_ROUTES[i % MAIL_ROUTES.length];
    assert.notEqual((await x.post(path)).status, 429, path);
  }
  assert.equal((await x.post(MAIL_ROUTES[0])).status, 429);
});

test("seventy requests sent at once: sixty pass, whatever order they land in", async (t) => {
  quiet(t);
  network(t);
  const x = site(t);
  const all = await statuses(
    Array.from({ length: 70 }, () => x.post("/api/beta-auth/request-link", { email: "nope" })),
  );
  assert.equal(all.filter((s) => s === 422).length, 60);
  assert.equal(all.filter((s) => s === 429).length, 10);
});

test("the window slides: never more than sixty in any 60 seconds, and a refusal does not extend it", async (t) => {
  const { sqlite, DB } = database(t);
  const env = { DB, PROFILE_SIGNING_KEY: "k" };
  const at = (seconds) => takeHit(env, "form-ip", IP, FORM_LIMIT, 1_800_000_000_000 + seconds * 1000);
  for (let i = 0; i < 60; i++) assert.equal(await at(0), true);
  const before = sqlite.prepare("SELECT * FROM rate_limits").all();
  assert.equal(await at(59), false);
  assert.deepEqual(sqlite.prepare("SELECT * FROM rate_limits").all(), before, "a refusal writes nothing");
  // A fixed window would hand out sixty more here. The old hits have aged out.
  assert.equal(await at(60), true);
  for (let i = 0; i < 59; i++) assert.equal(await at(60), true);
  assert.equal(await at(60), false);
  assert.equal(await at(61), false);
  assert.equal(await at(119), false);
  assert.equal(await at(120), true);
  assert.equal(JSON.parse(sqlite.prepare("SELECT hits FROM rate_limits").get().hits).length, 1, "old hits are dropped");
});

test("an IPv6 network is one visitor; IPv4 addresses stay separate", () => {
  assert.equal(ipKey("2001:db8:1:2:aaaa::1"), ipKey("2001:0DB8:0001:0002:ffff:1:2:3"));
  assert.notEqual(ipKey("2001:db8:1:2::1"), ipKey("2001:db8:1:3::1"));
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey("::1"), "0:0:0:0::/64");
  for (const same of ["::ffff:203.0.113.7", "::ffff:cb00:7107", "0:0:0:0:0:ffff:203.0.113.7"])
    assert.equal(ipKey(same), IP, same);
  assert.equal(ipKey("::1:2:3:4:203.0.113.7"), "0:0:1:2::/64");
  assert.equal(ipKey(IP), IP);
  assert.equal(ipKey(""), "unknown");
  assert.equal(ipKey(null), "unknown");
});

test("the table holds no IP and no email, and idle rows are purged", async (t) => {
  quiet(t);
  network(t);
  const x = site(t);
  await x.post("/api/profile-auth/request-link", { email: "person@example.test", cf_token: "good-token" });
  const rows = x.sqlite.prepare("SELECT * FROM rate_limits ORDER BY key").all();
  assert.deepEqual(rows.map((r) => r.key.split(":")[0]), ["form-ip", "signin-profile"]);
  assert.doesNotMatch(JSON.stringify(rows), /203\.0\.113|person|example/);
  await purge(x.env.DB, Date.now());
  assert.equal(x.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits").get().n, 2, "live rows stay");
  await purge(x.env.DB, Date.now() + 2 * 60 * 60_000);
  assert.equal(x.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits").get().n, 0);
});

test("asnm-gate counts /api/subscribe through its LIMITS binding, with no DB of its own", async (t) => {
  quiet(t);
  network(t);
  const { DB: LIMITS } = database(t);
  const x = site(t, { DB: undefined, LIMITS, PROFILE_SIGNING_KEY: undefined, NEWSLETTER_LINK_SECRET: "link" });
  for (let i = 0; i < 60; i++) assert.equal((await x.post("/api/subscribe", {}, IP, gate)).status, 403);
  assert.equal((await x.post("/api/subscribe", {}, IP, gate)).status, 429);
  const config = load("wrangler.gate.json").d1_databases;
  assert.equal(config.some((d) => d.binding === "DB"), false);
  assert.equal(
    config.find((d) => d.binding === "LIMITS").database_id,
    load("wrangler.json").d1_databases.find((d) => d.binding === "DB").database_id,
  );
});

test("the site and asnm-gate count one visitor once, though only the site has the profile key", async (t) => {
  quiet(t);
  network(t);
  const { DB } = database(t);
  const shared = { NEWSLETTER_LINK_SECRET: "link" };
  const main = site(t, { ...shared, DB });
  const signup = site(t, { ...shared, DB: undefined, LIMITS: DB, PROFILE_SIGNING_KEY: undefined, ADMIN_AUTH_SIGNING_KEY: undefined });
  for (let i = 0; i < 60; i++) assert.notEqual((await main.post("/api/profile-auth/request-link")).status, 429);
  assert.equal((await signup.post("/api/subscribe", {}, IP, gate)).status, 429);
});

test("the binding counts by the same network key, for forms and votes", async (t) => {
  quiet(t);
  network(t);
  const x = site(t);
  const votes = [];
  x.env.VOTE_LIMITER = { limit: async ({ key }) => (votes.push(key), { success: true }) };
  for (const ip of ["2001:db8:1:2::1", "2001:db8:1:2::2"]) {
    await x.post("/api/subscribe", {}, ip);
    await x.post("/api/feedback/ASNM-ABC123/vote", {}, ip);
  }
  assert.deepEqual([...x.asked, ...votes], Array(4).fill("2001:db8:1:2::/64"));
});

// ---- the app's spam check ----------------------------------------------------------------

/** app.js's own Turnstile functions, with a widget the test drives. */
function appCheck(t) {
  const APP = read("public/app/app.js");
  const source = APP.slice(APP.indexOf("function tsBox(form) {"), APP.indexOf("// The site's Turnstile widget allows only"))
    .replace(/^export /gm, "");
  const calls = [];
  let options;
  const ts = {
    render: (_box, o) => ((options = o), calls.push("render"), "w1"),
    execute: () => calls.push("execute"),
    reset: () => calls.push("reset"),
  };
  const box = {};
  const form = { isConnected: true };
  const timers = [];
  const run = new Function(
    "$", "turnstileApi", "TS_KEY", "isLocalDevHost", "location", "setTimeout", "clearTimeout",
    `${source}\nreturn { warmTurnstile, turnstileToken, signInToken };`,
  )(() => box, async () => ts, "key", () => false, { hostname: "example.test" }, (fn, ms) => (timers.push({ fn, ms }), timers.at(-1)), (timer) => timer && (timer.fn = () => {}));
  return { ...run, ts, box, form, calls, timers, options: () => options };
}
const tick = () => new Promise((r) => setImmediate(r));

test("Send during a challenge waits for it, says so, and never restarts it", async (t) => {
  const c = appCheck(t);
  const status = { textContent: "Sending your link..." };
  await c.warmTurnstile(c.form);
  c.options()["before-interactive-callback"]();
  const token = c.signInToken(c.form, status);
  await tick();
  assert.match(status.textContent, /Complete the check/);
  assert.deepEqual(c.calls, ["render", "execute"], "no reset, no second run");
  c.options()["after-interactive-callback"]();
  c.options().callback("tok");
  assert.equal(await token, "tok");
  assert.equal(status.textContent, "Sending your link...");
});

test("a challenge finished after the wait ran out is used by the next Send", async (t) => {
  const c = appCheck(t);
  const status = { textContent: "Sending your link..." };
  await c.warmTurnstile(c.form);
  const first = c.signInToken(c.form, status);
  await tick();
  assert.equal(c.timers[0].ms, 120000);
  c.timers[0].fn();
  await assert.rejects(first, /spam check didn't finish/);
  c.options().callback("late");
  assert.equal(await c.signInToken(c.form, status), "late");
  assert.deepEqual(c.calls, ["render", "execute"]);
});

test("a check that failed is run again on the next Send", async (t) => {
  const c = appCheck(t);
  const status = { textContent: "Sending your link..." };
  await c.warmTurnstile(c.form);
  c.options()["error-callback"]();
  const token = c.signInToken(c.form, status);
  await tick();
  assert.deepEqual(c.calls, ["render", "execute", "reset", "execute"]);
  c.options().callback("tok");
  assert.equal(await token, "tok");
});

test("a second wait on one form ends the first at once, and its timer can't touch the new run", async (t) => {
  const c = appCheck(t);
  const first = c.turnstileToken(c.form);
  await tick();
  const second = c.turnstileToken(c.form);
  assert.equal(await first, "", "not left waiting two minutes");
  c.timers[0].fn();
  assert.equal(c.box._running, true);
  c.options().callback("tok");
  assert.equal(await second, "tok");
  assert.deepEqual(c.calls, ["render", "execute"]);
});

test("a widget that throws or does not render answers at once, and the next Send starts over", async (t) => {
  const c = appCheck(t);
  const { render, execute } = c.ts;
  c.ts.execute = () => { throw new Error("boom"); };
  assert.equal(await c.turnstileToken(c.form), "");
  c.ts.execute = execute;
  c.ts.render = () => undefined;
  assert.equal(await c.turnstileToken(c.form), "");
  c.ts.render = render;
  const token = c.turnstileToken(c.form);
  await tick();
  c.options().callback("tok");
  assert.equal(await token, "tok");
});

test("an unfinished challenge survives the wait running out; a finished one leaves no stale prompt", async (t) => {
  const c = appCheck(t);
  const status = { textContent: "Sending your link..." };
  const first = c.signInToken(c.form, status);
  await tick();
  c.options()["before-interactive-callback"]();
  c.timers[0].fn();
  await assert.rejects(first, /spam check didn't finish/);
  status.textContent = "Sending your link...";
  const second = c.signInToken(c.form, status);
  await tick();
  assert.match(status.textContent, /Complete the check/);
  assert.deepEqual(c.calls, ["render", "execute"], "the challenge on screen is not reset");
  c.options()["error-callback"](); // no after-interactive-callback this time
  await assert.rejects(second, /spam check didn't finish/);
  status.textContent = "Sending your link...";
  const third = c.signInToken(c.form, status);
  await tick();
  assert.equal(status.textContent, "Sending your link...");
  c.options().callback("tok");
  assert.equal(await third, "tok");
});

// ---- when the counter can't count ------------------------------------------------

test("fails closed: a database error, or no database where a limiter is required, answers 503", async (t) => {
  quiet(t);
  network(t);
  const broken = site(t, {
    LIMITS: { prepare: () => { throw new Error("D1_ERROR: overloaded"); } },
  });
  assert.equal((await broken.post("/api/profile-auth/request-link", { email: "a@example.test" })).status, 503);
  const none = site(t, { DB: undefined });
  assert.equal((await none.post("/api/subscribe")).status, 503);
  assert.deepEqual(broken.points[0].blobs.slice(0, 2), ["unavailable", "counter"]);
});

test("before migration 0031 runs, sign-in still works, on the binding and the token tables", async (t) => {
  quiet(t);
  const net = network(t);
  const x = site(t, {}, { migrated: false });
  const ask = () =>
    x.post("/api/profile-auth/request-link", { email: "person@example.test", cf_token: "good-token" });
  for (let i = 0; i < LINKS_PER_WINDOW; i++) assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429, "the per-address cap still holds");
  assert.equal(net.mail.length, LINKS_PER_WINDOW);
  assert.deepEqual(x.points[0].blobs.slice(0, 2), ["allowed", "binding"], "and it shows in the count");
});

test("migration 0031 makes the same table as schema.sql, and is safe to run twice", () => {
  const columns = (sql) => {
    const db = new DatabaseSync(":memory:");
    for (const s of sql) db.exec(s);
    const out = db.prepare("PRAGMA table_info(rate_limits)").all();
    db.close();
    return out;
  };
  const migration = read("db/migrations/0031_rate_limits.sql");
  assert.deepEqual(columns([migration, migration]), columns([read("db/schema.sql")]));
  assert.equal(columns([migration]).length, 3);
});

// ---- per email ---------------------------------------------------------------------

test("asks for one address sent at once from many IPs still get only three links", async (t) => {
  quiet(t);
  const net = network(t);
  const x = site(t);
  const all = await statuses(
    Array.from({ length: 12 }, (_, i) =>
      x.post(
        "/api/profile-auth/request-link",
        { email: i % 2 ? "Person@Example.test" : "person@example.test", cf_token: "good-token" },
        `198.51.100.${i + 1}`,
      )),
  );
  assert.equal(all.filter((s) => s === 200).length, LINKS_PER_WINDOW);
  assert.equal(all.filter((s) => s === 429).length, 12 - LINKS_PER_WINDOW);
  assert.equal(net.mail.length, LINKS_PER_WINDOW);
});

test("the per-address count clears after its window, and each sign-in kind has its own", async (t) => {
  const { DB } = database(t);
  const env = { DB, PROFILE_SIGNING_KEY: "k" };
  const now = 1_800_000_000_000;
  for (let i = 0; i < LINKS_PER_WINDOW; i++)
    assert.equal(await signInLinkLimited(env, "profile", "a@example.test", now), false);
  assert.equal(await signInLinkLimited(env, "profile", "A@example.test", now), true);
  assert.equal(await signInLinkLimited(env, "beta", "a@example.test", now), false);
  assert.equal(await signInLinkLimited(env, "profile", "b@example.test", now), false);
  assert.equal(
    await signInLinkLimited(env, "profile", "a@example.test", now + WINDOW_MINUTES * 60_000),
    false,
  );
});

// ---- the spam check on sign-in --------------------------------------------------------

const SIGN_IN = [
  ["beta", TESTER],
  ["profile", "person@example.test"],
  ["org", MANAGER],
  ["admin", ADMIN],
];

for (const [kind, email] of SIGN_IN)
  test(`${kind} sign-in needs a Turnstile token: without one, no mail and nothing counted against the address`, async (t) => {
    quiet(t);
    const net = network(t);
    const x = site(t);
    await setBetaTester(x.env.DB, TESTER, true);
    const path = `/api/${kind}-auth/request-link`;
    for (const cf_token of [undefined, "", "forged"]) {
      const refused = await x.post(path, { email, cf_token });
      assert.equal(refused.status, 403);
      assert.match((await refused.json()).error, /Verification failed/);
    }
    assert.equal(net.mail.length, 0);
    const counted = () =>
      x.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE 'signin-%'").get().n;
    assert.equal(counted(), 0, "a script can't use up someone else's links");
    assert.equal((await x.post(path, { email, cf_token: "good-token" })).status, 200);
    assert.equal(net.mail.length, 1);
    assert.equal(counted(), 1);
  });

test("beta sign-in without a token never says whether an address is a tester", async (t) => {
  quiet(t);
  network(t);
  const x = site(t);
  await setBetaTester(x.env.DB, TESTER, true);
  const answers = [];
  for (const email of [TESTER, "stranger@example.test"])
    answers.push(await (await x.post("/api/beta-auth/request-link", { email })).json());
  assert.deepEqual(answers[0], answers[1]);
});

test("a production Worker that lost its Turnstile secret refuses sign-in rather than mailing unchecked", async (t) => {
  quiet(t);
  const net = network(t);
  const x = site(t, { TURNSTILE_SECRET_KEY: undefined });
  const res = await x.post("/api/profile-auth/request-link", { email: "a@example.test", cf_token: "good-token" });
  assert.equal(res.status, 403);
  assert.equal(net.mail.length, 0);
});

test("every page that asks for a sign-in link sends the token the server now needs", async (t) => {
  for (const [file, path] of [
    ["account", "/api/profile-auth/request-link"],
    ["manage", "/api/org-auth/request-link"],
    ["admin", "/api/admin-auth/request-link"],
  ]) {
    const source = read(`public/app/views/${file}.js`);
    const call = source.slice(source.indexOf(`"${path}"`) - 200, source.indexOf(`"${path}"`) + 260);
    assert.match(call, /const cf_token = await A\.signInToken\(/, file);
    assert.match(call, /JSON\.stringify\(\{[^}]*\bcf_token\b[^}]*\}\)/, file);
    assert.match(source, /A\.warmTurnstile\(/, file);
    assert.match(source, /<div class="ts-box"><\/div>\s*<button class="btn btn--ink" type="submit">Email me a sign-in link/, file);
  }
  // The beta door is its own page, outside the app.
  const x = site(t, { PRELAUNCH: "true" });
  const now = Date.now;
  Date.now = () => Date.parse("2026-12-10T12:00:00Z");
  t.after(() => (Date.now = now));
  const html = await (await worker.fetch(new Request(ORIGIN + "/"), x.env, {})).text();
  assert.match(html, /<div id="beta-check"><\/div>\s*<button type="submit">/);
  assert.match(html, /cf_token: token/);
  const key = read("public/app/app.js").match(/const TS_KEY = "([^"]+)"/)[1];
  assert.ok(html.includes(`sitekey: "${key}"`), "the same Turnstile widget as every other form");
});

// ---- the count an alert reads -------------------------------------------------------------

test("every decision is one Analytics Engine point that names no one", async (t) => {
  quiet(t);
  network(t);
  const x = site(t);
  for (let i = 0; i < 61; i++) await x.post("/api/feedback/ASNM-ABC123/watch");
  assert.equal(x.points.length, 61);
  assert.deepEqual(x.points[0], {
    indexes: ["/api/feedback/:code/watch"],
    blobs: ["allowed", "counter", "/api/feedback/:code/watch", "production"],
    doubles: [1],
  });
  assert.deepEqual(x.points[60].blobs.slice(0, 2), ["limited", "counter"]);
  assert.doesNotMatch(JSON.stringify(x.points), /203\.0\.113|ABC123/);

  x.env.FORM_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await x.post("/api/subscribe", {}, "203.0.113.99")).status, 429);
  assert.deepEqual(x.points[61].blobs.slice(0, 2), ["limited", "binding"]);
});

test("a missing or failing Analytics Engine binding never changes the answer", async (t) => {
  quiet(t);
  network(t);
  const failing = { writeDataPoint: () => { throw new Error("no"); } };
  for (const LIMIT_EVENTS of [undefined, failing])
    assert.equal((await site(t, { LIMIT_EVENTS }).post("/api/subscribe")).status, 403);
});

// ---- the bindings ------------------------------------------------------------------------------

test("each environment has its own rate-limit namespaces, and none is adapt-to-life's 1001", () => {
  const app = load("wrangler.json");
  const ids = (config) => config.ratelimits.map((r) => `${r.name}:${r.namespace_id}`);
  const production = ["FORM_LIMITER:2001", "VOTE_LIMITER:2002"];
  const staging = ["FORM_LIMITER:2101", "VOTE_LIMITER:2102"];
  assert.deepEqual(ids(app), production);
  assert.deepEqual(ids(load("wrangler.gate.json")), production);
  for (const config of [app.previews, app.env.staging, load("wrangler.preview.json")])
    assert.deepEqual(ids(config), staging);
  assert.deepEqual(ids(load("wrangler.dev.json")), ["FORM_LIMITER:2201", "VOTE_LIMITER:2202"]);
});

test("staging counts go to their own dataset, never into the one production's alert reads", () => {
  const app = load("wrangler.json");
  const dataset = (config) => config.analytics_engine_datasets.map((d) => `${d.binding}:${d.dataset}`);
  for (const config of [app, load("wrangler.gate.json")])
    assert.deepEqual(dataset(config), ["LIMIT_EVENTS:asnm_rate_limits"]);
  for (const config of [app.previews, app.env.staging, load("wrangler.preview.json"), load("wrangler.dev.json")])
    assert.deepEqual(dataset(config), ["LIMIT_EVENTS:asnm_rate_limits_staging"]);
});
