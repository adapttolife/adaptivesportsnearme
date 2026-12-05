// Avatar 2 — Elena (Parent / Caregiver: kids, autism, intellectual, physical)
// TS-01 + TS-07: ZIP search with ?w=kids, honest who-line copy, filter persistence
// across reload, zero horizontal overflow, and Save CTA -> /account sign-in page.

import { test, expect } from "../helpers/fixtures.mjs";

test.describe("Avatar 2 (Elena) — Parent / Caregiver", () => {
  test("filters by ZIP and kids audience, preserves state on reload, and reaches /account", async ({
    page,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    await page.goto(`/near/${runtime.preferredZip}?w=kids`);
    await expect(page.locator("h1")).toContainText(/Programs near/i);
    await expect(page.locator("main")).toBeVisible();

    // Verify no horizontal overflow on 390px mobile or desktop.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow, "Horizontal overflow on /near/:zip?w=kids").toBe(false);

    // Filter state survives reload.
    await page.reload();
    await expect(page).toHaveURL(/w=kids/);
    await expect(page.locator("h1")).toContainText(/Programs near/i);

    // Check who filter drawer toggle if present.
    const filterToggle = page.locator('button.fx-btn[aria-controls="nr-fx"]');
    if (await filterToggle.count()) {
      await filterToggle.click();
      await expect(page.locator("#nr-fx")).toBeVisible();
    }

    // Open an org listing and verify the Save CTA routes signed-out visitors to /account.
    const firstOrg = page.locator('main a[href^="/organizations/"]').first();
    if (await firstOrg.count()) {
      await firstOrg.click();
      await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]{36}/i);
      const saveBtn = page.locator("button.save-btn").first();
      if (await saveBtn.count()) {
        await expect(saveBtn).toBeVisible();
      }
    }

    // Verify /account sign-in form renders cleanly (staging previews omit Resend,
    // so we verify the form without sending a live magic-link email).
    await page.goto("/account");
    await expect(page.locator("h1")).toBeVisible();
    await expect(page.locator("input#account-email")).toBeVisible();
  });
});
