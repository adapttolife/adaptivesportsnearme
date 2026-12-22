// Staging Worker Previews run without the email sending and webhook keys on purpose
// (Faisal, 2026-12-04). MAIL_TRANSPORT stays "resend" so nothing falls back to
// another mailer: every route that would mail someone or touch the live Resend list
// answers 503 instead, and nothing reaches Resend. docs/MAINTAINERS.md (Deploy, Secrets).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/staging.js";
import prodWorker from "../src/index.js";
import { queueFormConfirmation } from "../src/email.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const previewVars = JSON.parse(read("wrangler.json")).previews.vars;
const ORIGIN = "https://staging-adaptivesportsnearme.adapt-to-life.workers.dev";
const ADMIN = "staff@adaptivesportsnearme.com";
const MANAGER = "manager@adapttolife.org";

function preview(t, extraEnv = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(read("db/schema.sql"));
  sqlite.exec(read("db/intake-schema.sql"));
  sqlite
    .prepare(
      `INSERT INTO organizations (id, name, claim_email, created_at, updated_at)
       VALUES ('11111111-2222-4333-8444-555555555555', 'Test Club', ?, '2026', '2026')`,
    )
    .run(MANAGER);
  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let values = [];
      return {
        bind(...args) {
          values = args;
          return this;
        },
        async first() {
          return statement.get(...values) || null;
        },
        async all() {
          return { results: statement.all(...values) };
        },
        async run() {
          return { meta: { changes: Number(statement.run(...values).changes) } };
        },
      };
    },
    async batch(statements) {
      const results = [];
      for (const s of statements) results.push(await s.run());
      return results;
    },
  };
  t.after(() => sqlite.close());
  // The Preview as configured: its vars from wrangler.json, the signing keys it does
  // hold, and no email sending key, no webhook key and no newsletter link key.
  const env = {
    ...previewVars,
    DB,
    INTAKE: DB,
    FORM_LIMITER: { limit: async () => ({ success: true }) },
    ADMIN_AUTH_SIGNING_KEY: "admin-key",
    ORG_AUTH_SIGNING_KEY: "org-key",
    PROFILE_SIGNING_KEY: "profile-key",
    ...extraEnv,
  };
  const post = (path, body) =>
    worker.fetch(
      new Request(ORIGIN + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
      { waitUntil() {} },
    );
  return { env, post };
}

// Records every outbound call; anything to Resend fails the test that checks it.
function watchFetch(t, reply = () => Response.json({ id: "re-1" })) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(String(url));
    return reply(String(url), init);
  };
  t.after(() => (globalThis.fetch = original));
  return calls;
}
const quiet = (t) => {
  for (const name of ["log", "error", "warn"]) {
    const original = console[name];
    console[name] = () => {};
    t.after(() => (console[name] = original));
  }
};
const resendCalls = (calls) => calls.filter((url) => url.includes("resend.com"));

test("the staging Preview keeps Resend as its mail transport, so a missing key fails closed", () => {
  assert.equal(previewVars.ENV_NAME, "staging");
  assert.equal(previewVars.MAIL_TRANSPORT, "resend");
  assert.equal("RESEND_API_KEY" in previewVars, false);
  assert.equal("RESEND_WEBHOOK_SECRET" in previewVars, false);
});

const SIGN_IN = [
  ["/api/beta-auth/request-link", { email: ADMIN }],
  ["/api/profile-auth/request-link", { email: "person@adapttolife.org" }],
  ["/api/org-auth/request-link", { email: MANAGER }],
  ["/api/admin-auth/request-link", { email: ADMIN }],
];

for (const [path, body] of SIGN_IN) {
  test(`without the email sending key, ${path} answers 503 and never calls Resend`, async (t) => {
    quiet(t);
    const calls = watchFetch(t);
    const x = preview(t);
    const response = await x.post(path, body);
    assert.equal(response.status, 503);
    const out = await response.json();
    assert.equal(out.ok, false);
    assert.match(out.error, /unavailable|could not send/i);
    assert.deepEqual(resendCalls(calls), []);
  });

  test(`with the email sending key, ${path} sends the link (so the 503 above is the missing key)`, async (t) => {
    quiet(t);
    const calls = watchFetch(t);
    const x = preview(t, { RESEND_API_KEY: "re_test" });
    const response = await x.post(path, body);
    assert.equal(response.status, 200);
    assert.equal(resendCalls(calls).length, 1);
  });
}

test("without the email sending key, /api/subscribe answers 503 and never touches the list", async (t) => {
  quiet(t);
  const calls = watchFetch(t);
  const x = preview(t);
  const response = await x.post("/api/subscribe", { em: "person@adapttolife.org", source: "test" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).ok, false);
  assert.deepEqual(resendCalls(calls), []);
});

test("without the webhook key, /api/resend-events answers 503 so Resend retries later", async (t) => {
  quiet(t);
  const calls = watchFetch(t);
  const x = preview(t);
  const response = await x.post("/api/resend-events", { type: "email.delivered", data: {} });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "Not configured" });
  assert.deepEqual(calls, []);
});

const captureLogs = (t) => {
  const seen = { error: [], warn: [] };
  for (const name of ["log", "error", "warn"]) {
    const original = console[name];
    console[name] = (...args) => {
      if (name in seen) seen[name].push(args);
    };
    t.after(() => (console[name] = original));
  }
  return seen;
};

test("config/production-secrets.json lists what the staging Preview leaves unset, and production still requires each one", () => {
  const spec = JSON.parse(read("config/production-secrets.json"));
  const unset = Object.keys(spec.staging_preview_unset || {});
  assert.deepEqual(unset.sort(), ["RESEND_API_KEY", "RESEND_WEBHOOK_SECRET"]);
  for (const name of unset) assert.ok(name in spec.required, `${name} must stay required in production`);
});

for (const [path, body] of SIGN_IN) {
  test(`on staging without the email sending key, ${path} warns instead of logging console.error`, async (t) => {
    const seen = captureLogs(t);
    watchFetch(t);
    const x = preview(t);
    const response = await x.post(path, body);
    assert.equal(response.status, 503);
    assert.equal(seen.error.length, 0);
    assert.equal(seen.warn.length, 1);
    assert.equal(seen.warn[0][1]?.reason, "Mail transport is not configured");
  });

  test(`on production without the email sending key, ${path} still logs console.error`, async (t) => {
    const seen = captureLogs(t);
    watchFetch(t, () => Response.json({ success: true }));
    const x = preview(t, { ENV_NAME: "production", TURNSTILE_SECRET_KEY: "ts-secret" });
    const response = await prodWorker.fetch(
      new Request("https://adaptivesportsnearme.com" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, cf_token: "token" }),
      }),
      x.env,
      { waitUntil() {} },
    );
    assert.equal(response.status, 503);
    assert.equal(seen.error.length, 1);
    assert.equal(seen.error[0][1]?.reason, "Mail transport is not configured");
  });
}

test("on staging, unexpected non-mail errors during sign-in still log console.error", async (t) => {
  const seen = captureLogs(t);
  const brokenDb = {
    prepare(sql) {
      return {
        bind() {
          return this;
        },
        async first() {
          return sql.includes("rate_limits") ? { taken: 1 } : null; // under the limits
        },
        async run() {
          if (sql.includes("rate_limits")) return {}; // the limiter's occasional cleanup
          throw new Error("D1 write failed");
        },
      };
    },
  };
  const x = preview(t, { DB: brokenDb });
  const response = await x.post("/api/profile-auth/request-link", {
    email: "person@adapttolife.org",
  });
  assert.equal(response.status, 503);
  assert.equal(seen.error.length, 1);
  assert.equal(seen.error[0][1]?.reason, "D1 write failed");
});

test("on staging, queueFormConfirmation warns without console.error while still recording send_failures", async (t) => {
  const seen = captureLogs(t);
  const x = preview(t);
  const jobs = [];
  queueFormConfirmation(
    x.env,
    { waitUntil: (p) => jobs.push(p) },
    { kind: "program", email: "person@adapttolife.org", program: "Test Club", key: "k1" },
  );
  await Promise.all(jobs);
  assert.equal(seen.error.length, 0);
  assert.equal(seen.warn.length, 1);
  assert.equal(seen.warn[0][0], "Form confirmation unavailable");
  const rows = await x.env.INTAKE.prepare("SELECT route, error FROM send_failures").all();
  assert.equal(rows.results.length, 1);
  assert.equal(rows.results[0].error, "Mail transport is not configured");
});

test("on production, queueFormConfirmation still logs console.error when mail is unconfigured", async (t) => {
  const seen = captureLogs(t);
  const x = preview(t, { ENV_NAME: "production" });
  const jobs = [];
  queueFormConfirmation(
    x.env,
    { waitUntil: (p) => jobs.push(p) },
    { kind: "program", email: "person@adapttolife.org", program: "Test Club", key: "k2" },
  );
  await Promise.all(jobs);
  assert.equal(seen.error.length, 1);
  assert.equal(seen.error[0][0], "Form confirmation unavailable");
});
