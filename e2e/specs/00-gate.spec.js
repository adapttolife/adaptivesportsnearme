// TS-00: Beta Gate & Magic-Link Sign-In
// Runs automatically on gated production (read-only) and locally when launched
// with ASNM_GATE_LOCAL=1 (--var PRELAUNCH:true). Skipped cleanly on ungated
// staging/local instances where PRELAUNCH=false.

import { test, expect } from "../helpers/fixtures.mjs";
import { apiGet, apiPost } from "../helpers/guard.mjs";
import { botEmail } from "../helpers/bot-data.mjs";

test.describe("TS-00 Beta Gate", () => {
  test("unauthenticated visitors see the beta front door and /api/config returns 401", async ({
    page,
    request,
    target,
    runtime,
  }) => {
    test.skip(
      !runtime.isGated,
      "Target is ungated (PRELAUNCH=false). Run `npm run test:gate` locally or target production.",
    );

    await page.goto("/");
    await expect(page.locator("#beta-login")).toBeVisible();
    await expect(page.locator("h1")).toContainText(/Find your place in adaptive sports/i);
    await expect(page.locator('#beta-login input#email[name="email"]')).toBeVisible();
    await expect(
      page.locator('#beta-login button[type="submit"]'),
    ).toContainText(/Email me a sign-in link/i);

    // Gated API endpoints refuse unauthenticated requests with 401 JSON.
    const cfg = await apiGet(request, "/api/config", target);
    expect(cfg.status()).toBe(401);
    const body = await cfg.json();
    expect(body).toMatchObject({ ok: false, error: "Beta access is required." });
  });

  test("invalid email is blocked natively by browser validation with zero network POSTs", async ({
    page,
    runtime,
  }) => {
    test.skip(!runtime.isGated, "Target is ungated (PRELAUNCH=false).");

    let postCount = 0;
    page.on("request", (req) => {
      if (req.url().includes("/api/beta-auth/request-link") && req.method() === "POST") {
        postCount += 1;
      }
    });

    await page.goto("/");
    await expect(page.locator("#beta-login")).toBeVisible();
    await page.fill('#beta-login input#email[name="email"]', "notanemail");
    await page.click('#beta-login button[type="submit"]');
    expect(postCount).toBe(0);
  });

  test("beta access dialog opens and closes cleanly", async ({ page, runtime }) => {
    test.skip(!runtime.isGated, "Target is ungated (PRELAUNCH=false).");

    await page.goto("/");
    const dialog = page.locator("#beta-access-dialog");
    const opener = page.locator('[data-open-beta-access], [aria-controls="beta-access-dialog"]').first();
    if (await opener.count()) {
      await opener.click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(/Request beta access/i);
      await page.locator("#beta-access-close").click();
      await expect(dialog).toBeHidden();
    }
  });

  test("local gate API rejects invalid emails (422) and unapproved addresses (403)", async ({
    request,
    target,
    runtime,
  }) => {
    // Only exercise POST probes locally so production rate limits stay untouched.
    test.skip(
      !runtime.isGated || !target.canWrite,
      "Write-guarded POST validation runs on local gate mode only (`npm run test:gate`).",
    );

    const invalidResp = await apiPost(
      request,
      "/api/beta-auth/request-link",
      { email: "notanemail" },
      target,
    );
    expect(invalidResp.status()).toBe(422);
    const invalidJson = await invalidResp.json();
    expect(invalidJson.error).toContain("Enter a valid email address.");

    const unapprovedResp = await apiPost(
      request,
      "/api/beta-auth/request-link",
      { email: botEmail("not-a-tester") },
      target,
    );
    expect(unapprovedResp.status()).toBe(403);
    const unapprovedJson = await unapprovedResp.json();
    expect(unapprovedJson.code).toBe("beta-access-required");
  });
});
