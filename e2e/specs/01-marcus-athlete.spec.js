// Avatar 1 — Marcus (Newly Injured Adult Athlete: physical, adults)
// TS-01 + TS-04: Search near a city, enforce the trust-copy rule (zero "unverified"
// on cards), open an organization detail page, check all three grants tabs, and read /letter.

import { test, expect } from "../helpers/fixtures.mjs";

test.describe("Avatar 1 (Marcus) — Mobile Adult Athlete", () => {
  test("searches nearby programs, opens a listing, and checks grants without trust-copy breaks", async ({
    page,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate (supply ASNM_STORAGE_STATE to run on prod).");

    const encodedCity = encodeURIComponent(runtime.preferredCity);
    await page.goto(`/near/${encodedCity}?mi=50`);
    await expect(page.locator("h1")).toBeVisible();
    await expect(page.locator("h1")).toContainText(/Programs near/i);

    // Enforce ASNM trust-copy rule: never display "unverified" on directory cards/rows.
    const mainText = await page.locator("main").innerText();
    expect(mainText.toLowerCase()).not.toContain("unverified");

    // No horizontal overflow on mobile viewports.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow, "Horizontal overflow on /near/:place").toBe(false);

    // Open the first organization listing card.
    const firstOrg = page.locator('main a[href^="/organizations/"]').first();
    await expect(firstOrg).toBeVisible();
    await firstOrg.click();
    await expect(page).toHaveURL(/\/organizations\/[0-9a-f-]{36}/i);
    await expect(page.locator("h1")).toBeVisible();

    // Check /grants tabs (scoped to nav.seg to avoid matching header/footer links).
    await page.goto("/grants");
    const tabs = page.locator("nav.seg");
    await expect(tabs).toBeVisible();
    await expect(tabs.locator('a[href="/grants"]')).toHaveText(/For athletes/i);
    await expect(tabs.locator('a[href="/grants?a=program"]')).toHaveText(/For organizations/i);
    await expect(tabs.locator('a[href="/grants?a=all"]')).toHaveText(/All grants/i);

    await tabs.locator('a[href="/grants?a=program"]').click();
    await expect(page).toHaveURL(/\/grants\?a=program/);
    await tabs.locator('a[href="/grants?a=all"]').click();
    await expect(page).toHaveURL(/\/grants\?a=all/);

    // Check /letter loads cleanly.
    await page.goto("/letter");
    await expect(page.locator("h1")).toBeVisible();
  });

  test.describe("404 handling", () => {
    test.use({ allowNotFoundErrors: true });

    test("nonexistent grant UUID returns 404", async ({ page, runtime }) => {
      test.skip(runtime.isGated, "Target is behind the beta gate.");

      const resp = await page.goto("/grants/00000000-0000-0000-0000-000000000000");
      expect(resp?.status()).toBe(404);
    });
  });
});
