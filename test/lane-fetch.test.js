// What the maintenance lanes may fetch, and how scraped proposals are labelled (ClickUp F-017).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import {
  REQUESTS_PER_ORG,
  REQUESTS_PER_RUN,
  SCRAPED_LABEL,
  checkUrl,
  fetchBudget,
  fetchText,
  scrapedLabel,
} from "../src/lane-utils.js";
import { validateLane } from "../src/lanes/validate.js";
import { enrichLane } from "../src/lanes/enrich.js";
import { classifyLane } from "../src/lanes/classify.js";
import { acceptAdminQueueItem } from "../src/admin-access.js";
import worker from "../src/index.js";
import { createProfileSession, serializeProfileCookie } from "../src/profile.js";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function d1(sqlite) {
  return {
    prepare(sql) {
      let values = [];
      const statement = sqlite.prepare(sql);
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
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  };
}

const redirect = (to, status = 302) =>
  new Response(null, { status, headers: { Location: to } });
const page = (html) => new Response(html, { status: 200 });

// `site` answers a request: a Response factory by URL, or a function. Every request is recorded.
function setup(t, site = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(read("db/schema.sql"));
  const calls = [];
  const network = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${url}`);
    assert.equal(init.redirect, "manual", "lanes follow redirects by hand");
    const answer = typeof site === "function" ? site : site[String(url)];
    return answer ? answer(String(url), init) : new Response("", { status: 404 });
  };
  t.after(() => {
    globalThis.fetch = network;
    sqlite.close();
  });
  const addOrg = (id, fields = {}) => {
    const row = {
      id,
      name: `Org ${id}`,
      website_url: `https://${id}.example/`,
      sport: "Multi-Sport",
      created_at: "2026",
      updated_at: "2026",
      ...fields,
    };
    const keys = Object.keys(row);
    sqlite
      .prepare(
        `INSERT INTO organizations (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
      )
      .run(...Object.values(row));
  };
  const all = (sql) => sqlite.prepare(sql).all();
  return { sqlite, db: d1(sqlite), calls, addOrg, all };
}

const LANES = { validateLane, enrichLane, classifyLane };
const runAll = async (db) => {
  for (const lane of Object.values(LANES)) await lane({ db, cursor: "" });
};

test("a draft from the public form is not fetched until an admin accepts it", async (t) => {
  const x = setup(t, () =>
    page("<p>Wheelchair basketball. hello@outside.example</p>"),
  );
  const env = {
    ENV_NAME: "production",
    PROFILE_SIGNING_KEY: "test-profile-signing-key",
    TURNSTILE_SECRET_KEY: "test-secret",
    REQUIRE_FORM_LIMITER: "true",
    FORM_LIMITER: { limit: async () => ({ success: true }) },
    SEND_EMAIL: { send: async () => ({ id: "sent" }) },
    DB: x.db,
  };
  const intake = new DatabaseSync(":memory:");
  intake.exec(read("db/intake-schema.sql"));
  t.after(() => intake.close());
  env.INTAKE = d1(intake);
  const profileId = "a2be9c09-693a-4f20-85cf-24fe35d5be11";
  x.sqlite
    .prepare(
      "INSERT INTO profiles (id, email, created_at, updated_at) VALUES (?, 'person@example.test', '2026', '2026')",
    )
    .run(profileId);
  const session = await createProfileSession(
    env.DB,
    profileId,
    env.PROFILE_SIGNING_KEY,
  );
  const lanesFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) =>
    String(url).startsWith("https://challenges.cloudflare.com/")
      ? Response.json({ success: true })
      : lanesFetch(url, init);
  const submit = (url) =>
    worker.fetch(
      new Request("https://adaptivesportsnearme.com/api/submit-organization", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.9",
          Cookie: serializeProfileCookie(session.id, session.signature).split(
            ";",
          )[0],
        },
        body: JSON.stringify({
          org: "Outside Org",
          city: "Troy",
          state: "NY",
          url,
          contact_name: "Taylor",
          contact_phone: "518-555-0100",
          sid: "5cd7d424-7c4d-4e1a-9f00-1234567890ab",
          cf_token: "ok",
        }),
      }),
      env,
      { waitUntil() {} },
    );

  assert.equal((await submit("http://169.254.169.254/")).status, 422);
  assert.equal(x.all("SELECT id FROM organizations").length, 0);
  assert.equal((await submit("https://outside.example/")).status, 200);
  assert.equal(
    x.all("SELECT website_url FROM organizations")[0].website_url,
    "https://outside.example/",
  );

  await runAll(x.db);
  assert.deepEqual(x.calls, [], "no request before review");
  assert.equal(x.all("SELECT * FROM review_queue").length, 0);

  const [{ submission_id }] = x.all("SELECT submission_id FROM submissions");
  assert.ok(await acceptAdminQueueItem(x.db, submission_id, "admin"));
  await validateLane({ db: x.db });
  assert.deepEqual(x.calls, ["HEAD https://outside.example/"]);
});

test("public, verified and claimed organizations are visited; hidden drafts are not", async (t) => {
  for (const [name, lane] of Object.entries(LANES)) {
    await t.test(name, async (t) => {
      const x = setup(t, () => page("hi"));
      x.addOrg("claimed", { is_public: 0, claim_email: "owner@example.test" });
      x.addOrg("draft", { is_public: 0 });
      x.addOrg("draft-blank-claim", { is_public: 0, claim_email: " " });
      x.addOrg("public");
      x.addOrg("verified", { is_public: 0, verification_status: "verified" });
      await lane({ db: x.db, cursor: "" });
      assert.deepEqual(
        x.calls.map((c) => c.split(" ")[1]).sort(),
        ["claimed", "public", "verified"].map((h) => `https://${h}.example/`),
      );
    });
  }
});

test("stored rows are checked again at fetch time, and a refused URL is not called dead", async (t) => {
  const x = setup(t, () => page("hi"));
  const bad = [
    "http://127.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/",
    "http://[::1]/",
    "file:///etc/passwd",
    "https://example.org:8443/",
    "/about/#staff",
    "/contact.html",
  ];
  bad.forEach((website_url, i) => x.addOrg(`bad${i}`, { website_url }));
  const result = await validateLane({ db: x.db });
  assert.deepEqual(x.calls, []);
  assert.equal(result.processed, bad.length);
  assert.equal(result.flagged, 0);
  assert.match(result.detail, /8 not followed/);
  assert.equal(x.all("SELECT * FROM review_queue").length, 0);
  assert.ok(
    x
      .all("SELECT ok, detail FROM link_checks")
      .every((r) => r.ok === 0 && r.detail === "not a public web address"),
  );
  assert.equal(
    x.all("SELECT id FROM organizations WHERE last_checked_at IS NULL").length,
    0,
    "a refused URL still moves to the back of the line",
  );
});

test("redirects stay on the same registrable domain, three at most", async (t) => {
  const x = setup(t, {
    "https://org.example/": () => redirect("https://www.org.example/a", 301),
    "https://www.org.example/a": () => redirect("/b"),
    "https://www.org.example/b": () => redirect("/c"),
    "https://www.org.example/c": () => page("arrived"),
    "https://long.example/": () => redirect("/1"),
    "https://long.example/1": () => redirect("/2"),
    "https://long.example/2": () => redirect("/3"),
    "https://long.example/3": () => redirect("/4"),
    "https://long.example/4": () => page("too far"),
    "https://moved.example/": () => redirect("https://elsewhere.example/"),
    "https://inward.example/": () => redirect("http://169.254.169.254/"),
    "https://scheme.example/": () => redirect("file:///etc/passwd"),
  });
  const ok = await fetchText("https://org.example/");
  assert.equal(ok.text, "arrived");
  assert.equal(ok.finalUrl, "https://www.org.example/c");
  assert.equal((await fetchText("https://long.example/")).detail, "too many redirects");
  assert.deepEqual(await checkUrl("https://moved.example/"), {
    ok: false,
    blocked: true,
    status: 302,
    detail: "goes to another site (elsewhere.example)",
  });
  for (const url of ["https://inward.example/", "https://scheme.example/"])
    assert.equal((await fetchText(url)).detail, "not a public web address");
  assert.ok(!x.calls.some((c) => /elsewhere|169\.254|file:|\/4$/.test(c)));
});

test("a site that redirects to another domain is recorded, not proposed as dead", async (t) => {
  const x = setup(t, () => redirect("https://casino.example/", 301));
  x.addOrg("org", { last_ok_at: "previous" });
  assert.equal((await validateLane({ db: x.db })).flagged, 0);
  assert.deepEqual(x.calls, ["HEAD https://org.example/"]);
  assert.equal(x.all("SELECT * FROM review_queue").length, 0);
  assert.equal(
    x.all("SELECT last_ok_at FROM organizations")[0].last_ok_at,
    "previous",
  );
  assert.equal(
    x.all("SELECT detail FROM link_checks")[0].detail,
    "goes to another site (casino.example)",
  );
});

test("the GET fallback carries on from where HEAD was refused and shares its redirects", async (t) => {
  const x = setup(t, {
    "https://org.example/": () => redirect("/home"),
    "https://org.example/home": (_, init) =>
      init.method === "HEAD" ? new Response(null, { status: 405 }) : page("ok"),
  });
  assert.equal((await checkUrl("https://org.example/")).ok, true);
  assert.deepEqual(x.calls, [
    "HEAD https://org.example/",
    "HEAD https://org.example/home",
    "GET https://org.example/home",
  ]);
  // Two redirects on HEAD leave one for GET.
  const y = setup(t, (url, init) => {
    const n = Number(new URL(url).pathname.slice(1) || 0);
    if (init.method === "HEAD" && n === 2)
      return new Response(null, { status: 405 });
    return redirect(`/${n + 1}`);
  });
  const out = await checkUrl("https://org.example/");
  assert.equal(out.detail, "too many redirects");
  assert.deepEqual(y.calls.slice(3), [
    "GET https://org.example/2",
    "GET https://org.example/3",
  ]);
});

test("a second page is fetched only on the organization's own domain", async (t) => {
  const x = setup(t, {
    "https://a.example/": () =>
      page('<a href="https://evil.test/contact">Contact</a>'),
    "https://b.example/": () => redirect("https://www.b.example/"),
    "https://www.b.example/": () => page('<a href="/contact">Contact</a>'),
    "https://www.b.example/contact": () => redirect("https://evil.test/"),
    "https://c.example/": () => page('<a href="/contact">Contact</a>'),
    "https://c.example/contact": () =>
      page('<a href="mailto:hello@c.example">Email</a>'),
  });
  for (const id of ["a", "b", "c"]) x.addOrg(id);
  await enrichLane({ db: x.db, cursor: "" });
  assert.ok(x.calls.includes("GET https://www.b.example/contact"));
  assert.ok(!x.calls.some((c) => c.includes("evil.test")));
  const [row, ...rest] = x.all("SELECT * FROM review_queue");
  assert.equal(rest.length, 0);
  assert.equal(row.organization_id, "c");
  // The caller's own URL is held to the same rule.
  const out = await fetchText("https://evil.test/", { site: "https://a.example/" });
  assert.equal(out.detail, "goes to another site (evil.test)");
});

test("a run stops at its request limit and resumes at the first organization it missed", async (t) => {
  const x = setup(t, (url) => {
    const hop = Number(new URL(url).searchParams.get("hop") || 0);
    return hop < 3 ? redirect(`/?hop=${hop + 1}`) : page("nothing here");
  });
  for (let i = 10; i < 25; i++) x.addOrg(`org${i}`);
  const first = await enrichLane({ db: x.db, cursor: "" });
  assert.ok(x.calls.length <= REQUESTS_PER_RUN);
  assert.match(first.detail, /request limit/);
  assert.ok(first.processed > 0 && first.processed < 15);
  const visited = new Set(x.calls.map((c) => new URL(c.split(" ")[1]).host));
  assert.equal(visited.size, first.processed);
  x.calls.length = 0;
  await enrichLane({ db: x.db, cursor: first.cursor });
  const next = `https://org${10 + first.processed}.example/`;
  assert.equal(x.calls[0], `GET ${next}`);
});

test("the request allowance is per organization and per run", async (t) => {
  const budget = fetchBudget();
  let total = 0;
  while (budget.startOrg()) {
    let used = 0;
    while (budget.take()) used++;
    assert.equal(used, REQUESTS_PER_ORG);
    total += used;
  }
  assert.equal(total, REQUESTS_PER_RUN);
  assert.equal(budget.take(), false);

  const x = setup(t, () => page("hi"));
  const spent = fetchBudget();
  for (let i = 0; i < REQUESTS_PER_ORG; i++) spent.take();
  const out = await fetchText("https://org.example/", { budget: spent });
  assert.equal(out.detail, "request limit reached");
  assert.deepEqual(x.calls, []);
});

test("a lane visits an organization at most once a day, and lanes don't hide rows from each other", async (t) => {
  const x = setup(t, () => page("nothing here"));
  for (let i = 10; i < 40; i++) x.addOrg(`org${i}`);
  const visited = () => {
    const ids = x.calls.splice(0).map((c) => new URL(c.split(" ")[1]).host);
    return ids.sort();
  };
  const batch = (from) =>
    Array.from({ length: 15 }, (_, i) => `org${from + i}.example`);
  // Alternating, as the hourly rotation does: both lanes cover every row, in order.
  const e1 = await enrichLane({ db: x.db, cursor: "" });
  assert.deepEqual(visited(), batch(10));
  const c1 = await classifyLane({ db: x.db, cursor: "" });
  assert.deepEqual(visited(), batch(10));
  await enrichLane({ db: x.db, cursor: e1.cursor });
  assert.deepEqual(visited(), batch(25));
  await classifyLane({ db: x.db, cursor: c1.cursor });
  assert.deepEqual(visited(), batch(25));
  // A new cycle on the same day visits nobody; the next day it does.
  await enrichLane({ db: x.db, cursor: "" });
  await classifyLane({ db: x.db, cursor: "" });
  assert.deepEqual(visited(), []);
  x.sqlite.exec("UPDATE link_checks SET checked_at = '2026-01-01T00:00:00.000Z'");
  await enrichLane({ db: x.db, cursor: "" });
  assert.deepEqual(visited(), batch(10));
});

test("hitting the platform limit on the contact page keeps what the homepage gave", async (t) => {
  const x = setup(t, {
    "https://a.example/": () =>
      page('<a href="tel:5185550100">Call</a> <a href="/contact">Contact</a>'),
    "https://a.example/contact": () => {
      throw new Error("Too many subrequests.");
    },
  });
  x.addOrg("a");
  x.addOrg("b");
  const out = await enrichLane({ db: x.db, cursor: "" });
  assert.equal(out.cursor, "a");
  assert.match(out.detail, /request limit/);
  const [row] = x.all("SELECT proposed_change FROM review_queue");
  assert.ok(JSON.parse(row.proposed_change).phone.to);
  assert.ok(!x.calls.some((c) => c.includes("b.example")));
});

test("a page is read only up to the cap", async (t) => {
  let pulled = 0;
  setup(t, () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1000).fill(97));
        },
      }),
    ),
  );
  const out = await fetchText("https://org.example/", { cap: 2500 });
  assert.equal(out.text.length, 2500);
  assert.ok(pulled < 10);
});

test("proposals built from a website say so; other proposals don't", async (t) => {
  const x = setup(t, () =>
    page('Wheelchair basketball <a href="mailto:hello@a.example">Email</a>'),
  );
  x.addOrg("a");
  x.addOrg("b", { name: "Sled Hockey Club", website_url: null });
  await enrichLane({ db: x.db, cursor: "" });
  await classifyLane({ db: x.db, cursor: "" });
  const rows = x.all("SELECT * FROM review_queue ORDER BY item_id");
  assert.deepEqual(
    rows.map((r) => [r.organization_id, r.lane, r.status]),
    [
      ["a", "enrich", "pending"],
      ["a", "classify", "pending"],
      ["b", "classify", "pending"],
    ],
  );
  for (const row of rows.slice(0, 2)) {
    const evidence = JSON.parse(row.evidence);
    assert.equal(evidence.unverified, true);
    assert.equal(evidence.label, SCRAPED_LABEL);
    assert.equal(scrapedLabel(row.lane, evidence), SCRAPED_LABEL);
  }
  assert.equal(scrapedLabel("classify", JSON.parse(rows[2].evidence)), "");
  // Rows filed before the label existed.
  assert.equal(scrapedLabel("enrich", { method: "regex" }), SCRAPED_LABEL);
  assert.equal(
    scrapedLabel("classify", { hits: [{ field: "page" }] }),
    SCRAPED_LABEL,
  );
  assert.equal(scrapedLabel("validate", { http_status: 404 }), "");
  // Nothing was applied to the listing.
  assert.equal(x.all("SELECT email FROM organizations WHERE id = 'a'")[0].email, null);
});

test("the site never approves a lane proposal by itself", () => {
  const files = readdirSync(new URL("../src", import.meta.url), {
    recursive: true,
  }).filter((f) => f.endsWith(".js"));
  assert.ok(files.length > 20);
  for (const file of files)
    assert.doesNotMatch(read(`src/${file}`), /UPDATE\s+review_queue/i, file);
});
