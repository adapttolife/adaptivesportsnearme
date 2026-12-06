// Avatar 6 — Coach Sam (Adaptive Sports Program Director / Org Admin)
// TS-06 + TS-08: Account gates on public submissions, /manage sign-in screen,
// and local-only tagged submission check when writes are enabled.

import { existsSync } from "node:fs";
import { test, expect } from "../helpers/fixtures.mjs";
import { botLabel } from "../helpers/bot-data.mjs";

test.describe("Avatar 6 (Coach Sam) — Program Director", () => {
  test("requires an account for new listings and loads /manage", async ({
    page,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    // New listing forms stay hidden until the visitor has a verified account.
    let submissionPosts = 0;
    page.on("request", (req) => {
      if (req.url().includes("/api/submit-") && req.method() === "POST") {
        submissionPosts += 1;
      }
    });

    await page.goto("/add/organization");
    const orgForm = page.locator('form[data-send="/api/submit-organization"]');
    await expect(orgForm).toBeHidden();
    await expect(page.locator("[data-account-gate]")).toContainText(
      "Create a free account to submit",
    );
    await expect(page.locator('[data-account-gate] a[href^="/account?next="]')).toBeVisible();

    await page.goto("/add/event");
    await expect(page.locator('form[data-send="/api/submit-event"]')).toBeHidden();
    await expect(page.locator("[data-account-gate]")).toContainText(
      "Sign in with your email to submit a new listing",
    );
    expect(submissionPosts).toBe(0);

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
      runtime.isGated ||
        !target.isLocal ||
        !target.canWrite ||
        !target.authStatePath ||
        !existsSync(target.authStatePath),
      "Write round-trip runs on authenticated local dev only.",
    );

    await page.goto("/add/organization");
    const orgForm = page.locator('form[data-send="/api/submit-organization"]');
    await expect(orgForm).toBeVisible();
    await orgForm.locator('input[name="org"]').fill(botLabel("Midwest Adaptive Club"));
    await orgForm.locator('select[name="state"]').selectOption("WI");
    await orgForm.locator('input[name="contact_name"]').fill("Coach Sam E2E");
    await orgForm
      .locator('input[name="contact_phone"]')
      .fill(String(Date.now()).slice(-10));
    await orgForm.locator('button[type="submit"]').click();

    await expect(page.locator(".done")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".done")).toContainText(/person on our team will check it/i);
  });
});
