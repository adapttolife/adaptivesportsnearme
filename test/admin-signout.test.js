// F-019: signing out of the admin area ends the session on the server, so a copied cookie stops working.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/index.js";
import { createAdminSession, serializeAdminCookie } from "../src/admin-access.js";

const SECRET = "admin-signout-test";
const EMAIL = "person@adaptivesportsnearme.com";
const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-12-22T12:00:00.000Z");
const GUARDED = [
  "/api/admin-auth/session",
  "/api/admin-data/organizations",
  "/api/admin-data/queue",
  "/api/admin-data/feedback",
  "/api/admin-data/beta-testers",
];

function setup(t) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["schema.sql", "intake-schema.sql"])
    sqlite.exec(readFileSync(new URL(`../db/${file}`, import.meta.url), "utf8"));
  t.after(() => sqlite.close());
  const writes = [];
  let broken = false;
  const db = {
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
          if (broken) throw new Error("D1 unavailable");
          writes.push(sql);
          return { meta: { changes: Number(statement.run(...values).changes) } };
        },
      };
    },
  };
  const env = { DB: db, ADMIN_AUTH_SIGNING_KEY: SECRET, ENV_NAME: "staging" };
  const call = (path, cookie, method = "GET") =>
    worker.fetch(
      new Request(`https://adaptivesportsnearme.com${path}`, {
        method,
        headers: cookie ? { Cookie: cookie } : {},
      }),
      env,
      { waitUntil() {} },
    );
  return {
    env,
    call,
    writes,
    breakWrites: (on) => (broken = on),
    signIn: async (email = EMAIL) => {
      const session = await createAdminSession(db, email, SECRET);
      return {
        id: session.id,
        cookie: serializeAdminCookie(session.id, session.signature).split(";")[0],
      };
    },
    row: (id) => sqlite.prepare("SELECT * FROM admin_sessions WHERE id = ?").get(id),
    setExpiry: (id, expiresAt) =>
      sqlite
        .prepare("UPDATE admin_sessions SET expires_at = ? WHERE id = ?")
        .run(expiresAt, id),
    status: async (cookie) => (await call("/api/admin-auth/session", cookie)).status,
  };
}

const signOut = "/api/admin-auth/signout";
const signOutEverywhere = "/api/admin-auth/signout-everywhere";

test("after sign-out a copied admin cookie gets 401 everywhere and revoked_at is set", async (t) => {
  const s = setup(t);
  const { id, cookie } = await s.signIn();
  const other = await s.signIn();
  for (const path of GUARDED)
    assert.equal((await s.call(path, cookie)).status, 200, `before: ${path}`);

  const response = await s.call(signOut, cookie, "POST");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Set-Cookie"), /^asnm_admin=;.*Max-Age=0$/);
  assert.equal(s.row(id).revoked_at, new Date(START).toISOString());

  for (const path of GUARDED)
    assert.equal((await s.call(path, cookie)).status, 401, `after: ${path}`);
  assert.equal(await s.status(other.cookie), 200, "other sessions stay signed in");
});

test("sign-out ignores a forged cookie and still clears it", async (t) => {
  const s = setup(t);
  const { id } = await s.signIn();
  for (const cookie of [`asnm_admin=${id}.forged`, null]) {
    const response = await s.call(signOut, cookie, "POST");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);
  }
  assert.equal(s.row(id).revoked_at, null);
});

test("sign out everywhere revokes every session for that email and nobody else's", async (t) => {
  const s = setup(t);
  const first = await s.signIn();
  const second = await s.signIn(EMAIL.toUpperCase());
  const colleague = await s.signIn("colleague@adaptivesportsnearme.com");

  assert.equal((await s.call(signOutEverywhere, null, "POST")).status, 401);
  assert.equal(
    (await s.call(signOutEverywhere, `asnm_admin=${first.id}.forged`, "POST")).status,
    401,
  );
  assert.equal(await s.status(first.cookie), 200);

  const response = await s.call(signOutEverywhere, first.cookie, "POST");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal(await s.status(first.cookie), 401);
  assert.equal(await s.status(second.cookie), 401);
  assert.equal(await s.status(colleague.cookie), 200);
  assert.equal((await s.call(signOutEverywhere, first.cookie, "POST")).status, 401);
});

test("both sign-out routes accept only POST", async (t) => {
  const s = setup(t);
  const { cookie } = await s.signIn();
  for (const path of [signOut, signOutEverywhere])
    assert.equal((await s.call(path, cookie)).status, 405);
  assert.equal(await s.status(cookie), 200);
});

test("a failed revoke is reported and keeps the cookie, so sign-out can be tried again", async (t) => {
  const s = setup(t);
  t.mock.method(console, "error", () => {});
  const { cookie } = await s.signIn();
  s.breakWrites(true);
  for (const path of [signOut, signOutEverywhere]) {
    const response = await s.call(path, cookie, "POST");
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Set-Cookie"), null);
  }
  s.breakWrites(false);
  assert.equal((await s.call(signOut, cookie, "POST")).status, 200);
  assert.equal(await s.status(cookie), 401);
});

test("sign-out never claims success when admin sign-in is not configured", async (t) => {
  const s = setup(t);
  t.mock.method(console, "error", () => {});
  const { id, cookie } = await s.signIn();
  delete s.env.ADMIN_AUTH_SIGNING_KEY;
  for (const path of [signOut, signOutEverywhere]) {
    const response = await s.call(path, cookie, "POST");
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Set-Cookie"), null);
  }
  assert.equal(s.row(id).revoked_at, null);
});

test("sign out everywhere does not extend the session it is ending", async (t) => {
  const s = setup(t);
  const { id, cookie } = await s.signIn();
  t.mock.timers.setTime(START + HOUR);
  assert.equal((await s.call(signOutEverywhere, cookie, "POST")).status, 200);
  assert.equal(s.row(id).expires_at, new Date(START + 2 * HOUR).toISOString());
});

test("an active session reaches the full twelve hours", async (t) => {
  const s = setup(t);
  const { cookie } = await s.signIn();
  const minute = HOUR / 60;
  for (const at of [116, 232, 348, 464, 596 - 20, 596, 604, 715, 719]) {
    t.mock.timers.setTime(START + at * minute);
    assert.equal(await s.status(cookie), 200, `minute ${at}`);
  }
  t.mock.timers.setTime(START + 12 * HOUR);
  assert.equal(await s.status(cookie), 401);
});

test("an admin session ends after two idle hours", async (t) => {
  const s = setup(t);
  const { cookie } = await s.signIn();
  t.mock.timers.setTime(START + 2 * HOUR - 1);
  assert.equal(await s.status(cookie), 200);
  t.mock.timers.setTime(START + 4 * HOUR);
  assert.equal(await s.status(cookie), 401);
});

test("a busy admin session still ends twelve hours after sign-in", async (t) => {
  const s = setup(t);
  const { id, cookie } = await s.signIn();
  for (let hour = 1; hour < 12; hour++) {
    t.mock.timers.setTime(START + hour * HOUR);
    assert.equal(await s.status(cookie), 200, `hour ${hour}`);
  }
  assert.equal(s.row(id).expires_at, new Date(START + 12 * HOUR).toISOString());
  t.mock.timers.setTime(START + 12 * HOUR);
  assert.equal(await s.status(cookie), 401);
});

test("the idle deadline is written at most once every five minutes", async (t) => {
  const s = setup(t);
  const { cookie } = await s.signIn();
  s.writes.length = 0;
  for (let minute = 1; minute <= 10; minute++) {
    t.mock.timers.setTime(START + minute * 60 * 1000);
    assert.equal(await s.status(cookie), 200);
  }
  assert.equal(s.writes.length, 2);
});

test("a session still works when moving its idle deadline fails", async (t) => {
  const s = setup(t);
  t.mock.method(console, "error", () => {});
  const { cookie } = await s.signIn();
  s.breakWrites(true);
  t.mock.timers.setTime(START + HOUR);
  assert.equal(await s.status(cookie), 200);
});

test("a longer session written by adapttolife.org/admin keeps its own expiry, and sign-out ends it", async (t) => {
  const s = setup(t);
  const { id, cookie } = await s.signIn();
  const fiveDays = new Date(START + 5 * 24 * HOUR).toISOString();
  s.setExpiry(id, fiveDays);
  for (const at of [HOUR, 13 * HOUR, 5 * 24 * HOUR - 1]) {
    t.mock.timers.setTime(START + at);
    assert.equal(await s.status(cookie), 200);
    assert.equal(s.row(id).expires_at, fiveDays);
  }
  assert.equal((await s.call(signOut, cookie, "POST")).status, 200);
  assert.equal(await s.status(cookie), 401);
});
