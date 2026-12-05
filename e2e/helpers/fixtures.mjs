// Shared Playwright fixtures for all ASNM regression bot personas:
// - Origin-scoped Cloudflare Access headers (never leaked to third-party hosts)
// - Fail-closed write guard (blocks non-GET requests when !canWrite)
// - Local-only Turnstile stub so local dev/CI forms never stall on prod site keys
// - Runtime /api/config + /api/listings discovery (adapts to local sample data vs staging)
// - Browser error + CSP violation tripwire with an explicit, narrow allowlist

import { test as base, expect } from "@playwright/test";
import { resolveTarget } from "./target.mjs";
import { installOriginScopedAccess } from "./access.mjs";
import { installWriteGuard, apiGet } from "./guard.mjs";

const ALLOWED_CONSOLE_URLS = [
  /\/api\/profile-auth\/session(?:\?|$)/,
  /\/api\/org-auth\/session(?:\?|$)/,
  /\/api\/beta-auth\/session(?:\?|$)/,
  /\/api\/beta-auth\/request-link(?:\?|$)/,
  /challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform/,
  /challenges\.cloudflare\.com\/turnstile/,
];

function isAllowedConsoleError(msg, allowNotFound) {
  const text = msg.text() || "";
  const url = msg.location()?.url || "";

  if (ALLOWED_CONSOLE_URLS.some((re) => re.test(url))) return true;
  if (/Failed to load resource: the server responded with a status of (401|503)/.test(text)) {
    if (!url || ALLOWED_CONSOLE_URLS.some((re) => re.test(url))) return true;
  }
  if (allowNotFound && /status of 404/.test(text)) return true;
  if (/challenges\.cloudflare\.com/i.test(text)) return true;
  return false;
}

const LOCAL_TURNSTILE_STUB = `
window.turnstile = {
  render(_el, opts) {
    if (opts && typeof opts.callback === "function") {
      setTimeout(() => opts.callback("local-bot-turnstile-token"), 0);
    }
    return "local-widget-1";
  },
  reset() {},
  remove() {},
  getResponse() { return "local-bot-turnstile-token"; },
  execute(_el, opts) {
    if (opts && typeof opts.callback === "function") {
      setTimeout(() => opts.callback("local-bot-turnstile-token"), 0);
    }
  }
};
`;

async function probeRuntime(request, target) {
  const cfgResp = await apiGet(request, "/api/config", target);
  const cfgStatus = cfgResp.status();
  let config = null;
  if (cfgStatus === 200) {
    config = await cfgResp.json().catch(() => null);
  }

  // Fail closed if the server says production while writes were requested.
  if (config?.env === "production" && target.canWrite) {
    throw new Error(
      `Safety abort: ${target.baseUrl} reported env="production" while writes are enabled.`,
    );
  }

  const isGated = cfgStatus === 401 || Boolean(config?.prelaunch);
  const runtime = {
    configStatus: cfgStatus,
    envName: config?.env || (target.isProduction ? "production" : "staging"),
    prelaunch: Boolean(config?.prelaunch),
    isGated,
    listingsCount: 0,
    eventsCount: 0,
    grantsCount: 0,
    preferredCity: "Denver, CO",
    preferredState: "CO",
    preferredZip: "80202",
    sampleOrgId: null,
    sampleOrgState: null,
    hasWisconsin: false,
    hasIllinois: false,
  };

  if (isGated) return runtime;

  const [listingsResp, eventsResp, grantsResp] = await Promise.all([
    apiGet(request, "/api/listings", target),
    apiGet(request, "/api/events", target),
    apiGet(request, "/api/grants", target),
  ]);

  if (listingsResp.status() === 200) {
    const body = await listingsResp.json().catch(() => ({}));
    const rows = Array.isArray(body) ? body : body.listings || body.organizations || [];
    runtime.listingsCount = rows.length;
    const states = new Set(rows.map((r) => (r.state || "").toUpperCase()).filter(Boolean));
    runtime.hasWisconsin = states.has("WI");
    runtime.hasIllinois = states.has("IL");

    // Prefer Milwaukee, WI on full staging data; fall back to a real city in local sample data.
    if (runtime.hasWisconsin) {
      runtime.preferredCity = "Milwaukee, WI";
      runtime.preferredState = "WI";
    } else {
      const sample = rows.find((r) => r.city && r.state && r.id);
      if (sample) {
        runtime.preferredCity = `${sample.city}, ${sample.state}`;
        runtime.preferredState = sample.state.toUpperCase();
      }
    }

    if (runtime.hasIllinois) {
      runtime.preferredZip = "60601";
    } else if (states.has("CO")) {
      runtime.preferredZip = "80202";
    } else if (states.has("CA")) {
      runtime.preferredZip = "94102";
    } else if (states.has("NY")) {
      runtime.preferredZip = "10001";
    }

    const firstOrg = rows.find((r) => r.id && /^[0-9a-f-]{36}$/i.test(String(r.id)));
    if (firstOrg) {
      runtime.sampleOrgId = firstOrg.id;
      runtime.sampleOrgState = (firstOrg.state || "").toUpperCase();
    }
  }

  if (eventsResp.status() === 200) {
    const body = await eventsResp.json().catch(() => ({}));
    const rows = Array.isArray(body) ? body : body.events || [];
    runtime.eventsCount = rows.length;
  }

  if (grantsResp.status() === 200) {
    const body = await grantsResp.json().catch(() => ({}));
    const rows = Array.isArray(body) ? body : body.grants || [];
    runtime.grantsCount = rows.length;
  }

  return runtime;
}

export const test = base.extend({
  target: [
    async ({}, use) => {
      await use(resolveTarget());
    },
    { scope: "worker" },
  ],

  runtime: [
    async ({ playwright, target }, use) => {
      const req = await playwright.request.newContext();
      try {
        const info = await probeRuntime(req, target);
        await use(info);
      } finally {
        await req.dispose();
      }
    },
    { scope: "worker" },
  ],

  allowNotFoundErrors: [false, { option: true }],

  context: async ({ context, target }, use) => {
    // Register origin-scoped Access headers FIRST, then write guard SECOND
    // (Playwright runs routes LIFO: write guard blocks unsafe methods before
    // headers are added; safe methods fall back to attach Access headers).
    await installOriginScopedAccess(context, target.origin);
    await installWriteGuard(context, target);

    if (target.isLocal) {
      await context.route("https://challenges.cloudflare.com/turnstile/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/javascript",
          body: LOCAL_TURNSTILE_STUB,
        });
      });
    }

    await use(context);
  },

  page: async ({ page, allowNotFoundErrors }, use) => {
    const errors = [];

    await page.addInitScript(() => {
      window.__asnmCspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__asnmCspViolations.push(
          `CSP ${event.effectiveDirective}: ${event.blockedURI || "inline"}`,
        );
      });
    });

    page.on("pageerror", (err) => {
      errors.push(`pageerror: ${err.message}`);
    });

    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      if (isAllowedConsoleError(msg, allowNotFoundErrors)) return;
      errors.push(`console.error: ${msg.text()} (${msg.location()?.url || "page"})`);
    });

    await use(page);

    const csp = await page
      .evaluate(() => window.__asnmCspViolations || [])
      .catch(() => []);
    for (const v of csp) errors.push(v);

    expect(errors, "Unexpected browser, console, or CSP errors").toEqual([]);
  },
});

export { expect };
