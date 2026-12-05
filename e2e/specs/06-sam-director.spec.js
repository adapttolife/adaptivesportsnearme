// Avatar 6 — Coach Sam (Adaptive Sports Program Director / Org Admin)
// TS-06 + TS-08: Inline validation on /add/organization and /add/event (zero network
// POSTs on invalid input), https:// URL check, /manage sign-in screen, and local-only
// tagged submission check when writes are enabled.

import { test, expect } from "../helpers/fixtures.mjs";
import { botEmail, botLabel } from "../helpers/bot-data.mjs";

test.describe("Avatar 6 (Coach Sam) — Program Director", () => {
  test("validates /add/organization and /add/event inline with zero POSTs, and loads /manage", async ({
    page,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    // 1. Blank submit on /add/organization must show inline validation and fire zero POSTs.
    let orgPosts = 0;
    page.on("request", (req) => {
      if (req.url().includes("/api/submit-organization") && req.method() === "POST") {
        orgPosts += 1;
      }
    });

    await page.goto("/add/organization");
    const orgForm = page.locator('form[data-send="/api/submit-organization"]');
    await expect(orgForm).toBeVisible();
    await orgForm.locator('button[type="submit"]').click();
    await expect(page.locator("main")).toContainText("Fill in organization.");
    await expect(page.locator("main")).toContainText("Choose a state.");
    await expect(page.locator("main")).toContainText(
      "Enter an email address, like name@example.com.",
    );
    expect(orgPosts).toBe(0);

    // 2. Non-https URL on /add/event must be blocked inline.
    await page.goto("/add/event");
    await page.fill('input[name="en"]', botLabel("Wheelchair Tennis Clinic"));
    await page.fill('input[name="ed"]', "2026-12-20");
    await page.fill('input[name="city"]', "Madison");
    await page.selectOption('select[name="state"]', "WI");
    await page.fill('input[name="url"]', "ftp://invalid.example");
    await page.click('button[type="submit"]');
    await expect(page.locator("main")).toContainText(
      "Enter a website that starts with https://",
    );

    // 3. /manage organization sign-in screen renders cleanly.
    // Note: staging Worker Previews omit Resend keys, so sign-in links return 503
    // there by design; we verify the UI without triggering live mail.
    await page.goto("/manage");
    await expect(page.locator("form.om-login")).toBeVisible();
    await expect(page.locator("input#om-email")).toBeVisible();
    await expect(page.locator("p.om-status")).toContainText(/Sign in to manage a program/i);
  });

  test("@write submits a [BOT-TEST] organization draft on local dev", async ({
    page,
    target,
    runtime,
  }) => {
    // Only run write submissions on local D1 (never production, never staging unless opted in).
    test.skip(
      runtime.isGated || !target.isLocal || !target.canWrite,
      "Write round-trip runs on local dev only.",
    );

    await page.goto("/add/organization");
    const orgForm = page.locator('form[data-send="/api/submit-organization"]');
    await orgForm.locator('input[name="org"]').fill(botLabel("Midwest Adaptive Club"));
    await orgForm.locator('select[name="state"]').selectOption("WI");
    await orgForm.locator('input[name="em"]').fill(botEmail("coach-sam"));
    await orgForm.locator('button[type="submit"]').click();

    await expect(page.locator(".done")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".done")).toContainText(/person on our team will check it/i);
  });
});
