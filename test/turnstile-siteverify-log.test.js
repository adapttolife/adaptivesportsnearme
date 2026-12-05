// 2026-12-04: after siteverify the Worker logs one outcome line,
//   turnstile siteverify {"success":...,"error-codes":[...]}
// so a refused real person can be told apart from a bot. It never logs the token,
// the secret, the visitor's IP or the email they typed.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const ENV = { ENV_NAME: "production", TURNSTILE_SECRET_KEY: "ts-secret-XYZ" };
const TOKEN = "tok-SECRET-123";
const IP = "203.0.113.9";
const EMAIL = "person@example.test";

async function subscribe(verdict) {
  const lines = [];
  const original = { log: console.log, error: console.error, warn: console.warn, fetch: globalThis.fetch };
  for (const name of ["log", "error", "warn"]) console[name] = (...a) => lines.push(a.map(String).join(" "));
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes("challenges.cloudflare.com")) {
      sent.push(JSON.parse(init.body));
      return Response.json(verdict);
    }
    return new Response("unexpected", { status: 500 });
  };
  try {
    const res = await worker.fetch(
      new Request("https://adaptivesportsnearme.com/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": IP },
        body: JSON.stringify({ em: EMAIL, cf_token: TOKEN }),
      }),
      ENV,
      {},
    );
    return { status: res.status, lines, sent };
  } finally {
    Object.assign(console, { log: original.log, error: original.error, warn: original.warn });
    globalThis.fetch = original.fetch;
  }
}

const outcome = (lines) => lines.filter((l) => l.startsWith("turnstile siteverify "));

test("a refused token logs success false and Cloudflare's error codes", async () => {
  const r = await subscribe({ success: false, "error-codes": ["timeout-or-duplicate"] });
  assert.equal(r.status, 403);
  assert.deepEqual(outcome(r.lines), [
    'turnstile siteverify {"success":false,"error-codes":["timeout-or-duplicate"]}',
  ]);
});

test("a passed token logs success true and an empty error list", async () => {
  const r = await subscribe({ success: true, hostname: "adaptivesportsnearme.com" });
  assert.deepEqual(outcome(r.lines), ['turnstile siteverify {"success":true,"error-codes":[]}']);
});

test("the log line carries only success and error-codes", async () => {
  const r = await subscribe({
    success: false,
    "error-codes": ["invalid-input-response"],
    hostname: "adaptivesportsnearme.com",
    cdata: "x",
  });
  const [line] = outcome(r.lines);
  const logged = JSON.parse(line.slice("turnstile siteverify ".length));
  assert.deepEqual(Object.keys(logged), ["success", "error-codes"]);
});

test("nothing logged contains the token, the secret, the IP or the email", async () => {
  for (const verdict of [
    { success: false, "error-codes": ["invalid-input-response"] },
    { success: true },
  ]) {
    const r = await subscribe(verdict);
    // The secret and token do go to Cloudflare, which is the point of the call.
    assert.equal(r.sent[0].secret, ENV.TURNSTILE_SECRET_KEY);
    assert.equal(r.sent[0].response, TOKEN);
    const all = r.lines.join("\n");
    for (const value of [TOKEN, ENV.TURNSTILE_SECRET_KEY, IP, EMAIL])
      assert.ok(!all.includes(value), `log must not contain ${value}`);
  }
});
