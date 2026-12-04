import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import {
  APP_VERSION,
  detectImageType,
  validateFeedbackInput,
  createFeedbackItem,
  listPublicFeedback,
  updateFeedbackTriage,
  emailFeedbackScreenshots,
  parseFeedbackRequest,
} from "../src/feedback.js";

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

// Valid minimal 1x1 PNG header bytes
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

test("detectImageType accepts PNG/JPEG/WebP magic bytes and rejects disguised scripts", () => {
  assert.equal(detectImageType(PNG_BYTES), "image/png");
  assert.equal(
    detectImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])),
    "image/jpeg",
  );
  assert.equal(
    detectImageType(
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
    ),
    "image/webp",
  );
  assert.equal(
    detectImageType(new TextEncoder().encode("<script>alert(1)</script>")),
    null,
  );
});

test("validateFeedbackInput rejects javascript: video URLs and drops bug-only fields on enhancements", () => {
  const badUrl = validateFeedbackInput({
    item_type: "bug",
    title: "Broken map",
    description: "Map pins fail on mobile",
    video_url: "javascript:alert(1)",
  });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.status, 422);

  const enh = validateFeedbackInput({
    item_type: "enhancement",
    title: "Add sport search box",
    description: "Would love to search by program name.",
    severity: "critical",
    reproduction_steps: "should be stripped",
    expected_result: "should be stripped",
    actual_result: "should be stripped",
    video_url: "https://www.loom.com/share/abc123",
  });
  assert.equal(enh.ok, true);
  assert.equal(enh.value.severity, "low");
  assert.equal(enh.value.reproduction_steps, null);
  assert.equal(enh.value.expected_result, null);
  assert.equal(enh.value.actual_result, null);
  assert.equal(enh.value.release_version, APP_VERSION);
});

test("D1 create, public status list (zero PII), and admin triage lifecycle", async () => {
  const { sqlite, db } = makeDb();
  try {
    const validated = validateFeedbackInput({
      item_type: "bug",
      title: "Pin popup clips on iPhone",
      description: "Opening a map pin on 390px cuts off the button.",
      severity: "high",
      component: "map",
      email: "tester@example.com",
      name: "Beta Tester",
      listing_id: "11111111-2222-3333-4444-555555555555",
      listing_name: "Great Lakes Adaptive Sports",
    });
    assert.equal(validated.ok, true);

    const created = await createFeedbackItem(db, validated.value, [
      {
        original_file_name: "iphone.png",
        file_name: "iphone.png",
        file_type: "image/png",
        file_size_bytes: PNG_BYTES.byteLength,
        file_hash: "abc123",
        description: "Clipped popup",
        bytes: PNG_BYTES,
      },
    ]);
    assert.match(created.ticket_code, /^ASNM-[A-Z0-9]{6}$/);

    // Public list must never leak email, root_cause, assigned_to, resolution,
    // or unmoderated reporter free text (title, listing_name)
    const pub = await listPublicFeedback(db);
    assert.equal(pub.length, 1);
    assert.equal(pub[0].ticket_code, created.ticket_code);
    assert.equal(pub[0].attachment_count, 1);
    assert.equal("reported_by_email" in pub[0], false);
    assert.equal("assigned_to" in pub[0], false);
    assert.equal("root_cause" in pub[0], false);
    assert.equal("resolution" in pub[0], false);
    assert.equal("title" in pub[0], false);
    assert.equal("listing_name" in pub[0], false);

    // Admin triage marks complete and stamps resolved_at + fix_version
    const triaged = await updateFeedbackTriage(db, created.id, {
      status: "complete",
      assigned_to: "maintainer",
      root_cause: "overflow hidden on .map-card",
      fix_version: "0.9.1-beta",
    });
    assert.equal(triaged.status, "complete");
    assert.equal(triaged.fix_version, "0.9.1-beta");
    assert.ok(triaged.resolved_at);

    const pubAfter = await listPublicFeedback(db);
    assert.equal(pubAfter[0].status, "complete");
    assert.equal(pubAfter[0].fix_version, "0.9.1-beta");
    assert.equal("root_cause" in pubAfter[0], false);
  } finally {
    sqlite.close();
  }
});

test("Worker /api/feedback handles multipart screenshots, rejects disguised files, and serves /beta-form & /feedback", async () => {
  const { sqlite, db } = makeDb();
  const env = {
    ENV_NAME: "staging",
    PRELAUNCH: "false",
    DB: db,
    INTAKE: db,
    ASSETS: {
      async fetch() {
        return new Response("<!doctype html><html><head><title>t</title></head><body></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
  };
  const ctx = { waitUntil() {} };

  try {
    // /api/config exposes build version stamp
    const cfgRes = await worker.fetch(new Request("https://staging.adaptivesportsnearme.com/api/config"), env, ctx);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.version, APP_VERSION);

    // /feedback redirects 301 to /beta-form
    const redir = await worker.fetch(new Request("https://staging.adaptivesportsnearme.com/feedback"), env, ctx);
    assert.equal(redir.status, 301);
    assert.equal(new URL(redir.headers.get("location")).pathname, "/beta-form");

    // /beta-form renders 200 with noindex
    const pageRes = await worker.fetch(new Request("https://staging.adaptivesportsnearme.com/beta-form"), env, ctx);
    assert.equal(pageRes.status, 200);
    assert.match(await pageRes.text(), /Beta feedback/);

    // Reject disguised HTML file uploaded as .png
    const badFd = new FormData();
    badFd.append("item_type", "bug");
    badFd.append("title", "Fake image test");
    badFd.append("description", "Trying to upload HTML as PNG");
    badFd.append(
      "attachments",
      new File([new TextEncoder().encode("<html>bad</html>")], "fake.png", {
        type: "image/png",
      }),
    );
    const badRes = await worker.fetch(
      new Request("https://staging.adaptivesportsnearme.com/api/feedback", {
        method: "POST",
        body: badFd,
      }),
      env,
      ctx,
    );
    assert.equal(badRes.status, 422);

    // Accept valid multipart submission with PNG screenshot
    const okFd = new FormData();
    okFd.append("item_type", "bug");
    okFd.append("title", "Button overlaps on iPhone");
    okFd.append("description", "Sticky bar overlaps the save button on 390px screens.");
    okFd.append("component", "listings");
    okFd.append("severity", "high");
    okFd.append("email", "tester@example.org");
    okFd.append("page_url", "/organizations/11111111-2222-3333-4444-555555555555");
    okFd.append("attachments", new File([PNG_BYTES], "screen.png", { type: "image/png" }));
    okFd.append("attachment_descriptions", "Bottom bar overlap");

    const okRes = await worker.fetch(
      new Request("https://staging.adaptivesportsnearme.com/api/feedback", {
        method: "POST",
        body: okFd,
      }),
      env,
      ctx,
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.attachments, 1);
    assert.match(okJson.ticket_code, /^ASNM-[A-Z0-9]{6}$/);

    // Intake row and delivery claim were recorded in atl-intake
    const intakeRow = sqlite
      .prepare("SELECT id, kind, email, summary FROM intake WHERE kind = 'beta-feedback'")
      .get();
    assert.equal(intakeRow?.kind, "beta-feedback");
    assert.equal(intakeRow?.email, "tester@example.org");
    assert.match(intakeRow?.summary || "", new RegExp(`^\\[${okJson.ticket_code}\\]`));

    // Client-supplied sid is namespaced with beta-feedback: to avoid colliding with other intake rows
    const sidFd = new FormData();
    sidFd.append("item_type", "enhancement");
    sidFd.append("title", "Namespaced sid check");
    sidFd.append("description", "Verifying client sid prefixing in atl-intake.");
    sidFd.append("sid", "11111111-2222-3333-4444-555555555555");
    const sidRes = await worker.fetch(
      new Request("https://staging.adaptivesportsnearme.com/api/feedback", {
        method: "POST",
        body: sidFd,
      }),
      env,
      ctx,
    );
    assert.equal(sidRes.status, 200);
    const sidRow = sqlite
      .prepare("SELECT id FROM intake WHERE id = ?")
      .get("beta-feedback:11111111-2222-3333-4444-555555555555");
    assert.equal(sidRow?.id, "beta-feedback:11111111-2222-3333-4444-555555555555");

    // GET /api/feedback returns the ticket without email PII
    const listRes = await worker.fetch(
      new Request("https://staging.adaptivesportsnearme.com/api/feedback"),
      env,
      ctx,
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.items.length, 2);
    assert.equal(listJson.items.some((i) => i.ticket_code === okJson.ticket_code), true);
    assert.equal(JSON.stringify(listJson).includes("tester@example.org"), false);
    assert.equal(JSON.stringify(listJson).includes("Button overlaps on iPhone"), false);

    // Unauthenticated admin triage is rejected with 401
    const unauth = await worker.fetch(
      new Request(`https://staging.adaptivesportsnearme.com/api/admin-data/feedback/${okJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "complete" }),
      }),
      env,
      ctx,
    );
    assert.equal(unauth.status, 401);
  } finally {
    sqlite.close();
  }
});

test("emailFeedbackScreenshots builds a valid Resend request with object tags and base64 attachments", async () => {
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "re_test_123" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const env = {
      ENV_NAME: "production",
      MAIL_TRANSPORT: "resend",
      RESEND_API_KEY: "re_test_key",
      MAIL_FROM: "Adaptive Sports Near Me <hello@mail.adaptivesportsnearme.com>",
      MAIL_FROM_DOMAINS: "mail.adaptivesportsnearme.com",
    };
    const ok = await emailFeedbackScreenshots(
      env,
      { id: "fb-1", ticket_code: "ASNM-TEST" },
      {
        item_type: "bug",
        title: "Broken button",
        component: "search",
        severity: "high",
        environment: "production",
        release_version: APP_VERSION,
        description: "Tap does not submit on iOS Safari.",
        reported_by_email: "tester@example.org",
        reported_by_name: "Casey",
      },
      [
        {
          file_name: "screen.png",
          original_file_name: "screen.png",
          file_type: "image/png",
          description: "iOS screenshot",
          bytes: PNG_BYTES,
        },
      ],
    );
    assert.equal(ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.to[0], "hello@adapttolife.org");
    assert.equal(sent[0].body.attachments.length, 1);
    assert.equal(sent[0].body.attachments[0].filename, "screen.png");
    assert.equal(sent[0].body.attachments[0].content_type, "image/png");
    assert.ok(sent[0].body.attachments[0].content.length > 0);
    assert.deepEqual(
      sent[0].body.tags,
      [
        { name: "brand", value: "asnm" },
        { name: "kind", value: "beta-feedback-attachments" },
        { name: "env", value: "production" },
      ],
    );
    assert.match(sent[0].body.text, /\n\nTap does not submit on iOS Safari\.\n\nAttached screenshots:/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("parseFeedbackRequest rejects oversized Content-Length before reading body", async () => {
  const req = new Request("https://adaptivesportsnearme.com/api/feedback", {
    method: "POST",
    headers: {
      "content-type": "multipart/form-data; boundary=abc",
      "content-length": String(20 * 1024 * 1024),
    },
    body: "--abc--",
  });
  const parsed = await parseFeedbackRequest(req);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.status, 413);
});

test("createFeedbackItem retries cleanly on ticket_code UNIQUE collision", async () => {
  const { sqlite, db } = makeDb();
  try {
    const v1 = validateFeedbackInput({
      item_type: "bug",
      title: "First report",
      description: "First report body text.",
    });
    const v2 = validateFeedbackInput({
      item_type: "bug",
      title: "Second report",
      description: "Second report body text.",
    });
    const first = await createFeedbackItem(db, v1.value, [], {
      codeGenerator: () => "ASNM-DUP111",
    });
    assert.equal(first.ticket_code, "ASNM-DUP111");

    const codes = ["ASNM-DUP111", "ASNM-DUP111", "ASNM-UNIQ99"];
    let idx = 0;
    const second = await createFeedbackItem(db, v2.value, [], {
      codeGenerator: () => codes[idx++],
    });
    assert.equal(second.ticket_code, "ASNM-UNIQ99");
    assert.equal(idx, 3);
  } finally {
    sqlite.close();
  }
});

test("beta-form.js uses CSP-safe data URLs and sanitizes ?from= paths", () => {
  const src = readFileSync(new URL("../public/app/views/beta-form.js", import.meta.url), "utf8");
  assert.equal(src.includes("URL.createObjectURL"), false);
  assert.equal(src.includes("readAsDataURL"), true);
  assert.equal(src.includes("function safeLocalPath"), true);
});
