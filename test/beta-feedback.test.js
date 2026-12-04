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
  validateContext,
  derivePublicStatus,
  deriveTitle,
  getPublicFeedbackByCode,
  resolveBuildId,
  CONTEXT_MAX_BYTES,
} from "../src/feedback.js";
import {
  createBetaSession,
  serializeBetaCookie,
  touchBetaTesterLastSeen,
} from "../src/beta-access.js";
import { injectMeta } from "../src/pages.js";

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

    // Unpublished tickets never reach the public list
    assert.deepEqual(await listPublicFeedback(db), []);
    await updateFeedbackTriage(db, created.id, {
      is_public: true,
      public_title: "Map popups clip on small phones",
    });

    // Public list must never leak email, root_cause, assigned_to, resolution,
    // or unmoderated reporter free text (title, listing_name)
    const pub = await listPublicFeedback(db);
    assert.equal(pub.length, 1);
    assert.equal(pub[0].public_title, "Map popups clip on small phones");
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
    assert.equal(pubAfter[0].public_status, "shipped");
    assert.equal(pubAfter[0].fix_version, "0.9.1-beta");
    assert.equal("root_cause" in pubAfter[0], false);
  } finally {
    sqlite.close();
  }
});

test("Worker /api/feedback handles multipart screenshots, rejects disguised files, and serves /beta-form & /feedback (no redirect)", async () => {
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

    // /feedback is the community board's own page now (no redirect); /beta-form draws the same view.
    const board = await worker.fetch(new Request("https://staging.adaptivesportsnearme.com/feedback"), env, ctx);
    assert.equal(board.status, 200);
    assert.match(await board.text(), /Community feedback/);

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

    // GET /api/feedback lists only moderated (published) tickets, without email PII
    const emptyRes = await worker.fetch(
      new Request("https://staging.adaptivesportsnearme.com/api/feedback"),
      env,
      ctx,
    );
    assert.equal(emptyRes.status, 200);
    assert.deepEqual((await emptyRes.json()).items, []);
    await updateFeedbackTriage(db, okJson.id, { is_public: true, public_title: "Sticky bar overlap" });
    const listRes = await worker.fetch(
      new Request("https://staging.adaptivesportsnearme.com/api/feedback"),
      env,
      ctx,
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.items.length, 1);
    assert.equal(listJson.items[0].ticket_code, okJson.ticket_code);
    assert.equal(listJson.items[0].public_title, "Sticky bar overlap");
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

// ---- PR A: feedback & community schema --------------------------------------------

const OLD_BETA_TESTERS = `CREATE TABLE beta_testers (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  organization TEXT,
  phone TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("migration 0030 adds columns without a rebuild, backfills intent, and matches schema.sql", () => {
  const migrated = new DatabaseSync(":memory:");
  const fresh = new DatabaseSync(":memory:");
  try {
    migrated.exec(read("db/migrations/0029_beta_feedback.sql"));
    migrated.exec(OLD_BETA_TESTERS);
    const ins = migrated.prepare(
      `INSERT INTO feedback_items (id, ticket_code, item_type, title, description, created_at, updated_at)
       VALUES (?, ?, ?, 't', 'd', 'x', 'x')`,
    );
    ins.run("b1", "ASNM-BUG111", "bug");
    ins.run("e1", "ASNM-ENH111", "enhancement");
    migrated.exec(read("db/migrations/0030_feedback_community.sql"));

    const intentOf = (id) =>
      migrated.prepare("SELECT intent, is_public, vote_count, reporter_kind FROM feedback_items WHERE id = ?").get(id);
    assert.deepEqual({ ...intentOf("b1") }, { intent: "bug", is_public: 0, vote_count: 0, reporter_kind: "tester" });
    assert.equal(intentOf("e1").intent, "suggestion");

    fresh.exec(read("db/schema.sql"));
    const cols = (db, table) =>
      db.prepare(`PRAGMA table_info(${table})`).all()
        .map((c) => `${c.name}|${c.type}|${c.notnull}|${c.dflt_value}|${c.pk}`)
        .sort();
    for (const table of ["feedback_items", "beta_testers", "feedback_votes", "feedback_watchers"]) {
      assert.deepEqual(cols(migrated, table), cols(fresh, table), `${table} matches schema.sql`);
    }
    const idx = (db) =>
      db.prepare("SELECT sql FROM sqlite_master WHERE name = 'feedback_items_public_idx'").get()?.sql.replace(/\s+/g, " ");
    assert.ok(idx(migrated));
    assert.equal(idx(migrated), idx(fresh));
    // item_type CHECK is untouched (no table rebuild)
    assert.throws(() => ins.run("x1", "ASNM-BAD111", "feature"));
  } finally {
    migrated.close();
    fresh.close();
  }
});

test("intent maps to item_type, source is allowlisted, and title is optional", () => {
  const feature = validateFeedbackInput({ intent: "feature", description: "Let me filter by indoor courts. It would help a lot." });
  assert.equal(feature.ok, true);
  assert.equal(feature.value.intent, "feature");
  assert.equal(feature.value.item_type, "enhancement");
  assert.equal(feature.value.severity, "low");
  assert.equal(feature.value.title, "Let me filter by indoor courts.");
  assert.equal(feature.value.source, "form");

  const suggestion = validateFeedbackInput({ intent: "suggestion", title: "Bigger map", description: "Make the map larger.", source: "map" });
  assert.equal(suggestion.value.item_type, "enhancement");
  assert.equal(suggestion.value.source, "map");

  const bug = validateFeedbackInput({ intent: "bug", item_type: "enhancement", title: "Crash", description: "It crashed on save.", severity: "high", source: "zero-results" });
  assert.equal(bug.value.item_type, "bug");
  assert.equal(bug.value.severity, "high");
  assert.equal(bug.value.source, "zero-results");

  assert.equal(validateFeedbackInput({ item_type: "enhancement", title: "Abc", description: "Something nice." }).value.intent, "suggestion");
  assert.equal(validateFeedbackInput({ item_type: "bug", title: "Abc", description: "Something broke." }).value.intent, "bug");
  assert.equal(validateFeedbackInput({ intent: "praise", description: "Nice site overall." }).status, 422);
  assert.equal(validateFeedbackInput({ title: "Abc", description: "Something broke.", source: "asnm-beta-form" }).value.source, "form");
  assert.equal(validateFeedbackInput({ description: "abc" }).ok, false);

  // Two-field minimum: intent + description; first line, whitespace collapsed, capped at 100
  assert.equal(deriveTitle("  The   search box\nignores   my zip  "), "The search box");
  const long = deriveTitle("word ".repeat(60));
  assert.ok(long.length <= 100);
  assert.ok(long.endsWith("…"));
});

test("session email lock: a verified session email cannot be spoofed by fields.email", () => {
  const locked = validateFeedbackInput(
    { title: "Abc", description: "Something broke.", email: "someone-else@example.com" },
    { sessionEmail: "tester@example.org", reporterKind: "tester", buildId: "build-1" },
  );
  assert.equal(locked.ok, true);
  assert.equal(locked.value.reported_by_email, "tester@example.org");
  assert.equal(locked.value.reporter_kind, "tester");
  assert.equal(locked.value.build_id, "build-1");

  const anon = validateFeedbackInput({ title: "Abc", description: "Something broke.", email: "me@example.com" });
  assert.equal(anon.value.reported_by_email, "me@example.com");
  assert.equal(anon.value.reporter_kind, "public");
  assert.equal(validateFeedbackInput({ title: "Abc", description: "Something." }, { reporterKind: "root" }).value.reporter_kind, "public");
});

test("validateContext allowlists keys, scrubs PII, strips disability filters, and caps at 8 KB", () => {
  assert.equal(validateContext(""), null);
  assert.equal(validateContext("{not json"), null);
  assert.equal(validateContext([1, 2]), null);
  assert.equal(validateContext({ evil: 1, ua: "Mozilla/5.0" }), null);

  const out = JSON.parse(
    validateContext(
      JSON.stringify({
        v: 1,
        ua: "Mozilla/5.0 (iPhone)",
        tz: "America/Chicago",
        route: {
          path: "/search?q=private",
          view: "search",
          tpl: "/programs/:id",
          query: {
            q: "call me 312-555-1234 or jo@example.com near 60614",
            who: "wheelchair-user",
            disability: "amputee",
            audience: "veterans",
            email: "x@example.com",
            sport: "pickleball",
          },
          extra: "drop me",
        },
        listing: { id: "11111111-2222-3333-4444-555555555555", name: "Great Lakes", owner: "x" },
        device: { vw: 390, vh: 844, dpr: 3, scheme: "dark", reducedMotion: true, lang: "en-US", ua: "raw", timezone: "America/Chicago", online: true },
        crumbs: [
          ...Array.from({ length: 14 }, (_, i) => ({ t: i, k: "nav", v: `/page/${i}` })),
          { t: 99, k: "filter:who", v: "blind" },
          { t: 100, k: "filter", v: "who=deaf" },
        ],
        errors: [{ t: 1, msg: "Failed for ann@example.com", src: "https://adaptivesportsnearme.com/app/a.js?v=1", line: 3, col: 9, stack: "x" }],
        api: [
          { t: 1, path: "/api/listings?zip=60614", status: 500, ms: 120 },
          { t: 2, path: "https://evil.example/api/x", status: 200, ms: 1 },
        ],
      }),
    ),
  );
  assert.deepEqual(Object.keys(out).sort(), ["api", "crumbs", "device", "errors", "listing", "route", "v"]);
  assert.equal(out.route.path, "/search");
  assert.equal("extra" in out.route, false);
  assert.deepEqual(Object.keys(out.route.query).sort(), ["q", "sport"]);
  assert.ok(out.route.query.q.length <= 60);
  assert.doesNotMatch(out.route.query.q, /312|555|1234|example\.com|60614/);
  assert.match(out.route.query.q, /\b606\b/);
  assert.deepEqual(out.listing, { id: "11111111-2222-3333-4444-555555555555", name: "Great Lakes" });
  assert.equal("ua" in out.device, false);
  assert.equal("timezone" in out.device, false);
  assert.equal(out.device.vw, 390);
  assert.equal(out.crumbs.length, 10);
  assert.deepEqual(out.crumbs.slice(-2).map((c) => c.v), ["changed", "changed"]);
  const serialized = JSON.stringify(out);
  for (const leak of ["blind", "deaf", "wheelchair-user", "amputee", "veterans", "ann@example.com", "Mozilla", "Chicago"]) {
    assert.equal(serialized.includes(leak), false, leak);
  }
  assert.equal(out.errors[0].msg, "Failed for [email]");
  assert.equal(out.errors[0].src, "https://adaptivesportsnearme.com/app/a.js");
  assert.equal("stack" in out.errors[0], false);
  assert.deepEqual(out.api, [{ t: 1, path: "/api/listings", status: 500, ms: 120 }]);

  // 8 KB cap: oversized but valid context sheds entries instead of failing
  const big = validateContext({
    v: 1,
    crumbs: Array.from({ length: 10 }, (_, i) => ({ t: i, k: "k".repeat(40), v: "v".repeat(80) })),
    errors: Array.from({ length: 5 }, (_, i) => ({ t: i, msg: "m".repeat(400), src: `/app/${"s".repeat(300)}.js` })),
  });
  assert.ok(new TextEncoder().encode(big).length <= CONTEXT_MAX_BYTES);
  assert.ok(validateContext("x".repeat(70 * 1024)) === null);
});

test("derivePublicStatus maps internal triage states to public ones", () => {
  assert.equal(derivePublicStatus("new"), "submitted");
  assert.equal(derivePublicStatus("open", null), "under_review");
  assert.equal(derivePublicStatus("open", "2026-12-02T00:00:00Z"), "planned");
  assert.equal(derivePublicStatus("in_progress"), "in_progress");
  assert.equal(derivePublicStatus("complete"), "shipped");
  assert.equal(derivePublicStatus("closed"), "closed");
  assert.equal(derivePublicStatus("wont_fix"), "wont_fix");
});

test("moderated public list, ticket lookup, and publish/planned triage validation", async () => {
  const { sqlite, db } = makeDb();
  try {
    const mk = async (fields) =>
      createFeedbackItem(db, validateFeedbackInput(fields, { reporterKind: "tester", buildId: "b-9" }).value);
    const a = await mk({ intent: "feature", title: "Secret raw title A", description: "Raw description A with a@b.co.", listing_name: "Private Org", context: { v: 1, route: { path: "/map" } } });
    const b = await mk({ intent: "bug", title: "Secret raw title B", description: "Raw description B." });

    const row = sqlite.prepare("SELECT intent, source, context_json, reporter_kind, build_id FROM feedback_items WHERE id = ?").get(a.id);
    assert.deepEqual({ ...row }, { intent: "feature", source: "form", context_json: '{"v":1,"route":{"path":"/map"}}', reporter_kind: "tester", build_id: "b-9" });

    // Publishing requires a public title
    await assert.rejects(updateFeedbackTriage(db, a.id, { is_public: true }), (err) => err.status === 422 && err.code === "public-title-required");
    assert.equal(sqlite.prepare("SELECT is_public FROM feedback_items WHERE id = ?").get(a.id).is_public, 0);

    const pubA = await updateFeedbackTriage(db, a.ticket_code, {
      status: "open",
      planned: true,
      is_public: true,
      public_title: "Filter by indoor courts",
      public_note: "Planned for the next release.",
    });
    assert.equal(pubA.is_public, 1);
    assert.ok(pubA.planned_at);
    const plannedAt = pubA.planned_at;
    // planned: true again keeps the original timestamp
    assert.equal((await updateFeedbackTriage(db, a.id, { planned: true })).planned_at, plannedAt);
    // Clearing the title of a published item is rejected
    await assert.rejects(updateFeedbackTriage(db, a.id, { public_title: "" }), (err) => err.status === 422);

    const list = await listPublicFeedback(db);
    assert.equal(list.length, 1);
    assert.deepEqual(Object.keys(list[0]).sort(), [
      "attachment_count", "component", "created_at", "fix_version", "intent", "item_type", "planned_at",
      "public_note", "public_status", "public_title", "resolved_at", "status", "ticket_code", "updated_at", "vote_count",
    ]);
    assert.equal(list[0].public_title, "Filter by indoor courts");
    assert.equal(list[0].public_status, "planned");
    const listJson = JSON.stringify(list);
    for (const leak of ["Secret raw title", "Raw description", "Private Org", "a@b.co", "context_json", "/map"]) {
      assert.equal(listJson.includes(leak), false, leak);
    }
    assert.equal((await listPublicFeedback(db, { intent: "bug" })).length, 0);
    assert.equal((await listPublicFeedback(db, { intent: "feature" })).length, 1);

    // Lookup: public item carries moderated text; private item never carries any text
    const pubLookup = await getPublicFeedbackByCode(db, a.ticket_code.toLowerCase());
    assert.equal(pubLookup.is_public, 1);
    assert.equal(pubLookup.public_title, "Filter by indoor courts");
    assert.equal(pubLookup.vote_count, 0);
    const privLookup = await getPublicFeedbackByCode(db, b.ticket_code.replace("ASNM-", ""));
    assert.equal(privLookup.ticket_code, b.ticket_code);
    assert.equal(privLookup.is_public, 0);
    assert.equal(privLookup.public_status, "submitted");
    for (const key of ["public_title", "public_note", "vote_count", "title", "description", "reported_by_email", "context_json"]) {
      assert.equal(key in privLookup, false, key);
    }
    assert.equal(await getPublicFeedbackByCode(db, "ASNM-NOPE99"), null);
    assert.equal(await getPublicFeedbackByCode(db, "'; DROP TABLE x"), null);

    // planned: false clears planned_at; unpublish hides it again
    const unplanned = await updateFeedbackTriage(db, a.id, { planned: false, is_public: false });
    assert.equal(unplanned.planned_at, null);
    assert.deepEqual(await listPublicFeedback(db), []);
  } finally {
    sqlite.close();
  }
});

test("feedback code degrades cleanly on a database without migration 0030", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(read("db/migrations/0029_beta_feedback.sql"));
  sqlite.exec(OLD_BETA_TESTERS);
  sqlite.prepare("INSERT INTO beta_testers (email, created_at, updated_at) VALUES ('old@example.org', 'x', 'x')").run();
  const db = {
    prepare(sql) {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async first() { return sqlite.prepare(sql).get(...values) || null; },
        async all() { return { results: sqlite.prepare(sql).all(...values) }; },
        async run() { const i = sqlite.prepare(sql).run(...values); return { meta: { changes: Number(i.changes) } }; },
      };
    },
    async batch(stmts) { for (const s of stmts) await s.run(); },
  };
  try {
    const created = await createFeedbackItem(db, validateFeedbackInput({ intent: "feature", description: "Old database still saves." }).value);
    assert.match(created.ticket_code, /^ASNM-/);
    assert.deepEqual(await listPublicFeedback(db), []);
    const lookup = await getPublicFeedbackByCode(db, created.ticket_code);
    assert.equal(lookup.intent, "suggestion");
    assert.equal(lookup.is_public, 0);
    assert.equal(await touchBetaTesterLastSeen(db, "old@example.org"), false);
  } finally {
    sqlite.close();
  }
});

test("touchBetaTesterLastSeen writes at most once per UTC day", async () => {
  const { sqlite, db } = makeDb();
  try {
    sqlite.prepare("INSERT INTO beta_testers (email, enabled, created_at, updated_at) VALUES ('t@example.org', 1, 'x', 'x')").run();
    const writes = () => sqlite.prepare("SELECT last_seen_at FROM beta_testers WHERE email = 't@example.org'").get().last_seen_at;
    assert.equal(await touchBetaTesterLastSeen(db, "T@example.org", new Date("2026-12-02T10:00:00Z")), true);
    assert.equal(writes(), "2026-12-02T10:00:00.000Z");
    assert.equal(await touchBetaTesterLastSeen(db, "t@example.org", new Date("2026-12-02T23:00:00Z")), false);
    assert.equal(writes(), "2026-12-02T10:00:00.000Z");
    // A second isolate (no memo) still does not rewrite the same day
    const { db: other } = { db: { ...db, prepare: db.prepare.bind(db), batch: db.batch } };
    assert.equal(await touchBetaTesterLastSeen(other, "t@example.org", new Date("2026-12-02T23:30:00Z")), false);
    assert.equal(await touchBetaTesterLastSeen(db, "t@example.org", new Date("2026-12-03T00:01:00Z")), true);
    assert.equal(writes(), "2026-12-03T00:01:00.000Z");
    assert.equal(await touchBetaTesterLastSeen(db, "not-an-email"), false);
  } finally {
    sqlite.close();
  }
});

test("build id resolves from version metadata and is exposed on /api/config and in page meta", () => {
  assert.equal(resolveBuildId({ CF_VERSION_METADATA: { id: "v-1", tag: "build-7" } }), "build-7");
  assert.equal(resolveBuildId({ CF_VERSION_METADATA: { id: "v-1", tag: "" } }), "v-1");
  assert.equal(resolveBuildId({}), APP_VERSION);
  assert.equal(resolveBuildId(undefined), APP_VERSION);
  const html = injectMeta(
    "<html><head><title>x</title><!--asnm:meta--><!--/asnm:meta--></head></html>",
    { title: "T" },
    { url: new URL("https://adaptivesportsnearme.com/"), production: true, build: 'b"1' },
  );
  assert.match(html, /<meta name="asnm-build" content="b&quot;1">/);
});

test("Worker stamps build_id + reporter_kind, locks the session email, touches last_seen, and serves GET /api/feedback/:code", async () => {
  const { sqlite, db } = makeDb();
  const waits = [];
  const ctx = { waitUntil(p) { waits.push(p); } };
  const env = {
    ENV_NAME: "staging",
    PRELAUNCH: "true",
    BETA_AUTH_SIGNING_KEY: "beta-secret",
    CF_VERSION_METADATA: { id: "ver-123", tag: "build-abc" },
    DB: db,
    INTAKE: db,
    ASSETS: { async fetch() { return new Response("<html><head><title>t</title></head></html>"); } },
  };
  const origin = "https://staging.adaptivesportsnearme.com";
  try {
    sqlite.prepare("INSERT INTO beta_testers (email, enabled, created_at, updated_at) VALUES ('tester@example.org', 1, 'x', 'x')").run();
    const session = await createBetaSession(db, "tester@example.org", "beta-secret");
    const cookie = serializeBetaCookie(session.id, session.signature).split(";")[0];

    // Gate blocks anonymous API calls, including the ticket lookup
    const anon = await worker.fetch(new Request(`${origin}/api/feedback/ASNM-ABCDEF`), env, ctx);
    assert.equal(anon.status, 401);

    const cfg = await (await worker.fetch(new Request(`${origin}/api/config`, { headers: { Cookie: cookie } }), env, ctx)).json();
    assert.equal(cfg.build, "build-abc");
    assert.equal(cfg.version, APP_VERSION);

    const res = await worker.fetch(
      new Request(`${origin}/api/feedback`, {
        method: "POST",
        headers: { Cookie: cookie, "content-type": "application/json" },
        body: JSON.stringify({
          intent: "feature",
          description: "Please add a filter for indoor courts. Thanks!",
          email: "spoof@example.com",
          source: "popup",
          context: { v: 1, route: { path: "/search", query: { who: "blind", q: "pickleball" } } },
        }),
      }),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    const out = await res.json();
    await Promise.allSettled(waits);

    const row = sqlite.prepare("SELECT * FROM feedback_items WHERE id = ?").get(out.id);
    assert.equal(row.reported_by_email, "tester@example.org");
    assert.equal(row.reporter_kind, "tester");
    assert.equal(row.build_id, "build-abc");
    assert.equal(row.intent, "feature");
    assert.equal(row.item_type, "enhancement");
    assert.equal(row.source, "popup");
    assert.equal(row.title, "Please add a filter for indoor courts.");
    assert.equal(row.context_json.includes("blind"), false);
    assert.equal(JSON.parse(row.context_json).route.query.q, "pickleball");

    // context_json never reaches atl-intake
    const intake = sqlite.prepare("SELECT payload, source, email FROM intake WHERE kind = 'beta-feedback'").get();
    assert.equal(intake.email, "tester@example.org");
    assert.equal(intake.source, "asnm-beta-popup");
    assert.equal(intake.payload.includes("context"), false);
    assert.equal(intake.payload.includes("/search"), false);

    // The gate stamped last_seen_at via ctx.waitUntil
    assert.ok(sqlite.prepare("SELECT last_seen_at FROM beta_testers WHERE email = 'tester@example.org'").get().last_seen_at);

    const lookup = await worker.fetch(new Request(`${origin}/api/feedback/${out.ticket_code.toLowerCase()}`, { headers: { Cookie: cookie } }), env, ctx);
    assert.equal(lookup.status, 200);
    const lj = await lookup.json();
    assert.equal(lj.item.ticket_code, out.ticket_code);
    assert.equal(lj.item.public_status, "submitted");
    assert.equal(lj.item.is_public, 0);
    assert.equal(JSON.stringify(lj).includes("indoor"), false);
    assert.equal(JSON.stringify(lj).includes("tester@example.org"), false);

    const missing = await worker.fetch(new Request(`${origin}/api/feedback/ASNM-ZZZZ99`, { headers: { Cookie: cookie } }), env, ctx);
    assert.equal(missing.status, 404);
    const post = await worker.fetch(new Request(`${origin}/api/feedback/${out.ticket_code}`, { method: "POST", headers: { Cookie: cookie } }), env, ctx);
    assert.equal(post.status, 405);

    // Without any session and without the gate, reports are public
    const pubEnv = { ...env, PRELAUNCH: "false" };
    const pubRes = await worker.fetch(
      new Request(`${origin}/api/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "bug", description: "Map pins do not open on tap." }),
      }),
      pubEnv,
      ctx,
    );
    const pubOut = await pubRes.json();
    assert.equal(sqlite.prepare("SELECT reporter_kind FROM feedback_items WHERE id = ?").get(pubOut.id).reporter_kind, "public");
  } finally {
    sqlite.close();
  }
});
