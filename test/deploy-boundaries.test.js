import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import gate from "../src/signup-gate.js";
import app from "../src/index.js";
import staging from "../src/staging.js";
const load = (p) =>
  JSON.parse(readFileSync(new URL("../" + p, import.meta.url), "utf8"));
test("staging previews and configs target the same Worker with isolated databases and no cron handler", () => {
  const app = load("wrangler.json"),
    preview = load("wrangler.preview.json"),
    gateConfig = load("wrangler.gate.json");
  assert.ok(app.previews, "wrangler.json must define a previews block for wrangler preview");
  assert.deepEqual(
    Object.keys(app.previews).sort(),
    ["analytics_engine_datasets", "d1_databases", "observability", "ratelimits", "send_email", "vars"],
  );
  assert.deepEqual(app.observability, {
    enabled: true,
    issues: { enabled: true },
  });
  // Staging previews keep observability logs on, but disable Workers Real-Time
  // Issues so expected staging 503s (such as unconfigured Resend keys) do not
  // fire false alerts on the shared adaptivesportsnearme Worker.
  for (const target of [app.previews, app.env.staging, preview]) {
    assert.deepEqual(target.observability, {
      enabled: true,
      issues: { enabled: false },
    });
  }
  for (const target of [app.previews, app.env.staging, preview]) {
    assert.deepEqual(
      target.d1_databases,
      ["DB", "INTAKE"].map((binding) => ({
        binding,
        database_name: "asnm-db-staging",
        database_id: "d3f67da7-60a3-44b6-9215-28665492d3f9",
      })),
    );
    for (const database of target.d1_databases) {
      assert.ok(
        !app.d1_databases.some(
          (production) => production.database_id === database.database_id,
        ),
      );
    }
    assert.deepEqual(target.send_email, app.send_email);
    // Same limits, but their own counters: test traffic never touches production's.
    assert.deepEqual(
      target.ratelimits,
      app.ratelimits.map((r) => ({ ...r, namespace_id: r.namespace_id.replace(/^20/, "21") })),
    );
    // Staging differs from production only by name, the directory gate and the
    // mail allow list: staging mails only team addresses.
    assert.deepEqual(target.vars, {
      ...app.vars,
      ENV_NAME: "staging",
      PRELAUNCH: "false",
      MAIL_ALLOW:
        "hello@adapttolife.org,@adaptivesportsnearme.com,@adapttolife.org,@faisaln.com",
      // Page counts are production's alone: staging never counts into production's Umami.
      UMAMI_HOST: "",
      UMAMI_WEBSITE_ID: "",
      // ClickUp auto-filing stays off on staging so preview tests never pollute the live tracker.
      CLICKUP_FEEDBACK_LIST_ID: "",
    });
  }
  for (const target of [app.env.staging, preview]) {
    assert.equal(target.name, app.name);
    assert.deepEqual(target.routes, []);
    assert.deepEqual(target.triggers.crons, []);
    assert.equal(target.main, "src/staging.js");
  }
  // Build tag for /api/config, page meta and feedback build_id.
  for (const config of [app, app.env.staging, preview, gateConfig, load("wrangler.dev.json")]) {
    assert.deepEqual(config.version_metadata, { binding: "CF_VERSION_METADATA" });
  }
  // Custom-domain Preview routing stays on adaptivesportsnearme.com; never add
  // a production route for staging.adaptivesportsnearme.com.
  assert.deepEqual(app.routes, [
    {
      pattern: "adaptivesportsnearme.com",
      custom_domain: true,
      previews_enabled: true,
    },
    {
      pattern: "www.adaptivesportsnearme.com",
      custom_domain: true,
    },
  ]);
  assert.deepEqual(Object.keys(staging), ["fetch"]);
  assert.equal(app.name, "adaptivesportsnearme");
  assert.equal(gateConfig.name, "asnm-gate");
  assert.equal(gateConfig.main, "src/signup-gate.js");
  // The gate is production only: it answers on its two zone routes and its cron,
  // never on workers.dev or a version preview URL. Keep both flags written out
  // rather than relying on a default.
  assert.equal(gateConfig.workers_dev, false);
  assert.equal(gateConfig.preview_urls, false);
  assert.deepEqual(
    gateConfig.routes.map((route) => route.pattern),
    ["adaptivesportsnearme.com/api/subscribe*", "www.adaptivesportsnearme.com/api/subscribe*"],
  );
  assert.equal(app.previews.vars.MAIL_TRANSPORT, "resend");
  assert.equal(preview.vars.MAIL_TRANSPORT, "resend");
  assert.equal(gateConfig.vars.MAIL_TRANSPORT, "resend");
  assert.equal(app.vars.MAIL_ALLOW, undefined);
  // First-party Umami (src/analytics-proxy.js): production names it, every other config leaves it empty.
  assert.equal(app.vars.UMAMI_HOST, "https://analytics.adaptivesportsnearme.com");
  assert.equal(app.vars.UMAMI_WEBSITE_ID, "f8135ae5-03e3-439a-82d7-17799fb09dab");
  for (const config of [app.env.staging, preview, load("wrangler.dev.json")]) {
    assert.equal(config.vars.UMAMI_HOST, "");
    assert.equal(config.vars.UMAMI_WEBSITE_ID, "");
  }
  assert.equal(gateConfig.vars.UMAMI_HOST, undefined);
  assert.equal(gateConfig.vars.MAIL_ALLOW, undefined);
  // Community feedback "Me too" votes have their own per-IP limiter in every config.
  for (const config of [app, app.env.staging, preview, gateConfig, load("wrangler.dev.json")]) {
    const { name, simple } = config.ratelimits.find((r) => r.name === "VOTE_LIMITER");
    assert.deepEqual({ name, simple }, { name: "VOTE_LIMITER", simple: { limit: 20, period: 60 } });
  }
  // F-017: the maintenance lanes fetch website URLs from anonymous drafts.
  // Their crons stay off until the lanes fetch only reviewed or claimed orgs.
  assert.deepEqual(app.triggers.crons, []);
});

test("staging forwards requests and live bindings without disabling features", async (t) => {
  const original = app.fetch;
  t.after(() => {
    app.fetch = original;
  });
  const env = { ENV_NAME: "staging", DB: {}, INTAKE: {} };
  const ctx = { waitUntil() {} };
  for (const [method, path] of [
    ["GET", "/"],
    ["POST", "/api/subscribe"],
    ["POST", "/api/submit-program"],
    ["POST", "/api/profile/favorites"],
    ["POST", "/api/admin-data/queue/example"],
  ]) {
    const request = new Request(
      "https://staging-adaptivesportsnearme.adapt-to-life.workers.dev" + path,
      { method },
    );
    const expected = new Response(
      '<input><iframe></iframe><a href="https://example.com">Link</a>',
      { status: 201 },
    );
    app.fetch = async (req, bindings, context) => {
      assert.equal(req, request);
      assert.equal(bindings, env);
      assert.equal(context, ctx);
      return expected;
    };
    assert.equal(await staging.fetch(request, env, ctx), expected);
  }
});

test("staging subscription route reaches application validation and rate limiting", async () => {
  const req = () =>
    new Request(
      "https://staging-adaptivesportsnearme.adapt-to-life.workers.dev/api/subscribe",
      { method: "POST", body: "em=test%40example.test" },
    );
  for (const ENV_NAME of ["staging", "preview"]) {
    const response = await staging.fetch(
      req(),
      { ENV_NAME, FORM_LIMITER: { limit: async () => ({ success: false }) } },
      {},
    );
    assert.equal(response.status, 429);
  }
});
test("public gate refuses missing rate-limit infrastructure and obeys denial before side effects", async () => {
  const request = () =>
    new Request("https://local.test/api/subscribe", {
      method: "POST",
      body: "em=person%40example.test",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
  assert.equal(
    (await gate.fetch(request(), { REQUIRE_FORM_LIMITER: "true" }, {})).status,
    503,
  );
  assert.equal(
    (
      await gate.fetch(
        request(),
        { FORM_LIMITER: { limit: async () => ({ success: false }) } },
        {},
      )
    ).status,
    429,
  );
  assert.equal(
    (await gate.fetch(new Request("https://local.test/api/admin"), {}, {}))
      .status,
    404,
  );
});

test("staging alias accepts staging-configured requests but blocks production-configured mutations", async () => {
  const request = () =>
    new Request(
      "https://staging-adaptivesportsnearme.adapt-to-life.workers.dev/api/subscribe",
      { method: "POST", body: "em=person%40example.test" },
    );
  for (const config of [
    load("wrangler.json").previews,
    load("wrangler.json").env.staging,
    load("wrangler.preview.json"),
  ]) {
    let checked = false;
    const response = await staging.fetch(
      request(),
      {
        ...config.vars,
        FORM_LIMITER: {
          limit: async () => {
            checked = true;
            return { success: false };
          },
        },
      },
      {},
    );
    assert.equal(response.status, 429);
    assert.equal(checked, true);
  }
  const response = await app.fetch(request(), load("wrangler.json").vars, {});
  assert.equal(response.status, 403);
});

// Moved from map-navigation.test.js (the rest of that file tested the old
// single-page app's map toggle and is gone with it).
test("remote development connects only to staging D1 and keeps production config unchanged", () => {
  const dev = load("wrangler.dev.json"),
    preview = load("wrangler.preview.json"),
    prod = load("wrangler.json");
  assert.deepEqual(dev, {
    ...preview,
    d1_databases: preview.d1_databases.map((db) => ({ ...db, remote: true })),
    ratelimits: preview.ratelimits.map((r) => ({
      ...r,
      namespace_id: r.namespace_id.replace(/^21/, "22"),
    })),
  });
  for (const db of dev.d1_databases) {
    assert.equal(db.database_name, "asnm-db-staging");
    assert.ok(!prod.d1_databases.some((p) => p.database_id === db.database_id));
  }
  const { scripts } = load("package.json");
  assert.match(scripts["dev:staging"], /dev --config wrangler.dev.json/);
  assert.doesNotMatch(scripts["dev:staging"], /--local\b|--remote\b/);
  assert.match(scripts["dev:local"], /--local/);
  assert.match(
    scripts["deploy:staging"],
    /wrangler@4 preview src\/staging\.js --config wrangler\.json --name staging/,
  );
  assert.doesNotMatch(scripts["deploy:staging"], /versions upload|\bdeploy\b/);
});
