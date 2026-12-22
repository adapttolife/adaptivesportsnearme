// Tests for automatic ClickUp bug/feedback filing (src/clickup-feedback.js) and
// Worker integration on POST /api/feedback and POST /api/admin-data/feedback/:id/clickup.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import {
  buildClickupFeedbackPayload,
  clickupFeedbackConfigured,
  clickupFeedbackListId,
  fileFeedbackToClickup,
  summarizeClickupError,
} from "../src/clickup-feedback.js";
import {
  createFeedbackItem,
  getAdminFeedback,
  updateFeedbackTriage,
  validateFeedbackInput,
} from "../src/feedback.js";
import { createAdminSession, serializeAdminCookie } from "../src/admin-access.js";

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../db/intake-schema.sql", import.meta.url), "utf8"));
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
          return { meta: { changes: Number(info.changes), rows_written: Number(info.changes) } };
        },
      };
    },
    async batch(stmts) {
      return Promise.all(stmts.map((s) => s.run()));
    },
  };
  return { sqlite, db };
}

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
]);

test("clickupFeedbackConfigured requires both CLICKUP_TOKEN and a numeric list ID", () => {
  assert.equal(clickupFeedbackConfigured({}), false);
  assert.equal(clickupFeedbackConfigured({ CLICKUP_TOKEN: "pk_test" }), false);
  assert.equal(
    clickupFeedbackConfigured({ CLICKUP_TOKEN: "pk_test", CLICKUP_FEEDBACK_LIST_ID: "" }),
    false,
  );
  assert.equal(
    clickupFeedbackConfigured({ CLICKUP_TOKEN: "pk_test", CLICKUP_FEEDBACK_LIST_ID: "not-a-list" }),
    false,
  );
  assert.equal(
    clickupFeedbackConfigured({ CLICKUP_TOKEN: "", CLICKUP_FEEDBACK_LIST_ID: "901418622126" }),
    false,
  );
  assert.equal(clickupFeedbackListId({ CLICKUP_FEEDBACK_LIST_ID: " 901418622126 " }), "901418622126");
  assert.equal(
    clickupFeedbackConfigured({
      CLICKUP_TOKEN: "pk_test_123",
      CLICKUP_FEEDBACK_LIST_ID: "901418622126",
    }),
    true,
  );
  // Production-config version preview URLs never auto-file into live ClickUp.
  assert.equal(
    clickupFeedbackConfigured(
      {
        ENV_NAME: "production",
        CLICKUP_TOKEN: "pk_test_123",
        CLICKUP_FEEDBACK_LIST_ID: "901418622126",
      },
      "https://abc123-adaptivesportsnearme.adapt-to-life.workers.dev/api/feedback",
    ),
    false,
  );
  assert.equal(
    clickupFeedbackConfigured(
      {
        ENV_NAME: "production",
        CLICKUP_TOKEN: "pk_test_123",
        CLICKUP_FEEDBACK_LIST_ID: "901418622126",
      },
      "https://adaptivesportsnearme.com/api/feedback",
    ),
    true,
  );
  // Staging refuses to file even if both bindings are accidentally configured,
  // unless CLICKUP_ALLOW_NON_PROD="true" is explicitly set for dev testing.
  assert.equal(
    clickupFeedbackConfigured(
      {
        ENV_NAME: "staging",
        CLICKUP_TOKEN: "pk_test_123",
        CLICKUP_FEEDBACK_LIST_ID: "901418622126",
      },
      "https://staging.adaptivesportsnearme.com/api/feedback",
    ),
    false,
  );
  assert.equal(
    clickupFeedbackConfigured(
      {
        ENV_NAME: "staging",
        CLICKUP_ALLOW_NON_PROD: "true",
        CLICKUP_TOKEN: "pk_test_123",
        CLICKUP_FEEDBACK_LIST_ID: "901418622126",
      },
      "https://staging.adaptivesportsnearme.com/api/feedback",
    ),
    true,
  );
});

test("summarizeClickupError extracts safe JSON err/ECODE and redacts secrets, emails, and raw HTML", () => {
  assert.equal(
    summarizeClickupError(
      400,
      JSON.stringify({
        err: "<b>Invalid tag</b> for pk_12345_secret alice@example.com",
        ECODE: "ITEM_015",
      }),
    ),
    "HTTP 400 ITEM_015 Invalid tag for [redacted] [redacted]",
  );
  assert.equal(
    summarizeClickupError(502, "<html><body>upstream stack trace secret</body></html>"),
    "HTTP 502",
  );
});

test("buildClickupFeedbackPayload maps severity, tags, bug fields, and strictly excludes context_json", () => {
  const validated = validateFeedbackInput(
    {
      intent: "bug",
      title: "Map pins disappear\non iPhone Safari",
      description: "Zooming in hides all state markers.",
      severity: "critical",
      component: "map",
      page_url: "/maps",
      listing_id: "org-1234",
      listing_name: "Wheelie Big Dills",
      browser_device: "iOS Safari 18",
      reproduction_steps: "1. Open /maps\n2. Pinch to zoom",
      expected_result: "Markers stay visible",
      actual_result: "Blank tiles",
      video_url: "https://example.com/demo.mp4",
      name: "Karen",
      email: "karen@example.org",
      context: JSON.stringify({
        v: 1,
        route: { path: "/maps", query: { sport: "pickleball" } },
        crumbs: [{ k: "nav", v: "secret-breadcrumb-marker" }],
        errors: [{ msg: "secret-console-error" }],
      }),
    },
    { envName: "production", reporterKind: "tester", buildId: "v2026-12-20" },
  );
  assert.equal(validated.ok, true);
  assert.ok(validated.value.context_json, "context_json is saved for D1");

  const payload = buildClickupFeedbackPayload(
    { id: "fb-1", ticket_code: "ASNM-XY1234" },
    validated.value,
    [{ file_name: "shot-1.png", original_file_name: "safari-bug.png", file_size_bytes: 2048, bytes: PNG_BYTES }],
    { origin: "https://adaptivesportsnearme.com" },
  );

  assert.equal(payload.name, "[ASNM-XY1234] Map pins disappear on iPhone Safari");
  assert.equal(payload.priority, 1);
  assert.equal(payload.notify_all, false);
  assert.deepEqual(payload.tags, ["asnm-feedback", "bug", "component:map", "severity:critical"]);
  assert.match(payload.markdown_description, /https:\/\/adaptivesportsnearme\.com\/admin\/feedback\/ASNM-XY1234/);
  assert.match(payload.markdown_description, /https:\/\/adaptivesportsnearme\.com\/feedback\/ASNM-XY1234/);
  assert.match(payload.markdown_description, /### Steps to reproduce/);
  assert.match(payload.markdown_description, /### Expected result/);
  assert.match(payload.markdown_description, /### Actual result/);
  assert.match(payload.markdown_description, /safari-bug\.png \(2 KB\)/);
  assert.match(payload.markdown_description, /Uploaded as ClickUp attachments below/);
  assert.doesNotMatch(payload.markdown_description, /secret-breadcrumb-marker/);
  assert.doesNotMatch(payload.markdown_description, /secret-console-error/);
});

test("fileFeedbackToClickup creates task with raw token, persists clickup_task_id, and uploads screenshots", async () => {
  const { sqlite, db } = makeDb();
  try {
    const v = validateFeedbackInput(
      {
        intent: "bug",
        title: "Broken button on search",
        description: "Clear button does nothing.",
        severity: "high",
        component: "search",
      },
      { envName: "production", reporterKind: "tester" },
    );
    const files = [
      {
        file_name: "shot-1.png",
        original_file_name: "screen1.png",
        file_type: "image/png",
        file_size_bytes: PNG_BYTES.byteLength,
        file_hash: "h1",
        bytes: PNG_BYTES,
      },
      {
        file_name: "shot-2.jpg",
        original_file_name: "screen2.jpg",
        file_type: "image/jpeg",
        file_size_bytes: JPEG_BYTES.byteLength,
        file_hash: "h2",
        bytes: JPEG_BYTES,
      },
    ];
    const record = await createFeedbackItem(db, v.value, files);

    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/list/901418622126/task")) {
        return new Response(
          JSON.stringify({ id: "86b9abcde", url: "https://app.clickup.com/t/86b9abcde" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/task/86b9abcde/attachment")) {
        return new Response(JSON.stringify({ id: "att-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 404 });
    };

    const result = await fileFeedbackToClickup(
      {
        DB: db,
        INTAKE: db,
        CLICKUP_TOKEN: "pk_live_raw_token",
        CLICKUP_FEEDBACK_LIST_ID: "901418622126",
      },
      record,
      v.value,
      record.attachments,
      { origin: "https://adaptivesportsnearme.com", fetchImpl: fakeFetch },
    );

    assert.equal(result.ok, true);
    assert.equal(result.task_id, "86b9abcde");
    assert.equal(result.task_url, "https://app.clickup.com/t/86b9abcde");
    assert.equal(result.saved_to_db, true);
    assert.equal(result.uploaded_attachments, 2);
    assert.deepEqual(result.failed_attachments, []);

    assert.equal(calls.length, 3);
    assert.equal(calls[0].init.headers.Authorization, "pk_live_raw_token");
    assert.equal(calls[0].init.redirect, "manual");
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.priority, 2);
    assert.ok(body.name.startsWith(`[${record.ticket_code}]`));

    // Both attachment requests use FormData with raw Authorization (no Bearer prefix)
    assert.equal(calls[1].init.headers.Authorization, "pk_live_raw_token");
    assert.ok(calls[1].init.body instanceof FormData);
    assert.equal(calls[1].init.body.get("attachment").name, "shot-1.png");
    assert.equal(calls[2].init.body.get("attachment").name, "shot-2.jpg");

    const stored = await getAdminFeedback(db, record.id);
    assert.equal(stored.clickup_task_id, "86b9abcde");
    assert.equal(stored.clickup_url, "https://app.clickup.com/t/86b9abcde");
  } finally {
    sqlite.close();
  }
});

test("fileFeedbackToClickup does not overwrite an existing manual clickup_task_id", async () => {
  const { sqlite, db } = makeDb();
  try {
    const v = validateFeedbackInput({ intent: "bug", description: "Already triaged manually." });
    const record = await createFeedbackItem(db, v.value);
    await updateFeedbackTriage(db, record.id, { clickup_task_id: "86manual1" });

    const res = await fileFeedbackToClickup(
      {
        DB: db,
        INTAKE: db,
        CLICKUP_TOKEN: "pk_test",
        CLICKUP_FEEDBACK_LIST_ID: "901418622126",
      },
      record,
      v.value,
      [],
      {
        fetchImpl: async () => {
          throw new Error("should not call ClickUp when already linked");
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.already_claimed, true);
    assert.equal((await getAdminFeedback(db, record.id)).clickup_task_id, "86manual1");
  } finally {
    sqlite.close();
  }
});

test("fileFeedbackToClickup retries bare payload on 400 and records send_failures on hard failure", async () => {
  const { sqlite, db } = makeDb();
  try {
    const v = validateFeedbackInput({ intent: "feature", description: "Add wheelchair rugby filter." });
    const record = await createFeedbackItem(db, v.value);

    const bodies = [];
    const retryFetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ err: "invalid tag" }), { status: 400 });
      }
      return new Response(JSON.stringify({ id: "86bare123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const ok = await fileFeedbackToClickup(
      { DB: db, INTAKE: db, CLICKUP_TOKEN: "pk_test", CLICKUP_FEEDBACK_LIST_ID: "901418622126" },
      record,
      v.value,
      [],
      { fetchImpl: retryFetch },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.task_id, "86bare123");
    assert.equal(ok.fallback, true);
    assert.equal(bodies.length, 2);
    assert.ok(Array.isArray(bodies[0].tags));
    assert.equal("tags" in bodies[1], false);
    assert.equal("priority" in bodies[1], false);
    const fallbacks = sqlite
      .prepare("SELECT route, to_addr, error FROM send_failures WHERE route = 'asnm-feedback-clickup-fallback'")
      .all();
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].to_addr, "clickup:task:86bare123");

    // Hard 500 failure on a fresh item never throws, releases the claim, and logs redacted error
    const record2 = await createFeedbackItem(db, v.value);
    const failed = await fileFeedbackToClickup(
      { DB: db, INTAKE: db, CLICKUP_TOKEN: "pk_test", CLICKUP_FEEDBACK_LIST_ID: "901418622126" },
      record2,
      v.value,
      [],
      { fetchImpl: async () => new Response("<html>secret stack trace</html>", { status: 503 }) },
    );
    assert.equal(failed.ok, false);
    assert.equal((await getAdminFeedback(db, record2.id)).clickup_task_id, null);
    const failures = sqlite
      .prepare("SELECT route, to_addr, error FROM send_failures WHERE route = 'asnm-feedback-clickup'")
      .all();
    assert.equal(failures.length, 1);
    assert.equal(failures[0].to_addr, "clickup:list:901418622126");
    assert.match(failures[0].error, /HTTP 503/);
    assert.doesNotMatch(failures[0].error, /secret stack trace/);
  } finally {
    sqlite.close();
  }
});

test("fileFeedbackToClickup continues when one screenshot fails and logs the attachment failure", async () => {
  const { sqlite, db } = makeDb();
  try {
    const v = validateFeedbackInput({ intent: "bug", description: "Two screenshots attached." });
    const files = [
      { file_name: "bad.png", original_file_name: "bad.png", file_type: "image/png", file_size_bytes: 16, file_hash: "a", bytes: PNG_BYTES },
      { file_name: "good.jpg", original_file_name: "good.jpg", file_type: "image/jpeg", file_size_bytes: 16, file_hash: "b", bytes: JPEG_BYTES },
    ];
    const record = await createFeedbackItem(db, v.value, files);

    let attAttempt = 0;
    const res = await fileFeedbackToClickup(
      { DB: db, INTAKE: db, CLICKUP_TOKEN: "pk_test", CLICKUP_FEEDBACK_LIST_ID: "901418622126" },
      record,
      v.value,
      record.attachments,
      {
        fetchImpl: async (url) => {
          if (url.includes("/attachment")) {
            attAttempt += 1;
            return attAttempt === 1
              ? new Response("too large", { status: 413 })
              : new Response(JSON.stringify({ id: "ok" }), { status: 200 });
          }
          return new Response(JSON.stringify({ id: "86partial1" }), { status: 200 });
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.task_id, "86partial1");
    assert.equal(res.uploaded_attachments, 1);
    assert.deepEqual(res.failed_attachments, ["bad.png"]);
    const failures = sqlite
      .prepare("SELECT route, to_addr FROM send_failures WHERE route = 'asnm-feedback-clickup-attachment'")
      .all();
    assert.equal(failures.length, 1);
    assert.equal(failures[0].to_addr, "clickup:task:86partial1");
  } finally {
    sqlite.close();
  }
});

test("Worker POST /api/feedback auto-files to ClickUp with screenshot and stays 200 if ClickUp fails", async (t) => {
  const { sqlite, db } = makeDb();
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    requests.push({ url: target, init });
    if (target.includes("challenges.cloudflare.com/turnstile")) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("api.clickup.com/api/v2/list/901418622126/task")) {
      return new Response(JSON.stringify({ id: "86liveauto1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("api.clickup.com/api/v2/task/86liveauto1/attachment")) {
      return new Response(JSON.stringify({ id: "att-live" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    sqlite.close();
  });

  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const env = {
    ENV_NAME: "production",
    PRELAUNCH: "false",
    TURNSTILE_SECRET_KEY: "ts-test-secret",
    FORM_LIMITER: { limit: async () => ({ success: true }) },
    DB: db,
    INTAKE: db,
    CLICKUP_TOKEN: "pk_worker_test",
    CLICKUP_FEEDBACK_LIST_ID: "901418622126",
  };

  const form = new FormData();
  form.set("item_type", "bug");
  form.set("title", "Filter button clips on mobile");
  form.set("description", "The Apply button overlaps the bottom bar.");
  form.set("severity", "high");
  form.set("component", "search");
  form.set("cf_token", "valid-turnstile-token");
  form.append("screenshots", new File([PNG_BYTES], "clip.png", { type: "image/png" }));

  const res = await worker.fetch(
    new Request("https://adaptivesportsnearme.com/api/feedback", {
      method: "POST",
      body: form,
    }),
    env,
    ctx,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.attachments, 1);

  await Promise.all(pending);

  const clickupCalls = requests.filter((r) => r.url.includes("api.clickup.com"));
  assert.equal(clickupCalls.length, 2, "task create + 1 screenshot upload");

  const stored = await getAdminFeedback(db, body.id);
  assert.equal(stored.clickup_task_id, "86liveauto1");

  // When ClickUp errors out, POST /api/feedback still returns 200 and saves to D1.
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("challenges.cloudflare.com/turnstile")) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.includes("api.clickup.com")) {
      throw new Error("network down");
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const pending2 = [];
  const res2 = await worker.fetch(
    new Request("https://adaptivesportsnearme.com/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        intent: "bug",
        description: "ClickUp outage must never block feedback.",
        cf_token: "valid-turnstile-token",
      }),
    }),
    env,
    { waitUntil: (p) => pending2.push(p) },
  );
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.ok, true);
  await Promise.all(pending2);
  assert.equal((await getAdminFeedback(db, body2.id)).clickup_task_id, null);
});

test("Worker POST /api/feedback skips ClickUp cleanly on staging preview config", async (t) => {
  const { sqlite, db } = makeDb();
  const originalFetch = globalThis.fetch;
  let clickupTouched = false;
  globalThis.fetch = async (url) => {
    if (String(url).includes("clickup.com")) clickupTouched = true;
    return new Response("{}", { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    sqlite.close();
  });

  const wrangler = JSON.parse(readFileSync(new URL("../wrangler.json", import.meta.url), "utf8"));
  const res = await worker.fetch(
    new Request("https://staging.adaptivesportsnearme.com/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intent: "suggestion", description: "Staging test feedback." }),
    }),
    {
      ...wrangler.previews.vars,
      FORM_LIMITER: { limit: async () => ({ success: true }) },
      DB: db,
      INTAKE: db,
    },
    {},
  );
  assert.equal(res.status, 200);
  assert.equal(clickupTouched, false);
});

test("Worker POST /api/admin-data/feedback/:id/clickup enforces auth, config, idempotency, and creates task", async (t) => {
  const { sqlite, db } = makeDb();
  const originalFetch = globalThis.fetch;
  let createCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.clickup.com/api/v2/list/901418622126/task")) {
      createCalls += 1;
      return new Response(JSON.stringify({ id: "86backfill1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    sqlite.close();
  });

  const origin = "https://adaptivesportsnearme.com";
  const baseEnv = {
    ENV_NAME: "production",
    PRELAUNCH: "false",
    ADMIN_AUTH_SIGNING_KEY: "admin-key",
    DB: db,
    INTAKE: db,
  };
  const v = validateFeedbackInput({ intent: "bug", description: "Unlinked historical bug." });
  const item = await createFeedbackItem(db, v.value);

  // 401 without admin session
  const unauth = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item.ticket_code}/clickup`, { method: "POST" }),
    baseEnv,
    {},
  );
  assert.equal(unauth.status, 401);

  const session = await createAdminSession(db, "staff@adaptivesportsnearme.com", "admin-key");
  const Cookie = serializeAdminCookie(session.id, session.signature).split(";")[0];

  // 405 on GET
  const badMethod = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item.ticket_code}/clickup`, {
      method: "GET",
      headers: { Cookie },
    }),
    baseEnv,
    {},
  );
  assert.equal(badMethod.status, 405);

  // 404 on unknown ticket
  const missing = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/ASNM-ZZZZZZ/clickup`, {
      method: "POST",
      headers: { Cookie },
    }),
    baseEnv,
    {},
  );
  assert.equal(missing.status, 404);

  // 503 when ClickUp is not configured
  const unconf = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item.ticket_code}/clickup`, {
      method: "POST",
      headers: { Cookie },
    }),
    baseEnv,
    {},
  );
  assert.equal(unconf.status, 503);

  // 200 creates and persists ClickUp task
  const configuredEnv = {
    ...baseEnv,
    CLICKUP_TOKEN: "pk_admin_test",
    CLICKUP_FEEDBACK_LIST_ID: "901418622126",
  };
  const created = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item.ticket_code}/clickup`, {
      method: "POST",
      headers: { Cookie },
    }),
    configuredEnv,
    {},
  );
  assert.equal(created.status, 200);
  const createdJson = await created.json();
  assert.equal(createdJson.created, true);
  assert.equal(createdJson.clickup_task_id, "86backfill1");
  assert.equal(createdJson.item.clickup_task_id, "86backfill1");
  assert.equal(createCalls, 1);

  // Repeat call is idempotent and does NOT create a second ClickUp task
  const repeat = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item.ticket_code}/clickup`, {
      method: "POST",
      headers: { Cookie },
    }),
    configuredEnv,
    {},
  );
  assert.equal(repeat.status, 200);
  const repeatJson = await repeat.json();
  assert.equal(repeatJson.already_linked, true);
  assert.equal(repeatJson.clickup_task_id, "86backfill1");
  assert.equal(createCalls, 1);

  // Concurrent admin retries on an unlinked item: only one calls ClickUp; the second gets 409,
  // and pending:* internal claim is never leaked by GET /api/admin-data/feedback/:id.
  const item2 = await createFeedbackItem(
    db,
    validateFeedbackInput({ intent: "bug", description: "Race condition check." }).value,
  );
  let releaseClickup;
  const clickupGate = new Promise((resolve) => {
    releaseClickup = resolve;
  });
  let raceCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("api.clickup.com/api/v2/list/901418622126/task")) {
      raceCalls += 1;
      await clickupGate;
      return new Response(JSON.stringify({ id: "86race001" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const p1 = worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item2.ticket_code}/clickup`, {
      method: "POST",
      headers: { Cookie },
    }),
    configuredEnv,
    {},
  );
  // Wait a microtask so p1 acquires the D1 pending claim
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await getAdminFeedback(db, item2.id)).clickup_task_id, null, "pending claim hidden from admin API");

  // Saving triage with an empty clickup_task_id while filing is in flight must NOT clear the pending claim
  await updateFeedbackTriage(db, item2.id, { status: "open", clickup_task_id: "" });

  const p2 = await worker.fetch(
    new Request(`${origin}/api/admin-data/feedback/${item2.ticket_code}/clickup`, {
      method: "POST",
      headers: { Cookie },
    }),
    configuredEnv,
    {},
  );
  assert.equal(p2.status, 409);

  releaseClickup();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  const r1Json = await r1.json();
  assert.equal(r1Json.clickup_task_id, "86race001");
  assert.equal(raceCalls, 1);
});
