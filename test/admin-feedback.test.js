// /admin/feedback (PR C): the team's triage view for pop-up and /beta-form reports.
// Server: admin list filters, counts, detail by ticket code, publish moderation (a public title is
// required), the planned toggle and ClickUp task ids. Client: the admin view's filters, badges,
// context viewer, triage form and the /admin home card, run on a do-nothing page (the same
// harness as test/check-up.test.js).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import {
  adminFeedbackCounts,
  adminFeedbackFilters,
  clickupTaskUrl,
  createFeedbackItem,
  getAdminFeedback,
  listAdminFeedback,
  listPublicFeedback,
  normalizeClickupTaskId,
  updateFeedbackTriage,
  validateFeedbackInput,
} from "../src/feedback.js";
import { createAdminSession, serializeAdminCookie } from "../src/admin-access.js";
import { matchPage, preloadHints } from "../src/pages.js";

const ROOT = new URL("../", import.meta.url);
const file = (p) => new URL(p, ROOT);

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

const CONTEXT = JSON.stringify({
  v: 1,
  route: { path: "/search", view: "near", query: { q: "pickleball" } },
  device: { vw: 390, vh: 844, dpr: 3, scheme: "dark", online: true },
  crumbs: [
    { t: 1764680000000, k: "nav", v: "/search" },
    { t: 1764680005000, k: "filter", v: "sport=pickleball" },
  ],
  errors: [{ t: 1764680006000, msg: "TypeError: x is undefined", src: "/app/app.js", line: 12, col: 4 }],
  api: [{ t: 1764680007000, path: "/api/listings", status: 500, ms: 812 }],
});

async function seed(db) {
  const make = async (fields, extra = {}, files = []) => {
    const v = validateFeedbackInput(fields);
    assert.equal(v.ok, true, JSON.stringify(v));
    return createFeedbackItem(db, { ...v.value, ...extra }, files);
  };
  const bug = await make(
    {
      intent: "bug",
      description: "Map pins do not open on tap.",
      email: "tester@example.com",
      name: "Beta Tester",
      severity: "high",
    },
    { reporter_kind: "tester", source: "map", context_json: CONTEXT, build_id: "build-abc" },
    [
      {
        original_file_name: "pin.png",
        file_name: "pin.png",
        file_type: "image/png",
        file_size_bytes: 2048,
        file_hash: "h1",
      },
    ],
  );
  const feature = await make(
    { intent: "feature", description: "Please add indoor courts as a filter." },
    { reporter_kind: "public", source: "popup" },
  );
  const suggestion = await make(
    { intent: "suggestion", description: "The footer could be shorter." },
    { reporter_kind: "admin", source: "form" },
  );
  return { bug, feature, suggestion };
}

test("admin list filters by intent, status, reporter kind and published, with attachments and counts", async () => {
  const { sqlite, db } = makeDb();
  try {
    const { bug, feature, suggestion } = await seed(db);
    const all = await listAdminFeedback(db);
    assert.equal(all.length, 3);

    const bugs = await listAdminFeedback(db, { intent: "bug" });
    assert.deepEqual(bugs.map((i) => i.id), [bug.id]);
    // Admin-only fields are there: reporter email, context, build, source, attachment metadata.
    assert.equal(bugs[0].reported_by_email, "tester@example.com");
    assert.equal(bugs[0].context_json, CONTEXT);
    assert.equal(bugs[0].build_id, "build-abc");
    assert.equal(bugs[0].source, "map");
    assert.equal(bugs[0].reporter_kind, "tester");
    assert.equal(bugs[0].attachment_count, 1);
    assert.equal(bugs[0].attachments.length, 1);
    assert.equal(bugs[0].attachments[0].original_file_name, "pin.png");
    assert.equal(bugs[0].attachments[0].file_size_bytes, 2048);
    assert.equal("bytes" in bugs[0].attachments[0], false);
    for (const key of ["is_public", "public_title", "public_note", "planned_at", "vote_count", "clickup_task_id"])
      assert.ok(key in bugs[0], key);

    assert.deepEqual((await listAdminFeedback(db, { reporter_kind: "public" })).map((i) => i.id), [feature.id]);
    assert.deepEqual((await listAdminFeedback(db, { reporter_kind: "admin" })).map((i) => i.id), [suggestion.id]);
    // The page's own words work too (audience, visibility).
    assert.deepEqual((await listAdminFeedback(db, { audience: "tester" })).map((i) => i.id), [bug.id]);

    await updateFeedbackTriage(db, feature.id, { status: "open", is_public: true, public_title: "Indoor court filter" });
    assert.deepEqual((await listAdminFeedback(db, { status: "open" })).map((i) => i.id), [feature.id]);
    assert.deepEqual((await listAdminFeedback(db, { published: "1" })).map((i) => i.id), [feature.id]);
    assert.deepEqual((await listAdminFeedback(db, { visibility: "published" })).map((i) => i.id), [feature.id]);
    assert.equal((await listAdminFeedback(db, { published: "0" })).length, 2);
    assert.equal((await listAdminFeedback(db, { intent: "feature", status: "new" })).length, 0);

    // Unknown filter values mean "all", never a SQL fragment.
    assert.deepEqual(adminFeedbackFilters({ intent: "x' OR 1=1", status: "nope", published: "maybe" }), {
      intent: "",
      status: "",
      reporter_kind: "",
      published: "",
    });
    assert.equal((await listAdminFeedback(db, { intent: "x' OR 1=1" })).length, 3);

    const counts = await adminFeedbackCounts(db);
    assert.equal(counts.total, 3);
    assert.equal(counts.new, 2);
    assert.equal(counts.open, 1);
    assert.equal(counts.published, 1);
    assert.equal(counts.wont_fix, 0);

    const byCode = await getAdminFeedback(db, bug.ticket_code.toLowerCase());
    assert.equal(byCode.id, bug.id);
    assert.equal(byCode.attachments.length, 1);
    assert.equal(await getAdminFeedback(db, "ASNM-ZZZZZZ"), null);
  } finally {
    sqlite.close();
  }
});

test("publish needs a public title, unpublish keeps it, planned sets and clears, ClickUp ids persist", async () => {
  const { sqlite, db } = makeDb();
  try {
    const { bug } = await seed(db);

    await assert.rejects(
      updateFeedbackTriage(db, bug.id, { is_public: true }),
      (err) => err.status === 422 && err.code === "public-title-required",
    );
    await assert.rejects(
      updateFeedbackTriage(db, bug.id, { is_public: true, public_title: "   " }),
      (err) => err.code === "public-title-required",
    );
    assert.equal(Number(sqlite.prepare("SELECT is_public FROM feedback_items WHERE id = ?").get(bug.id).is_public), 0);

    const pub = await updateFeedbackTriage(db, bug.id, {
      is_public: true,
      public_title: "Map pins  do not open",
      public_note: "We found it and are fixing it.",
    });
    assert.equal(pub.is_public, 1);
    assert.equal(pub.public_title, "Map pins do not open");
    assert.equal(pub.attachments.length, 1, "the PATCH answer is the full admin item");
    assert.equal((await listPublicFeedback(db))[0].public_note, "We found it and are fixing it.");

    // Clearing the title while still published is refused.
    await assert.rejects(updateFeedbackTriage(db, bug.id, { public_title: "" }), (err) => err.code === "public-title-required");

    const unpub = await updateFeedbackTriage(db, bug.id, { is_public: false });
    assert.equal(unpub.is_public, 0);
    assert.equal(unpub.public_title, "Map pins do not open");
    assert.deepEqual(await listPublicFeedback(db), []);

    const planned = await updateFeedbackTriage(db, bug.id, { status: "open", planned: true });
    assert.ok(planned.planned_at);
    assert.equal(planned.public_status, "planned");
    const again = await updateFeedbackTriage(db, bug.id, { planned: true });
    assert.equal(again.planned_at, planned.planned_at, "planning twice keeps the first date");
    assert.equal((await updateFeedbackTriage(db, bug.id, { planned: false })).planned_at, null);

    const cu = await updateFeedbackTriage(db, bug.id, { clickup_task_id: "86b2x7k" });
    assert.equal(cu.clickup_task_id, "86b2x7k");
    assert.equal(cu.clickup_url, "https://app.clickup.com/t/86b2x7k");
    assert.equal((await getAdminFeedback(db, bug.id)).clickup_task_id, "86b2x7k");
    const fromLink = await updateFeedbackTriage(db, bug.id, { clickup_task_id: "https://app.clickup.com/t/9011/ASNM-42" });
    assert.equal(fromLink.clickup_task_id, "ASNM-42");
    await assert.rejects(
      updateFeedbackTriage(db, bug.id, { clickup_task_id: "javascript:alert(1)" }),
      (err) => err.status === 422 && err.code === "clickup-invalid",
    );
    assert.equal((await updateFeedbackTriage(db, bug.id, { clickup_task_id: "" })).clickup_task_id, null);

    const full = await updateFeedbackTriage(db, bug.id, {
      status: "complete",
      severity: "low",
      fix_version: "0.9.2-beta",
      root_cause: "Tap target under the cluster layer",
      resolution: "Raised the pin layer",
    });
    assert.equal(full.status, "complete");
    assert.equal(full.severity, "low");
    assert.ok(full.resolved_at);
    assert.equal(full.root_cause, "Tap target under the cluster layer");

    // A patch with nothing to change answers with the full item.
    const same = await updateFeedbackTriage(db, bug.id, {});
    assert.equal(same.ticket_code, bug.ticket_code);
    assert.ok(Array.isArray(same.attachments));
  } finally {
    sqlite.close();
  }
});

test("ClickUp ids normalize from ids and app.clickup.com links only", () => {
  assert.equal(normalizeClickupTaskId("86b2x7k"), "86b2x7k");
  assert.equal(normalizeClickupTaskId("#86b2x7k"), "86b2x7k");
  assert.equal(normalizeClickupTaskId("https://app.clickup.com/t/86b2x7k"), "86b2x7k");
  assert.equal(normalizeClickupTaskId("https://app.clickup.com/t/9011/ASNM-42?x=1"), "ASNM-42");
  assert.equal(normalizeClickupTaskId("https://evil.example/t/86b2x7k"), null);
  assert.equal(normalizeClickupTaskId("a b"), null);
  assert.equal(normalizeClickupTaskId("<script>"), null);
  assert.equal(clickupTaskUrl(null), null);
});

test("Worker /api/admin-data/feedback: admin only, filters, summary, detail and 422 codes", async () => {
  const { sqlite, db } = makeDb();
  const env = {
    ENV_NAME: "staging",
    PRELAUNCH: "false",
    ADMIN_AUTH_SIGNING_KEY: "admin-key",
    DB: db,
    INTAKE: db,
  };
  const ctx = { waitUntil() {} };
  const origin = "https://staging-adaptivesportsnearme.adapt-to-life.workers.dev";
  const call = (path, init = {}) => worker.fetch(new Request(origin + path, init), env, ctx);
  try {
    const { bug, feature } = await seed(db);
    assert.equal((await call("/api/admin-data/feedback")).status, 401);

    const session = await createAdminSession(db, "staff@adaptivesportsnearme.com", "admin-key");
    const Cookie = serializeAdminCookie(session.id, session.signature).split(";")[0];
    const get = async (path) => {
      const res = await call(path, { headers: { Cookie } });
      return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
    };

    const list = await get("/api/admin-data/feedback");
    assert.equal(list.status, 200);
    assert.equal(list.cache, "private, no-store");
    assert.equal(list.body.items.length, 3);
    assert.equal(list.body.counts.total, 3);

    assert.deepEqual((await get("/api/admin-data/feedback?intent=bug")).body.items.map((i) => i.id), [bug.id]);
    assert.deepEqual((await get("/api/admin-data/feedback?reporter_kind=public")).body.items.map((i) => i.id), [feature.id]);
    assert.equal((await get("/api/admin-data/feedback?published=1")).body.items.length, 0);
    assert.equal((await get("/api/admin-data/feedback?status=new&intent=suggestion")).body.items.length, 1);

    const summary = await get("/api/admin-data/feedback?summary=1");
    assert.deepEqual(Object.keys(summary.body).sort(), ["counts", "ok"]);
    assert.equal(summary.body.counts.new, 3);

    const detail = await get(`/api/admin-data/feedback/${bug.ticket_code}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.item.id, bug.id);
    assert.equal(detail.body.item.attachments.length, 1);
    assert.equal((await get("/api/admin-data/feedback/ASNM-ZZZZZZ")).status, 404);

    const patch = (id, body) =>
      call(`/api/admin-data/feedback/${id}`, {
        method: "PATCH",
        headers: { Cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const noTitle = await patch(bug.id, { is_public: true });
    assert.equal(noTitle.status, 422);
    assert.equal((await noTitle.json()).code, "public-title-required");

    const badClickup = await patch(bug.id, { clickup_task_id: "not a task" });
    assert.equal(badClickup.status, 422);
    assert.equal((await badClickup.json()).code, "clickup-invalid");

    const ok = await patch(bug.id, {
      status: "in_progress",
      severity: "critical",
      planned: true,
      is_public: true,
      public_title: "Map pins do not open",
      public_note: "Working on it.",
      fix_version: "0.9.2-beta",
      clickup_task_id: "86b2x7k",
      root_cause: "",
      resolution: "",
    });
    assert.equal(ok.status, 200);
    const item = (await ok.json()).item;
    assert.equal(item.status, "in_progress");
    assert.equal(item.is_public, 1);
    assert.ok(item.planned_at);
    assert.equal(item.clickup_url, "https://app.clickup.com/t/86b2x7k");
    assert.equal((await get("/api/admin-data/feedback?published=1")).body.items.length, 1);
    assert.equal((await get("/api/admin-data/feedback?summary=1")).body.counts.in_progress, 1);
  } finally {
    sqlite.close();
  }
});

test("/admin/feedback and /admin/feedback/:code are admin pages (noindex) that load the admin view", () => {
  for (const path of ["/admin/feedback", "/admin/feedback/ASNM-ABC123", "/admin/feedback/9c6141d8-5d5d-472d-a0ca-a0a1de7651f6"]) {
    const hit = matchPage(path);
    assert.ok(hit, path);
    assert.equal(hit.build(hit.m).noindex, true, path);
    assert.ok(preloadHints(path).some((t) => t.includes("/app/views/admin.js")), path);
  }
  assert.equal(matchPage("/admin/feedback/<x>"), null);
  const router = readFileSync(file("public/app/app.js"), "utf8");
  assert.match(router, /\["\/admin\/:kind", "admin"\]/);
  assert.match(router, /\["\/admin\/:kind\/:id", "admin"\]/);
});

/* ---------- the admin view, on a page that accepts anything and draws nothing ---------- */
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
async function loadAdmin() {
  const g = globalThis;
  if (g.__admin) return g.__admin;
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
  };
  g.fetch = async (url) => {
    const u = String(url);
    const hit = g.__routes[u];
    const body = hit === undefined ? { items: [] } : hit;
    return { ok: !(body && body.__status >= 400), status: body?.__status || 200, json: async () => body };
  };
  await import(file("public/listing-art.js"));
  await import(file("public/app/core.js"));
  await import(file("public/app/app.js"));
  g.__admin = await import(file("public/app/views/admin.js"));
  return g.__admin;
}

const ITEM = {
  id: "9c6141d8-5d5d-472d-a0ca-a0a1de7651f6",
  ticket_code: "ASNM-ABC123",
  intent: "bug",
  item_type: "bug",
  status: "new",
  severity: "high",
  reporter_kind: "tester",
  source: "zero-results",
  build_id: "build-abc",
  title: "Search <b>breaks</b>",
  description: "Nothing shows for pickleball.\nSecond line.",
  reproduction_steps: "Search pickleball",
  expected_result: "Results",
  actual_result: "Nothing",
  video_url: "javascript:alert(1)",
  reported_by_name: "Beta Tester",
  reported_by_email: "tester@example.com",
  listing_id: "great-lakes",
  listing_name: "Great Lakes Adaptive",
  attachment_count: 1,
  attachments: [{ original_file_name: "a.png", file_type: "image/png", file_size_bytes: 2048, uploaded_at: "2026-12-01T10:00:00Z" }],
  context_json: CONTEXT,
  is_public: 0,
  public_title: null,
  public_note: null,
  planned_at: null,
  vote_count: 0,
  clickup_task_id: "86b2x7k",
  clickup_url: "https://app.clickup.com/t/86b2x7k",
  created_at: "2026-12-01T10:00:00Z",
  updated_at: "2026-12-01T11:00:00Z",
};

test("admin view: filters round-trip, badges, home card and the list page", async () => {
  const admin = await loadAdmin();
  const f = admin.feedbackFilters("?intent=bug&status=in_progress&audience=public&visibility=published");
  assert.deepEqual(f, { intent: "bug", status: "in_progress", audience: "public", visibility: "published" });
  assert.equal(admin.feedbackQuery(f), "?intent=bug&status=in_progress&audience=public&visibility=published");
  assert.equal(admin.feedbackQuery(f, true), "?intent=bug&status=in_progress&reporter_kind=public&published=1");
  assert.deepEqual(admin.feedbackFilters("?intent=evil&status=x"), { intent: "all", status: "all", audience: "all", visibility: "all" });
  assert.equal(admin.feedbackQuery(admin.feedbackFilters("")), "");
  assert.equal(admin.feedbackQuery({ intent: "all", status: "all", audience: "all", visibility: "unpublished" }, true), "?published=0");

  const badges = admin.feedbackBadges({ ...ITEM, is_public: 1, planned_at: "2026-12-01" });
  for (const word of ["Bug", "New", "High severity", "Tester", "Planned", "Published"]) assert.ok(badges.includes(`>${word}<`), word);

  assert.equal(admin.feedbackHomeLabel({ total: 9, new: 3, open: 2 }), "Feedback (3 new · 2 open · 9 total)");
  assert.equal(admin.feedbackHomeLabel(null), "Feedback");

  const g = globalThis;
  g.__routes["/api/admin-auth/session"] = { ok: true, email: "staff@adaptivesportsnearme.com" };
  g.__routes["/api/admin-data/feedback?intent=bug&reporter_kind=tester"] = {
    ok: true,
    items: [ITEM],
    counts: { total: 4, new: 2, open: 1, in_progress: 0, published: 1 },
  };
  g.location.pathname = "/admin/feedback";
  g.location.search = "?intent=bug&audience=tester";
  const page = await admin.render({});
  assert.match(page.html, /<h1 tabindex="-1">Feedback<\/h1>/);
  assert.match(page.html, /href="\/admin"/, "back link to the dashboard");
  assert.match(page.html, /role="status"/);
  assert.match(page.html, /<option value="bug" selected>Bug<\/option>/);
  assert.match(page.html, /<option value="tester" selected>Tester<\/option>/);
  for (const name of ["intent", "status", "audience", "visibility"]) assert.match(page.html, new RegExp(`name="${name}"`));
  assert.match(page.html, /href="\/admin\/feedback\/ASNM-ABC123"/);
  assert.ok(page.html.includes("Search &lt;b&gt;breaks&lt;/b&gt;"), "reporter text is escaped");
  assert.ok(!page.html.includes("<b>breaks</b>"));
  assert.match(page.html, /Showing 1\. 4 total · 2 new · 1 open/);
  assert.ok(!/[–—]/.test(page.html), "no dashes");

  g.__routes["/api/admin-data/queue"] = { ok: true, items: [] };
  g.__routes["/api/admin-data/feedback?summary=1"] = { ok: true, counts: { total: 4, new: 2, open: 1 } };
  g.location.pathname = "/admin";
  g.location.search = "";
  const home = await admin.render({});
  assert.match(home.html, /href="\/admin\/feedback"><span>Feedback \(2 new · 1 open · 4 total\)<\/span>/);
});

test("admin view: detail page shows the report, a safe context viewer and the triage form", async () => {
  const admin = await loadAdmin();
  const g = globalThis;
  g.__routes["/api/admin-auth/session"] = { ok: true, email: "staff@adaptivesportsnearme.com" };
  g.__routes["/api/admin-data/feedback/ASNM-ABC123"] = { ok: true, item: ITEM };
  g.location.pathname = "/admin/feedback/ASNM-ABC123";
  g.location.search = "";
  const page = await admin.render({});
  const h = page.html;
  assert.match(h, /href="\/admin\/feedback[^"]*"><svg[\s\S]*?<span>Feedback<\/span>/, "back link to the list");
  assert.ok(h.includes("tester@example.com"), "admin sees the reporter email");
  assert.ok(h.includes("Zero results"));
  assert.ok(h.includes("build-abc"));
  assert.ok(h.includes('href="/organizations/great-lakes"'));
  assert.ok(h.includes("a.png"));
  assert.ok(!h.includes('href="javascript:'), "a javascript: video link never reaches an href");
  assert.ok(h.includes("Link hidden (not https)"));
  for (const t of ["Steps to reproduce", "Expected", "What happened", "Description"]) assert.ok(h.includes(`>${t}<`), t);

  // Context viewer
  assert.match(h, /<details class="adm-card adm-ctx"><summary>Context<\/summary>/);
  assert.ok(h.includes("<h3>Route</h3>") && h.includes("/search") && h.includes("Query: q"));
  assert.ok(h.includes("<h3>Device</h3>") && h.includes("Viewport width") && h.includes(">390<"));
  assert.ok(h.includes("<h3>Breadcrumbs</h3>"));
  assert.ok(h.indexOf(">nav<") < h.indexOf(">filter<"), "breadcrumbs stay in order");
  assert.ok(h.includes("<h3>Recent errors</h3>") && h.includes("TypeError: x is undefined") && h.includes("/app/app.js:12:4"));
  assert.ok(h.includes("<h3>Failed API calls</h3>") && h.includes("/api/listings") && h.includes(">500<"));
  assert.match(h, /<details class="adm-ctx-raw"><summary>Raw JSON<\/summary><pre><code>\{/);

  // Triage form
  assert.match(h, /<form class="adm-card adm-fb-triage" data-fb-triage data-id="9c6141d8-5d5d-472d-a0ca-a0a1de7651f6"/);
  for (const name of ["status", "severity", "planned", "is_public", "public_title", "public_note", "fix_version", "clickup_task_id", "root_cause", "resolution"])
    assert.match(h, new RegExp(`name="${name}"`), name);
  for (const s of ["new", "open", "in_progress", "complete", "closed", "wont_fix"]) assert.match(h, new RegExp(`<option value="${s}"`));
  for (const s of ["critical", "high", "medium", "low"]) assert.match(h, new RegExp(`<option value="${s}"`));
  assert.match(h, /<option value="high" selected>High<\/option>/);
  assert.ok(h.includes('href="https://app.clickup.com/t/86b2x7k"'), "ClickUp link when a task id is set");
  assert.match(h, /data-fb-title-error hidden>Add a public title before publishing this item\./);
  assert.match(h, /role="status" data-fb-save-status/);
  assert.ok(!/[–—]/.test(h), "no dashes");

  // Broken or missing context reads plainly; hostile context is escaped.
  assert.ok(admin.contextViewer("{not json").includes("could not be read"));
  assert.ok(admin.contextViewer(null).includes("No context was sent"));
  const hostile = admin.contextViewer(JSON.stringify({ crumbs: [{ k: "<img src=x onerror=alert(1)>" }] }));
  assert.ok(!hostile.includes("<img"));
  assert.ok(hostile.includes("&lt;img"));

  assert.equal(admin.clickupLink({ clickup_task_id: "bad id" }), "");
  assert.equal(admin.clickupLink({ clickup_url: "javascript:alert(1)", clickup_task_id: "86b2x7k" }), "https://app.clickup.com/t/86b2x7k");
  assert.equal(admin.safeLink("http://example.com"), "");
});

test("admin view: the triage form sends every field, checkboxes as booleans", async () => {
  const admin = await loadAdmin();
  const el = (value, checked) => ({ value, checked });
  const form = {
    elements: {
      status: el("complete"),
      severity: el("low"),
      planned: el("1", true),
      is_public: el("1", false),
      public_title: el("  Map pins  "),
      public_note: el("Fixed."),
      fix_version: el("0.9.2"),
      clickup_task_id: el(" 86b2x7k "),
      root_cause: el("Layer order"),
      resolution: el("Raised pins"),
    },
  };
  assert.deepEqual(admin.triagePayload(form), {
    status: "complete",
    severity: "low",
    planned: true,
    is_public: false,
    public_title: "Map pins",
    public_note: "Fixed.",
    fix_version: "0.9.2",
    clickup_task_id: "86b2x7k",
    root_cause: "Layer order",
    resolution: "Raised pins",
  });
});

test("admin reads degrade cleanly on a database without migration 0030", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(file("db/migrations/0029_beta_feedback.sql"), "utf8"));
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
    const created = await createFeedbackItem(db, validateFeedbackInput({ intent: "bug", description: "Old database still lists." }).value);
    const all = await listAdminFeedback(db);
    assert.equal(all.length, 1);
    assert.equal(all[0].intent, "bug");
    assert.equal(all[0].is_public, 0);
    assert.equal((await listAdminFeedback(db, { intent: "bug" })).length, 1);
    assert.equal((await listAdminFeedback(db, { intent: "feature" })).length, 0);
    assert.equal((await listAdminFeedback(db, { published: "1" })).length, 0);
    assert.equal((await getAdminFeedback(db, created.ticket_code)).id, created.id);
    const counts = await adminFeedbackCounts(db);
    assert.equal(counts.total, 1);
    assert.equal(counts.published, 0);
    const cu = await updateFeedbackTriage(db, created.id, { clickup_task_id: "86b2x7k", status: "open" });
    assert.equal(cu.clickup_task_id, "86b2x7k");
  } finally {
    sqlite.close();
  }
});

test("admin sign-out: a refused sign out everywhere says so and never looks signed out", async (t) => {
  const admin = await loadAdmin();
  const button = () => ({
    disabled: false,
    addEventListener(_, fn) {
      this.click = fn;
    },
    removeEventListener() {
      this.click = null;
    },
  });
  const one = button();
  const everywhere = button();
  const status = { textContent: "" };
  const found = {
    ".adm-signout": one,
    ".adm-signout-everywhere": everywhere,
    ".adm-status": status,
  };
  const root = new Proxy(
    {},
    {
      get: (_, k) =>
        k === "querySelector"
          ? (selector) => found[selector] || null
          : k === "querySelectorAll"
            ? () => []
            : () => {},
    },
  );
  const visits = [];
  const { history } = globalThis;
  globalThis.history = {
    replaceState: (_state, _title, href) => visits.push(String(href)),
  };
  const route = "/api/admin-auth/signout-everywhere";
  t.after(() => {
    globalThis.history = history;
    delete globalThis.__routes[route];
  });
  admin.mount(root);

  globalThis.__routes[route] = { __status: 401, ok: false, error: "Your session has ended." };
  const pressed = everywhere.click();
  assert.equal(one.disabled && everywhere.disabled, true, "both wait while one is running");
  await pressed;
  assert.deepEqual(visits, []);
  assert.equal(status.textContent, "Your session has ended.");
  assert.equal(one.disabled || everywhere.disabled, false);

  globalThis.__routes[route] = { ok: true };
  await everywhere.click();
  assert.deepEqual(visits, ["/admin"]);
});
