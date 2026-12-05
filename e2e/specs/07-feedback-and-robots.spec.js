// TS-11: /robots.txt, /feedback community board, and /beta-form
// Covers PRs #160-#165: ungated /robots.txt contract (works on every environment,
// including gated production) plus the moderated /feedback community board & API.

import { test, expect } from "../helpers/fixtures.mjs";
import { apiGet, apiPost } from "../helpers/guard.mjs";
import { botEmail, botLabel } from "../helpers/bot-data.mjs";

test.describe("TS-11 Robots & Community Feedback", () => {
  test("/robots.txt serves the right policy for the environment (ungated everywhere)", async ({
    request,
    target,
  }) => {
    const resp = await apiGet(request, "/robots.txt", target);
    expect(resp.status()).toBe(200);
    const body = await resp.text();

    // Use toContain because Cloudflare prepends its managed content-signal block on custom domains.
    expect(body).toContain("User-agent: *");
    if (target.isProduction) {
      expect(body).toContain("Allow: /");
      expect(body).toContain("Disallow: /api/");
      expect(body).toContain("Disallow: /admin/");
      expect(body).toContain("Sitemap: https://adaptivesportsnearme.com/sitemap.xml");
    } else {
      expect(body).toContain("Disallow: /");
    }
  });

  test("/feedback community board and API render cleanly", async ({
    page,
    request,
    target,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    await page.goto("/feedback");
    await expect(page.locator("h1")).toHaveText(/Community feedback/i);
    await expect(page.locator("#bf-tab-board")).toBeVisible();
    await expect(page.locator("#bf-tab-submit")).toBeVisible();

    const listResp = await apiGet(request, "/api/feedback", target);
    expect(listResp.status()).toBe(200);

    const bogusResp = await apiGet(request, "/api/feedback/ZZZ999", target);
    expect(bogusResp.status()).toBe(404);
  });

  test("@write submits a [BOT-TEST] feedback item on local dev and receives a ticket code", async ({
    request,
    target,
    runtime,
  }) => {
    test.skip(
      runtime.isGated || !target.isLocal || !target.canWrite,
      "Write check runs on local dev only.",
    );

    const resp = await apiPost(
      request,
      "/api/feedback",
      {
        category: "bug",
        title: botLabel("Feedback smoke check"),
        description: "Automated local Playwright smoke submission verifying ticket creation.",
        email: botEmail("feedback"),
        page_url: `${target.baseUrl}/feedback`,
      },
      target,
    );
    expect(resp.status()).toBe(200);
    const json = await resp.json();
    expect(json.ok).toBe(true);
    expect(typeof json.ticket_code).toBe("string");
    expect(json.ticket_code.length).toBeGreaterThanOrEqual(6);
  });
});
